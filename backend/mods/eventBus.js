// mods/eventBus.js —— 参考 NeoForge IEventBus：优先级调度、可取消事件、异常隔离
'use strict';

const { logError } = require('../utils/logger');

const EventPriority = Object.freeze({
  HIGHEST: 0,
  HIGH: 1,
  NORMAL: 2,
  LOW: 3,
  LOWEST: 4
});

function normalizePriority(p) {
  if (typeof p === 'number' && Number.isFinite(p)) return p;
  if (typeof p === 'string' && Object.prototype.hasOwnProperty.call(EventPriority, p.toUpperCase())) {
    return EventPriority[p.toUpperCase()];
  }
  return EventPriority.NORMAL;
}

class ModEvent {
  constructor(name, payload = {}, options = {}) {
    this.name = String(name);
    this.cancelable = !!options.cancelable;
    this._canceled = false;
    this._cancelReason = '';
    this.timestamp = Date.now();
    Object.assign(this, payload);
  }

  isCancelable() {
    return this.cancelable;
  }

  isCanceled() {
    return this._canceled;
  }

  setCanceled(flag, reason = '') {
    if (!this.cancelable) {
      throw new Error(`Event "${this.name}" is not cancelable.`);
    }
    this._canceled = !!flag;
    if (reason) this._cancelReason = String(reason);
  }

  getCancelReason() {
    return this._cancelReason;
  }
}

class EventBus {
  constructor(busName = 'oj') {
    this.busName = busName;
    this._listeners = new Map(); // eventName -> Array<{ modId, fn, priority, receiveCanceled, order }>
    this._seq = 0;
  }

  addListener(eventName, fn, options = {}) {
    if (typeof eventName !== 'string' || !eventName.trim()) {
      throw new TypeError('eventName must be a non-empty string');
    }
    if (typeof fn !== 'function') {
      throw new TypeError('listener must be a function');
    }
    const key = eventName.trim();
    if (!this._listeners.has(key)) this._listeners.set(key, []);
    const entry = {
      modId: options.modId || 'core',
      fn,
      priority: normalizePriority(options.priority),
      receiveCanceled: !!options.receiveCanceled,
      order: this._seq++
    };
    const list = this._listeners.get(key);
    list.push(entry);
    list.sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
    return () => this.removeListener(key, fn);
  }

  removeListener(eventName, fn) {
    const list = this._listeners.get(eventName);
    if (!list) return;
    const next = list.filter(item => item.fn !== fn);
    if (next.length === 0) this._listeners.delete(eventName);
    else this._listeners.set(eventName, next);
  }

  removeAllForMod(modId) {
    for (const [key, list] of this._listeners.entries()) {
      const next = list.filter(item => item.modId !== modId);
      if (next.length === 0) this._listeners.delete(key);
      else this._listeners.set(key, next);
    }
  }

  listForMod(modId) {
    const out = [];
    for (const [eventName, list] of this._listeners.entries()) {
      for (const item of list) {
        if (item.modId === modId) {
          out.push({ event: eventName, priority: item.priority, receiveCanceled: item.receiveCanceled });
        }
      }
    }
    return out;
  }

  // 同步派发（用于同步 Express 路由）
  postSync(eventOrName, payload, options) {
    const event = eventOrName instanceof ModEvent
      ? eventOrName
      : new ModEvent(eventOrName, payload, options);
    const list = this._listeners.get(event.name);
    if (!list || list.length === 0) return event;
    for (const entry of [...list]) {
      if (event.isCanceled() && !entry.receiveCanceled) continue;
      try {
        entry.fn(event);
      } catch (err) {
        logError('MOD-EVENT', `[${this.busName}] mod=${entry.modId} event=${event.name} error: ${err && err.message ? err.message : err}`);
      }
    }
    return event;
  }

  // 异步派发（支持 async 监听器，保证按优先级顺序执行）
  async post(eventOrName, payload, options) {
    const event = eventOrName instanceof ModEvent
      ? eventOrName
      : new ModEvent(eventOrName, payload, options);
    const list = this._listeners.get(event.name);
    if (!list || list.length === 0) return event;
    for (const entry of [...list]) {
      if (event.isCanceled() && !entry.receiveCanceled) continue;
      try {
        await entry.fn(event);
      } catch (err) {
        logError('MOD-EVENT', `[${this.busName}] mod=${entry.modId} event=${event.name} error: ${err && err.message ? err.message : err}`);
      }
    }
    return event;
  }

  clear() {
    this._listeners.clear();
  }
}

// 全局核心事件总线（对应 NeoForge.EVENT_BUS）
const ojEventBus = new EventBus('oj');

// 核心事件名目录（供文档、VSCode 插件、Studio 和 Mod 引用）
const CORE_EVENTS = Object.freeze({
  SERVER_STARTED: 'noldoj:server.started',
  SERVER_STOPPING: 'noldoj:server.stopping',
  USER_BEFORE_LOGIN: 'noldoj:user.before_login',
  USER_AFTER_LOGIN: 'noldoj:user.after_login',
  USER_AFTER_REGISTER: 'noldoj:user.after_register',
  SUBMISSION_BEFORE_CREATE: 'noldoj:submission.before_create',
  SUBMISSION_AFTER_CREATE: 'noldoj:submission.after_create',
  JUDGE_BEFORE_RUN: 'noldoj:judge.before_run',
  JUDGE_AFTER_FINISH: 'noldoj:judge.after_finish',
  PROBLEM_AFTER_CREATE: 'noldoj:problem.after_create',
  PROBLEM_AFTER_UPDATE: 'noldoj:problem.after_update',
  PROBLEM_AFTER_DELETE: 'noldoj:problem.after_delete',
  CONTEST_AFTER_CREATE: 'noldoj:contest.after_create',
  DISCUSSION_BEFORE_CREATE: 'noldoj:discussion.before_create',
  DISCUSSION_AFTER_CREATE: 'noldoj:discussion.after_create'
});

module.exports = {
  EventPriority,
  ModEvent,
  EventBus,
  ojEventBus,
  CORE_EVENTS
};
