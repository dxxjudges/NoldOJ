// test/classes.test.js —— 第 2 期第 11 项：班级（独立 classes 表引用 group）+ 权限 + 成员管理
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('classes');
const express = require('express');
const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');

describe('班级管理', () => {
  let server;
  let baseUrl;
  let suJwt;
  let userJwt;
  let memberId;
  let classId;
  let groupId;

  async function call(method, url, jwt, body) {
    const res = await fetch(baseUrl + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, json };
  }

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username IN ('cls_su', 'cls_stu')").run();
    db.prepare("DELETE FROM groups WHERE name = 'CLS_TEST'").run();
    const su = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('cls_su', 'h', 'cls_su', 'su')").run();
    const stu = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('cls_stu', 'h', 'cls_stu', 'user')").run();
    suJwt = generateAccessToken(Number(su.lastInsertRowid));
    userJwt = generateAccessToken(Number(stu.lastInsertRowid));
    memberId = Number(stu.lastInsertRowid);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/classes', require('../routes/classes'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (classId) db.prepare('DELETE FROM classes WHERE id = ?').run(classId);
    if (groupId) db.prepare('DELETE FROM groups WHERE id = ?').run(groupId);
    db.prepare("DELETE FROM users WHERE username IN ('cls_su', 'cls_stu')").run();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('需要 group.manage 权限', async () => {
    const denied = await call('GET', '/api/v1/classes', userJwt);
    assert.equal(denied.status, 403);
  });

  it('创建班级：自动生成专属用户组', async () => {
    const res = await call('POST', '/api/v1/classes', suJwt, { name: 'CLS_TEST', description: '高一 1 班' });
    assert.equal(res.status, 201);
    classId = res.json.id;
    groupId = res.json.group_id;
    assert.ok(groupId, '应返回 group_id');
    const group = db.prepare('SELECT * FROM groups WHERE id = ?').get(groupId);
    assert.ok(group);
    assert.equal(group.kind, 'custom');
    assert.equal(group.name, 'CLS_TEST');
  });

  it('同名班级重复创建返回 409', async () => {
    const dup = await call('POST', '/api/v1/classes', suJwt, { name: 'CLS_TEST' });
    assert.equal(dup.status, 409);
  });

  it('成员增删：写穿到班级用户组', async () => {
    const add = await call('POST', `/api/v1/classes/${classId}/members`, suJwt, { username: 'cls_stu' });
    assert.equal(add.status, 200);
    assert.equal(add.json.members.length, 1);
    assert.equal(add.json.members[0].id, memberId);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM user_groups WHERE group_id = ? AND user_id = ?').get(groupId, memberId).c, 1);

    const del = await call('DELETE', `/api/v1/classes/${classId}/members/${memberId}`, suJwt);
    assert.equal(del.status, 200);
    assert.equal(del.json.members.length, 0);
  });

  it('列表返回成员数，详情返回成员列表', async () => {
    await call('POST', `/api/v1/classes/${classId}/members`, suJwt, { user_id: memberId });
    const list = await call('GET', '/api/v1/classes', suJwt);
    assert.equal(list.status, 200);
    const row = list.json.classes.find(c => c.id === classId);
    assert.equal(row.member_count, 1);

    const detail = await call('GET', `/api/v1/classes/${classId}`, suJwt);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.class.name, 'CLS_TEST');
    assert.equal(detail.json.members.length, 1);
  });

  it('删除班级同时清理专属用户组', async () => {
    const before = groupId;
    const del = await call('DELETE', `/api/v1/classes/${classId}`, suJwt);
    assert.equal(del.status, 200);
    assert.equal(db.prepare('SELECT id FROM classes WHERE id = ?').get(classId), undefined);
    assert.equal(db.prepare('SELECT id FROM groups WHERE id = ?').get(before), undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM user_groups WHERE group_id = ?').get(before).c, 0);
    classId = 0;
    groupId = 0;
  });
});
