// routes/classes.js —— 班级管理（第 2 期第 11 项，需 group.manage）
// 班级是「用户组」之上的一层教学组织：每个班级引用一个专属 group 承载成员，
// 因此班级成员天然可用于题目/比赛/试卷/作业的 groups 可见性等既有能力。
'use strict';

const express = require('express');
const classesRepo = require('../repositories/classes');
const usersRepo = require('../repositories/users');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { sanitizeLog } = require('../utils/securityHelpers');
const { logInfo } = require('../utils/logger');
const { sendNotFound } = require('../utils/apiErrors');

const router = express.Router();
router.use(requireAuth, requirePermission('group.manage'));

function audit(req, action, detail) {
  logInfo('AUDIT', `${action}: operator=${sanitizeLog(req.user.username)}(id=${req.user.id}) ${sanitizeLog(detail || '')}`);
}

function normalizeName(raw) {
  const name = String(raw ?? '').trim();
  if (!name || name.length > 60) return null;
  return name;
}

router.get('/', (req, res) => {
  const classes = classesRepo.list();
  res.json({ total: classes.length, classes });
});

router.post('/', (req, res) => {
  const name = normalizeName(req.body && req.body.name);
  const description = String((req.body && req.body.description) || '').slice(0, 1000);
  if (!name) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '班级名称需为 1-60 个字符。' });
  }
  if (classesRepo.findByName(name)) {
    return res.status(409).json({ code: 2, reason: 'ERR_CONFLICT', message: '同名班级已存在。' });
  }
  const created = classesRepo.create(name, description, req.user.id);
  audit(req, '创建班级', `id=${created.id} name=${name}`);
  res.status(201).json(classesRepo.get(created.id));
});

router.get('/:id', (req, res) => {
  const cls = classesRepo.get(req.params.id);
  if (!cls) return sendNotFound(res, 'Class not found.');
  res.json({ class: cls, members: classesRepo.members(cls.id) });
});

router.put('/:id', (req, res) => {
  const cls = classesRepo.get(req.params.id);
  if (!cls) return sendNotFound(res, 'Class not found.');
  const name = normalizeName(req.body && req.body.name !== undefined ? req.body.name : cls.name);
  if (!name) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '班级名称需为 1-60 个字符。' });
  }
  const dup = classesRepo.findByName(name);
  if (dup && dup.id !== cls.id) {
    return res.status(409).json({ code: 2, reason: 'ERR_CONFLICT', message: '同名班级已存在。' });
  }
  const description = req.body && req.body.description !== undefined
    ? String(req.body.description).slice(0, 1000)
    : cls.description;
  const updated = classesRepo.update(cls.id, name, description);
  audit(req, '更新班级', `id=${cls.id} name=${name}`);
  res.json(updated);
});

router.delete('/:id', (req, res) => {
  const cls = classesRepo.get(req.params.id);
  if (!cls) return sendNotFound(res, 'Class not found.');
  classesRepo.remove(cls.id);
  audit(req, '删除班级', `id=${cls.id} name=${cls.name}`);
  res.json({ message: 'Class deleted.' });
});

// 添加成员：支持 user_id 或 username
router.post('/:id/members', (req, res) => {
  const cls = classesRepo.get(req.params.id);
  if (!cls) return sendNotFound(res, 'Class not found.');
  const body = req.body || {};
  let user = null;
  if (body.user_id !== undefined && body.user_id !== null && body.user_id !== '') {
    user = usersRepo.get(body.user_id);
  } else if (body.username) {
    const found = usersRepo.findUserByUsername(String(body.username).trim());
    if (found) user = usersRepo.get(found.id);
  }
  if (!user) return sendNotFound(res, 'User not found.');
  classesRepo.addMember(cls.group_id, user.id);
  audit(req, '加入班级成员', `class=${cls.id} user=${user.username}(id=${user.id})`);
  res.json({ class: classesRepo.get(cls.id), members: classesRepo.members(cls.id) });
});

router.delete('/:id/members/:uid', (req, res) => {
  const cls = classesRepo.get(req.params.id);
  if (!cls) return sendNotFound(res, 'Class not found.');
  classesRepo.removeMember(cls.group_id, req.params.uid);
  audit(req, '移出班级成员', `class=${cls.id} user=${req.params.uid}`);
  res.json({ class: classesRepo.get(cls.id), members: classesRepo.members(cls.id) });
});

module.exports = router;
