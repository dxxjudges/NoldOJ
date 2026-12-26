// test/language-probe.test.js —— 语言矩阵自动检测（1a）：探针解析、影响范围、应用与人工配置保护
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('language-probe');
const express = require('express');
const db = require('../database/db');
const probe = require('../services/languageProbe');
const { generateAccessToken } = require('../utils/tokens');

// 伪造本机工具链：按可执行文件名给出可用性与版本号；编译产物（绝对路径 Main[.exe]）直接视为可运行
function makeRunner(tools) {
  return (cmd, args) => {
    if (/Main(\.exe)?$/i.test(cmd)) {
      return { status: 0, stdout: `${probe.PROBE_MARKER}\n`, stderr: '' };
    }
    const isVersion = args.some(a => String(a).includes('--version'));
    if (!tools[cmd]) {
      return { status: -1, stdout: '', stderr: `${cmd}: not found`, error: `${cmd} ENOENT` };
    }
    if (isVersion) {
      return { status: 0, stdout: `${cmd} ${tools[cmd]}\n`, stderr: '' };
    }
    return { status: 0, stdout: `${probe.PROBE_MARKER}\n`, stderr: '' };
  };
}

const ALL_TOOLS = { gcc: '13.2.0', 'g++': '13.2.0', python: '3.12.1', 'python3': '3.12.1', javac: '21.0.1', java: '21.0.1', node: '20.11.1' };

function resetLanguages() {
  db.prepare('DELETE FROM languages').run();
  const ins = db.prepare('INSERT INTO languages (name, display_name, compile_cmd, run_cmd, extension) VALUES (?, ?, ?, ?, ?)');
  ins.run('c', 'C', 'gcc -O2 -Wall -o "{exe}" "{src}"', '"{exe}"', '.c');
  ins.run('cpp', 'C++', 'g++ -O2 -Wall -std=c++17 -o "{exe}" "{src}"', '"{exe}"', '.cpp');
  ins.run('python3', 'Python 3', '', 'python "{src}"', '.py');
  ins.run('java', 'Java', 'javac "{src}" -d "{workdir}"', 'java -cp "{workdir}" Main', '.java');
  ins.run('javascript', 'JavaScript', '', 'node "{src}"', '.js');
}

