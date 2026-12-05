// 官方示例 Mod（NeoForge 风格 DeferredRegister + EventBus + 独立命名空间）
'use strict';

module.exports = function initHelloBoardMod(mod) {
  const routes = mod.createDeferredRegister('routes');
  const hooks = mod.createDeferredRegister('hooks');
  const tbl = mod.db.tableName('greetings'); // mod_hello_board_greetings

  routes.register('list_greetings', {
    method: 'GET',
    path: '/greetings',
    auth: 'optional',
    handler: (req, res) => {
      const items = mod.db.prepare(`SELECT id, user_id, username, content, kind, created_at FROM ${tbl} ORDER BY id DESC LIMIT 50`).all();
      res.json({ namespace: mod.namespace, table: tbl, items });
    }
  });

  routes.register('create_greeting', {
    method: 'POST',
    path: '/greetings',
    auth: 'required',
    handler: (req, res) => {
      const maxLen = Number(mod.config.maxLength) || 200;
      const content = String(req.body?.content || '').trim();
      if (!content || content.length > maxLen) {
        return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: `留言长度须在 1-${maxLen} 字之间。` });
      }
      const r = mod.db.prepare(`INSERT INTO ${tbl} (user_id, username, content, kind) VALUES (?, ?, ?, 'manual')`)
        .run(req.user.id, req.user.username, content);
      const created = mod.db.prepare(`SELECT * FROM ${tbl} WHERE id = ?`).get(r.lastInsertRowid);
      res.status(201).json({ item: created });
    }
  });

  routes.register('delete_greeting', {
    method: 'DELETE',
    path: '/greetings/:id',
    auth: 'required',
    handler: (req, res) => {
      const row = mod.db.prepare(`SELECT * FROM ${tbl} WHERE id = ?`).get(req.params.id);
      if (!row) return res.status(404).json({ code: 3, reason: 'ERR_NOT_FOUND', message: 'Greeting not found.' });
      const canDeleteAny = mod.auth.hasPermission(req.user, mod.permissions.key('delete_any'));
      if (row.user_id !== req.user.id && !canDeleteAny) {
        return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Insufficient permissions.' });
      }
      mod.db.prepare(`DELETE FROM ${tbl} WHERE id = ?`).run(row.id);
      res.json({ message: 'Deleted.' });
    }
  });

  // 监听 NoldOJ 判题完成事件：AC 时自动写入一条祝贺动态
  hooks.register('ac_celebration', {
    event: mod.CORE_EVENTS.JUDGE_AFTER_FINISH,
    priority: 'NORMAL',
    handler: (evt) => {
      if (!mod.config.recordAcEvents || evt.status !== 'accepted' || evt.examId) return;
      const u = mod.services.getUser(evt.userId);
      const p = mod.services.getProblem(evt.problemId);
      if (!u || !p) return;
      mod.db.prepare(`INSERT INTO ${tbl} (user_id, username, content, kind) VALUES (?, ?, ?, 'ac')`)
        .run(u.id, u.username, `通过了题目 #${p.id} ${p.title}`);
    }
  });
};
