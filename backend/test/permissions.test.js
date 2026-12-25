// 细化权限管理完整集成测试：
// 覆盖 4 套内置预设（定制与恢复默认）、自定义角色 CRUD 与删除回退、
// 单用户权限覆盖（grant/deny）、优先级防越权、超管防自锁、动态权限注册、以及 /users/me 权限下发。
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const testDbPath = require('./_testdb')('permissions');
try { fs.rmSync(testDbPath, { force: true }); fs.rmSync(testDbPath + '-wal', { force: true }); fs.rmSync(testDbPath + '-shm', { force: true }); } catch { /* 清理历史测试库 */ }

const express = require('express');
const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');
const { registerPermission, unregisterModPermissions } = require('../utils/permissions');
const permissionsRoutes = require('../routes/permissions');
const usersRoutes = require('../routes/users');
const problemsRoutes = require('../routes/problems');
const contestsRoutes = require('../routes/contests');

describe('细化权限管理（4 套预设 + 自定义角色 + 单用户覆盖）', () => {
  let server, base;
  let suId, adminId, teacherId, userId;
  let suTok, adminTok, teacherTok, userTok;

  async function api(method, p, token, body) {
    const res = await fetch(base + p, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    return { status: res.status, data };
  }

  before(async () => {
    await db.initDB();
    suId = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('perm_su', 'h', 'SU', 'su')").run().lastInsertRowid;
    adminId = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('perm_admin', 'h', 'Admin', 'admin')").run().lastInsertRowid;
    teacherId = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('perm_teacher', 'h', 'Teacher', 'teacher')").run().lastInsertRowid;
    userId = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('perm_user', 'h', 'User', 'user')").run().lastInsertRowid;

    suTok = generateAccessToken(suId);
    adminTok = generateAccessToken(adminId);
    teacherTok = generateAccessToken(teacherId);
    userTok = generateAccessToken(userId);

    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use('/api/v1/permissions', permissionsRoutes);
    app.use('/api/v1/users', usersRoutes);
    app.use('/api/v1/problems', problemsRoutes);
    app.use('/api/v1/contests', contestsRoutes);
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => {
    if (server) server.close();
    unregisterModPermissions('test_perm_mod');
  });

  it('4 套内置预设（user/teacher/admin/su）自动初始化且不可删除，su 不可降权', async () => {
    const r = await api('GET', '/api/v1/permissions/roles', suTok);
    assert.equal(r.status, 200);
    const slugs = r.data.roles.filter(x => x.is_preset).map(x => x.slug).sort();
    assert.deepEqual(slugs, ['admin', 'su', 'teacher', 'user']);

    const suRole = r.data.roles.find(x => x.slug === 'su');
    const teacherRole = r.data.roles.find(x => x.slug === 'teacher');

    // 禁止删除内置预设
    const delRes = await api('DELETE', `/api/v1/permissions/roles/${teacherRole.id}`, suTok);
    assert.equal(delRes.status, 400);

    // 禁止缩减 su 预设权限（防自锁）
    const editSu = await api('PUT', `/api/v1/permissions/roles/${suRole.id}`, suTok, { permissions: [] });
    assert.equal(editSu.status, 400);

    // 普通用户无权访问权限目录；admin 可查看目录但无权新建角色
    const denied = await api('GET', '/api/v1/permissions/catalog', userTok);
    assert.equal(denied.status, 403);
    const adminCat = await api('GET', '/api/v1/permissions/catalog', adminTok);
    assert.equal(adminCat.status, 200);
    const adminCreate = await api('POST', '/api/v1/permissions/roles', adminTok, { name: 'Fail', permissions: [] });
    assert.equal(adminCreate.status, 403);
  });

  it('支持自定义角色创建、分配给用户并精准拦截越权接口，删除后自动回退 user 预设', async () => {
    // 创建“出题助教”自定义角色：仅能建题/改题/看隐藏题，不能删题也不能建比赛
    const cr = await api('POST', '/api/v1/permissions/roles', suTok, {
      slug: 'problem_setter',
      name: '出题助教',
      description: '仅负责题库出题与编辑',
      priority: 12,
      permissions: ['problem.create', 'problem.edit', 'problem.view_hidden']
    });
    assert.equal(cr.status, 201);
    const roleId = cr.data.role.id;

    // 分配给普通用户
    const assign = await api('PUT', `/api/v1/permissions/users/${userId}`, suTok, { role_id: roleId });
    assert.equal(assign.status, 200);
    assert.equal(assign.data.user.role_slug, 'problem_setter');
    assert.equal(assign.data.user.role_name, '出题助教');

    // /users/me 准确返回自定义角色与生效权限
    const me = await api('GET', '/api/v1/users/me', userTok);
    assert.equal(me.status, 200);
    assert.equal(me.data.role_slug, 'problem_setter');
    assert.ok(me.data.permissions.includes('problem.create'));
    assert.ok(!me.data.permissions.includes('problem.delete'));

    // 能建题
    const pCreate = await api('POST', '/api/v1/problems', userTok, { title: 'Custom Role Problem', description: 'hi' });
    assert.equal(pCreate.status, 201);
    const pid = pCreate.data.id;

    // 能改题
    const pEdit = await api('PUT', `/api/v1/problems/${pid}`, userTok, { title: 'Edited By Setter' });
    assert.equal(pEdit.status, 200);

    // 不能删题（无 problem.delete）
    const pDel = await api('DELETE', `/api/v1/problems/${pid}`, userTok);
    assert.equal(pDel.status, 403);

    // 不能建比赛（无 contest.manage）
    const cCreate = await api('POST', '/api/v1/contests', userTok, {
      title: 'Blocked Contest',
      start_time: '2026-12-01T00:00:00Z',
      end_time: '2026-12-02T00:00:00Z'
    });
    assert.equal(cCreate.status, 403);

    // 删除该自定义角色 → 用户自动回退为 user 预设，不再能建题
    const delRole = await api('DELETE', `/api/v1/permissions/roles/${roleId}`, suTok);
    assert.equal(delRole.status, 200);
    const pCreateAfter = await api('POST', '/api/v1/problems', userTok, { title: 'Should Fail' });
    assert.equal(pCreateAfter.status, 403);

    // 清理测试题目
    await api('DELETE', `/api/v1/problems/${pid}`, suTok);
  });

  it('支持单用户单独授予 (grant) 与单独禁止 (deny) 覆盖，且防自锁与冲突校验', async () => {
    // 给普通用户单独授予 problem.create（无需换角色）
    const gRes = await api('PUT', `/api/v1/permissions/users/${userId}`, suTok, {
      grants: ['problem.create'],
      denies: []
    });
    assert.equal(gRes.status, 200);
    assert.ok(gRes.data.effective_permissions.includes('problem.create'));

    const p1 = await api('POST', '/api/v1/problems', userTok, { title: 'Granted Problem' });
    assert.equal(p1.status, 201);

    // 给 teacher 预设用户单独禁止 problem.delete
    const dRes = await api('PUT', `/api/v1/permissions/users/${teacherId}`, suTok, {
      grants: [],
      denies: ['problem.delete']
    });
    assert.equal(dRes.status, 200);
    assert.ok(!dRes.data.effective_permissions.includes('problem.delete'));

    // teacher 此时删题被拦截（403），但仍能编辑题目（200）
    const tDel = await api('DELETE', `/api/v1/problems/${p1.data.id}`, teacherTok);
    assert.equal(tDel.status, 403);
    const tEdit = await api('PUT', `/api/v1/problems/${p1.data.id}`, teacherTok, { title: 'Still Editable' });
    assert.equal(tEdit.status, 200);

    // 同一权限不能同时出现在 grants 与 denies
    const conflict = await api('PUT', `/api/v1/permissions/users/${userId}`, suTok, {
      grants: ['problem.create'],
      denies: ['problem.create']
    });
    assert.equal(conflict.status, 400);

    // 禁止超管自我禁止 permission.manage
    const selfLock = await api('PUT', `/api/v1/permissions/users/${suId}`, suTok, {
      grants: [],
      denies: ['permission.manage']
    });
    assert.equal(selfLock.status, 400);

    // 清理覆盖与测试题
    await api('PUT', `/api/v1/permissions/users/${userId}`, suTok, { grants: [], denies: [] });
    await api('PUT', `/api/v1/permissions/users/${teacherId}`, suTok, { grants: [], denies: [] });
    await api('DELETE', `/api/v1/problems/${p1.data.id}`, suTok);
  });

  it('内置预设支持定制修改及一键恢复出厂默认', async () => {
    const rolesRes = await api('GET', '/api/v1/permissions/roles', suTok);
    const teacherRole = rolesRes.data.roles.find(x => x.slug === 'teacher');
    const origPerms = [...teacherRole.permissions];

    // 从 teacher 预设移除 contest.manage
    const reduced = origPerms.filter(p => p !== 'contest.manage');
    const upd = await api('PUT', `/api/v1/permissions/roles/${teacherRole.id}`, suTok, { permissions: reduced });
    assert.equal(upd.status, 200);

    const cBlocked = await api('POST', '/api/v1/contests', teacherTok, {
      title: 'Blocked By Preset Edit',
      start_time: '2026-12-01T00:00:00Z',
      end_time: '2026-12-02T00:00:00Z'
    });
    assert.equal(cBlocked.status, 403);

    // 一键恢复 teacher 预设默认权限
    const reset = await api('POST', `/api/v1/permissions/roles/${teacherRole.id}/reset`, suTok);
    assert.equal(reset.status, 200);
    assert.ok(reset.data.role.permissions.includes('contest.manage'));
  });

  it('自定义角色优先级遵循防越权原则（不可封禁同级或更高级账号）', async () => {
    const cr = await api('POST', '/api/v1/permissions/roles', suTok, {
      slug: 'junior_mod',
      name: '初级版主',
      priority: 15,
      permissions: ['user.view_list', 'user.moderate']
    });
    assert.equal(cr.status, 201);
    const modRoleId = cr.data.role.id;

    const modUid = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('perm_mod', 'h', 'Mod', 'user')").run().lastInsertRowid;
    const modTok = generateAccessToken(modUid);
    await api('PUT', `/api/v1/permissions/users/${modUid}`, suTok, { role_id: modRoleId });

    // priority 15 可以封禁 priority 10 (teacher)
    const banTeacher = await api('POST', `/api/v1/users/${teacherId}/ban`, modTok);
    assert.equal(banTeacher.status, 200);
    await api('POST', `/api/v1/users/${teacherId}/unban`, modTok);

    // priority 15 不可以封禁 priority 20 (admin) 或 priority 100 (su)
    const banAdmin = await api('POST', `/api/v1/users/${adminId}/ban`, modTok);
    assert.equal(banAdmin.status, 403);
    const banSu = await api('POST', `/api/v1/users/${suId}/ban`, modTok);
    assert.equal(banSu.status, 403);

    await api('DELETE', `/api/v1/permissions/roles/${modRoleId}`, suTok);
  });

  it('支持 Mod 动态注册命名空间权限并在权限目录中可见', async () => {
    registerPermission({
      key: 'mod:test_perm_mod:manage',
      group: '模组: test_perm_mod',
      name: '测试模组管理',
      description: '动态注册权限校验',
      modId: 'test_perm_mod',
      defaultPresets: ['su']
    });
    const cat = await api('GET', '/api/v1/permissions/catalog', suTok);
    assert.equal(cat.status, 200);
    const found = cat.data.groups.flatMap(g => g.permissions).find(p => p.key === 'mod:test_perm_mod:manage');
    assert.ok(found, '动态注册的 Mod 权限应出现在目录中');

    // su 自动持有动态注册的权限
    const meSu = await api('GET', '/api/v1/users/me', suTok);
    assert.ok(meSu.data.permissions.includes('mod:test_perm_mod:manage'));

    // 也可单独授予普通用户
    const grantModPerm = await api('PUT', `/api/v1/permissions/users/${userId}`, suTok, {
      grants: ['mod:test_perm_mod:manage'],
      denies: []
    });
    assert.equal(grantModPerm.status, 200);
    assert.ok(grantModPerm.data.effective_permissions.includes('mod:test_perm_mod:manage'));
    await api('PUT', `/api/v1/permissions/users/${userId}`, suTok, { grants: [], denies: [] });
  });
});