describe('语言矩阵自动检测（本机探针）', () => {
  let server;
  let baseUrl;
  let suJwt;
  let userJwt;
  const origDetect = probe.detect;

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username IN ('lp_su', 'lp_user')").run();
    const su = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('lp_su', 'h', 'lp_su', 'su')").run();
    const plain = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('lp_user', 'h', 'lp_user', 'user')").run();
    suJwt = generateAccessToken(Number(su.lastInsertRowid));
    userJwt = generateAccessToken(Number(plain.lastInsertRowid));

    const app = express();
    app.use(express.json());
    app.use('/api/v1/languages', require('../routes/languages'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    probe.detect = origDetect;
    db.prepare('DELETE FROM submissions WHERE language = ?').run('java');
    resetLanguages();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('命令分词与版本号解析', () => {
    assert.deepEqual(probe.tokenizeCommand('g++ -O2 -o "C:\\a b\\Main.exe" "C:\\a b\\Main.cpp"'),
      ['g++', '-O2', '-o', 'C:\\a b\\Main.exe', 'C:\\a b\\Main.cpp']);
    assert.equal(probe.parseVersion('gcc (Ubuntu 13.2.0-23ubuntu4) 13.2.0'), '13.2.0');
    assert.equal(probe.parseVersion('Python 3.12.1'), '3.12.1');
    assert.equal(probe.parseVersion('no version here'), '');
  });

  it('探针判定：编译/运行成功才算可用，缺工具链则不可用', () => {
    const ok = probe.probeCandidate(probe.CANDIDATES.find(c => c.name === 'c'), { runner: makeRunner({ gcc: '13.2.0' }) });
    assert.equal(ok.available, true);
    assert.equal(ok.version, '13.2.0');

    const missing = probe.probeCandidate(probe.CANDIDATES.find(c => c.name === 'c'), { runner: makeRunner({}) });
    assert.equal(missing.available, false);
    assert.equal(missing.compile_ok, false);
    assert.ok(missing.detail.length > 0);
  });

  it('dry-run 只返回影响范围，不落库', () => {
    resetLanguages();
    const { plan } = probe.detect({ runner: makeRunner(ALL_TOOLS), apply: false });
    assert.deepEqual(plan.map(p => `${p.name}:${p.action}`).sort(),
      ['c:update', 'cpp:update', 'java:update', 'javascript:update', 'python3:update']);
    const row = db.prepare("SELECT * FROM languages WHERE name = 'c'").get();
    assert.equal(row.version, '');
    assert.equal(row.probed_at, '');
  });

  it('应用检测：刷新版本、人工配置不覆盖、无引用语言删除/有引用停用', () => {
    resetLanguages();
    // 人工改过 c 的命令 → auto=0，重检只补版本
    db.prepare("UPDATE languages SET auto = 0, compile_cmd = 'gcc -O0 -o \"{exe}\" \"{src}\"' WHERE name = 'c'").run();
    // java 从未检出，但存在历史提交引用 → 只停用不删除
    db.prepare("DELETE FROM users WHERE username = 'lp_hist'").run();
    const u = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('lp_hist', 'h', 'lp_hist', 'user')").run();
    db.prepare('DELETE FROM submissions WHERE id = 999901').run();
    db.prepare('DELETE FROM problems WHERE id = 999901').run();
    db.prepare("INSERT INTO problems (id, title) VALUES (999901, 'lp')").run();
    db.prepare('INSERT INTO submissions (id, user_id, problem_id, language) VALUES (999901, ?, 999901, ?)')
      .run(Number(u.lastInsertRowid), 'java');

    const tools = { gcc: '13.2.0', 'g++': '13.2.0', python: '3.12.1', 'python3': '3.12.1', node: '20.11.1' };
    const { plan } = probe.detect({ runner: makeRunner(tools), apply: true });

    const c = db.prepare("SELECT * FROM languages WHERE name = 'c'").get();
    assert.equal(c.auto, 0, '人工配置标记必须保留');
    assert.equal(c.compile_cmd, 'gcc -O0 -o "{exe}" "{src}"', '人工命令不得被覆盖');
    assert.equal(c.version, '13.2.0');

    const cpp = db.prepare("SELECT * FROM languages WHERE name = 'cpp'").get();
    assert.equal(cpp.version, '13.2.0');
    assert.ok(cpp.probed_at && cpp.probed_at.length > 0);

    const java = db.prepare("SELECT * FROM languages WHERE name = 'java'").get();
    assert.ok(java, '有历史提交引用的语言不能被删除');
    assert.equal(java.is_enabled, 0);
    assert.ok(plan.some(x => x.name === 'java' && x.action === 'disable'));

    db.prepare('DELETE FROM submissions WHERE id = 999901').run();
    db.prepare("DELETE FROM users WHERE username = 'lp_hist'").run();
    db.prepare('DELETE FROM problems WHERE id = 999901').run();

    // 无引用且未检出的 auto 语言：物理删除
    const auto = probe.detect({ runner: makeRunner(tools), apply: true });
    assert.ok(auto.plan.some(x => x.name === 'java' && x.action === 'remove'));
    assert.equal(db.prepare("SELECT id FROM languages WHERE name = 'java'").get(), undefined);
  });

  it('接口：公开列表不泄露命令，管理员可见命令与 auto；检测需 language.manage', async () => {
    resetLanguages();
    const pub = await fetch(`${baseUrl}/api/v1/languages`);
    const pubList = await pub.json();
    assert.equal(pub.status, 200);
    assert.equal(pubList[0].compile_cmd, undefined);
    assert.equal(pubList[0].run_cmd, undefined);
    assert.ok('version' in pubList[0]);

    const adminList = await (await fetch(`${baseUrl}/api/v1/languages`, {
      headers: { Authorization: `Bearer ${suJwt}` }
    })).json();
    assert.ok('compile_cmd' in adminList[0]);
    assert.ok('auto' in adminList[0]);

    const denied = await fetch(`${baseUrl}/api/v1/languages/detect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userJwt}` },
      body: JSON.stringify({ apply: false })
    });
    assert.equal(denied.status, 403);

    probe.detect = () => ({
      applied: false,
      plan: [{ action: 'update', name: 'c', display_name: 'C', version: '1.0', message: 'x' }],
      results: []
    });
    const res = await fetch(`${baseUrl}/api/v1/languages/detect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${suJwt}` },
      body: JSON.stringify({ apply: false })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.applied, false);
    assert.equal(body.plan[0].action, 'update');
  });

  it('人工编辑命令会摘除 auto 标记', async () => {
    resetLanguages();
    const row = db.prepare("SELECT * FROM languages WHERE name = 'python3'").get();
    assert.equal(row.auto, 1);
    const res = await fetch(`${baseUrl}/api/v1/languages/${row.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${suJwt}` },
      body: JSON.stringify({ run_cmd: 'python3 "{src}"' })
    });
    assert.equal(res.status, 200);
    const after = db.prepare("SELECT * FROM languages WHERE name = 'python3'").get();
    assert.equal(after.auto, 0);
    assert.equal(after.run_cmd, 'python3 "{src}"');
  });
});
