'use strict';

// 来源：Embark-Ai（https://github.com/Syrthax/Embark-Ai），提交 67734237187315b668204df94d98be9a1ff2f149
// Copyright (c) 2026 Sarthak G，MIT License（见仓库 LICENSE；上游 package.json 写 ISC，以 LICENSE 为准）
// 本项目改动：CommonJS 化与字符串日志；去掉 Embark 的任务系统/LLM 执行器，改为可注入回调
// （取消移动、盲逃生、原始控制脱困、退出重连由 Session 执行）；保留按症状映射升级级别、冷却/衰减、
// 跨类优先级压制与唯一的退出/重连决策；保留 acquire/release 优先级租约供自保/死亡/位置修复让路使用。

const CLASSES = Object.freeze({
  TASK: 'TASK',
  STUCK: 'STUCK',
  DESYNC: 'DESYNC',
  MOVEMENT: 'MOVEMENT',
  CRITICAL_HP: 'CRITICAL_HP',
  IDLE: 'IDLE',
  ENTITY: 'ENTITY',
  COMBAT: 'COMBAT',
});

const SYMPTOMS = Object.freeze({
  DESYNC: 'DESYNC',
  STUCK: 'STUCK',
  MOVEMENT_TIMEOUT_STREAK: 'MOVEMENT_TIMEOUT_STREAK',
  TASK_HUNG: 'TASK_HUNG',
  ENTITY_ORPHAN: 'ENTITY_ORPHAN',
  COMBAT_STALL: 'COMBAT_STALL',
  CRITICAL_HP: 'CRITICAL_HP',
  IDLE: 'IDLE',
});

const SYMPTOM_TO_CLASS = {
  DESYNC: CLASSES.DESYNC,
  STUCK: CLASSES.STUCK,
  MOVEMENT_TIMEOUT_STREAK: CLASSES.MOVEMENT,
  TASK_HUNG: CLASSES.TASK,
  ENTITY_ORPHAN: CLASSES.ENTITY,
  COMBAT_STALL: CLASSES.COMBAT,
  CRITICAL_HP: CLASSES.CRITICAL_HP,
  IDLE: CLASSES.IDLE,
};

const PRIORITY = [
  'DESYNC',
  'STUCK',
  'MOVEMENT_TIMEOUT_STREAK',
  'TASK_HUNG',
  'ENTITY_ORPHAN',
  'COMBAT_STALL',
  'CRITICAL_HP',
  'IDLE',
];

const COOLDOWN_MS = {
  TASK: 8000,
  STUCK: 5000,
  DESYNC: 3000,
  MOVEMENT: 10000,
  CRITICAL_HP: 8000,
  IDLE: 120000,
  ENTITY: 10000,
  COMBAT: 5000,
};

const DECAY_MS = {
  TASK: 120000,
  STUCK: 60000,
  DESYNC: 60000,
  MOVEMENT: 120000,
  CRITICAL_HP: 60000,
  IDLE: 600000,
  ENTITY: 60000,
  COMBAT: 30000,
};

const MAX_LEVEL = {
  TASK: 4,
  STUCK: 3,
  DESYNC: 1,
  MOVEMENT: 3,
  CRITICAL_HP: 2,
  IDLE: 2,
  ENTITY: 2,
  COMBAT: 2,
};

const DEFAULT_HISTORY_LIMIT = 20;

function createRecoveryEngine(deps = {}) {
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const historyLimit = Number.isInteger(deps.historyLimit) && deps.historyLimit > 0
    ? deps.historyLimit : DEFAULT_HISTORY_LIMIT;
  const onReconnect = typeof deps.onReconnect === 'function' ? deps.onReconnect : () => {};
  const onCancelMotion = typeof deps.onCancelMotion === 'function' ? deps.onCancelMotion : () => {};
  const onBlindSurvival = typeof deps.onBlindSurvival === 'function' ? deps.onBlindSurvival : () => {};
  const onEscape = typeof deps.onEscape === 'function' ? deps.onEscape : () => {};

  const cs = {};
  for (const cls of Object.values(CLASSES)) {
    cs[cls] = { failures: 0, level: 0, lastAttemptAt: null };
  }

  let quitPending = false;

  // ── 优先级租约（兼容自保/死亡/位置修复的让路语义） ──────────────────────
  let active = null;
  let last = null;
  let seq = 0;
  const history = [];

  function isFiniteNumber(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function viewRecovery(entry) {
    if (!entry) return null;
    return {
      token: entry.token,
      action: entry.action,
      key: entry.key,
      priority: entry.priority,
      reason: entry.reason,
      since: entry.since,
      updated_at: entry.updated_at,
      ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
    };
  }

  function pushHistory(entry) {
    history.push(entry);
    while (history.length > historyLimit) history.shift();
  }

  function acquire(action, opts = {}) {
    if (!action || typeof action !== 'string') throw new Error('recovery action is required');
    const priority = isFiniteNumber(opts.priority) ? opts.priority : 0;
    const reason = opts.reason === undefined || opts.reason === null ? null : String(opts.reason);
    const key = opts.key ? String(opts.key) : action;
    const nowMs = now();
    if (active) {
      if (active.action === action && active.key === key) {
        active.priority = priority;
        active.reason = reason;
        active.updated_at = nowMs;
        return { accepted: true, reentrant: true, token: active.token, active: viewRecovery(active) };
      }
      if (priority > active.priority) {
        const prev = active;
        active = null;
        if (typeof prev.onPreempt === 'function') {
          try {
            prev.onPreempt({ by: action, priority, reason });
          } catch (err) {
            log(`recovery preempt hook failed: ${err && err.message ? err.message : String(err)}`);
          }
        }
        const preempted = viewRecovery(prev);
        last = { ...preempted, kind: 'preempted', preempted_by: action, at: nowMs };
        pushHistory(last);
        log(`recovery preempted ${prev.action} by ${action} (${priority} > ${prev.priority})`);
      } else {
        return { accepted: false, blockedBy: viewRecovery(active) };
      }
    }
    seq += 1;
    const entry = {
      token: `${action}#${seq}`,
      action,
      key,
      priority,
      reason,
      since: nowMs,
      updated_at: nowMs,
      onPreempt: typeof opts.onPreempt === 'function' ? opts.onPreempt : null,
      ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
    };
    active = entry;
    const viewed = viewRecovery(entry);
    last = { ...viewed, kind: 'acquired', at: nowMs };
    pushHistory(last);
    log(`recovery acquire ${action}${reason ? ` (${reason})` : ''} priority=${priority}`);
    return { accepted: true, token: entry.token, active: viewed };
  }

  function release(token) {
    if (!active || !token) return false;
    if (active.token !== token) return false;
    const entry = active;
    active = null;
    last = { ...viewRecovery(entry), kind: 'released', at: now() };
    pushHistory(last);
    return true;
  }

  function record(action, opts = {}) {
    if (!action || typeof action !== 'string') throw new Error('recovery action is required');
    const entry = {
      token: null,
      action,
      key: opts.key ? String(opts.key) : action,
      priority: isFiniteNumber(opts.priority) ? opts.priority : null,
      reason: opts.reason === undefined || opts.reason === null ? null : String(opts.reason),
      since: now(),
      updated_at: now(),
      kind: 'record',
      ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
    };
    last = { ...entry, at: entry.since };
    pushHistory(last);
    return last;
  }

  function releaseAll(reason = 'reset') {
    if (!active) return false;
    const entry = active;
    active = null;
    last = { ...viewRecovery(entry), kind: 'released', reason, at: now() };
    pushHistory(last);
    return true;
  }

  // ── 症状 → 恢复类 → 升级级别 → 执行 ─────────────────────────────────────
  function report(symptom, context = {}) {
    if (quitPending) return;
    const cls = SYMPTOM_TO_CLASS[symptom];
    if (!cls) {
      log(`recovery_unknown_symptom symptom=${symptom}`);
      return;
    }
    const nowMs = now();
    const myIdx = PRIORITY.indexOf(symptom);
    for (let i = 0; i < myIdx; i += 1) {
      const higherCls = SYMPTOM_TO_CLASS[PRIORITY[i]];
      const hs = cs[higherCls];
      if (hs.failures > 0 && (nowMs - hs.lastAttemptAt) < COOLDOWN_MS[higherCls]) {
        log(`recovery_suppressed symptom=${symptom} class=${cls} suppressedBy=${higherCls}`);
        return;
      }
    }
    recover(cls, { symptom, ...context });
  }

  function recover(cls, context = {}) {
    const s = cs[cls];
    if (!s) return;
    const nowMs = now();
    const elapsed = nowMs - s.lastAttemptAt;
    if (s.lastAttemptAt !== null && elapsed < COOLDOWN_MS[cls]) {
      log(`recovery_cooldown class=${cls} remainingMs=${COOLDOWN_MS[cls] - elapsed}`);
      return;
    }
    if (s.lastAttemptAt !== null && s.failures > 0 && elapsed > DECAY_MS[cls]) {
      log(`recovery_decay_reset class=${cls} hadLevel=${s.level} hadFailures=${s.failures}`);
      s.failures = 0;
      s.level = 0;
    }
    s.failures += 1;
    s.lastAttemptAt = nowMs;
    const prevLevel = s.level;
    s.level = Math.min(s.failures, MAX_LEVEL[cls]);
    log(`recovery_attempt class=${cls} level=${s.level} failures=${s.failures} symptom=${context.symptom || ''} source=${context.source || ''}`);
    if (s.level > prevLevel && prevLevel > 0) {
      log(`recovery_escalated class=${cls} from=${prevLevel} to=${s.level}`);
    }
    execute(cls, s.level, context);
  }

  function reset(cls) {
    const s = cs[cls];
    if (!s) return;
    s.failures = 0;
    s.level = 0;
  }

  function resetAll() {
    for (const cls of Object.values(CLASSES)) reset(cls);
    quitPending = false;
  }

  function execute(cls, level, context) {
    switch (cls) {
      case CLASSES.TASK:
        if (level <= 2) {
          onCancelMotion('recovery_task', context);
        } else if (level === 3) {
          onCancelMotion('recovery_task', context);
          onEscape(context);
        } else {
          quitSafely(cls, level, context);
        }
        break;
      case CLASSES.STUCK:
        if (level === 1) {
          onCancelMotion('recovery_stuck', context);
        } else if (level === 2) {
          onCancelMotion('recovery_stuck', context);
          onBlindSurvival({ ...context, stuck: true });
        } else {
          quitSafely(cls, level, context);
        }
        break;
      case CLASSES.DESYNC:
        quitSafely(cls, level, context);
        break;
      case CLASSES.MOVEMENT:
        if (level === 1) {
          onCancelMotion('recovery_movement', context);
        } else if (level === 2) {
          onCancelMotion('recovery_movement', context);
          onEscape(context);
        } else {
          quitSafely(cls, level, context);
        }
        break;
      case CLASSES.CRITICAL_HP:
        if (level === 1) {
          onBlindSurvival(context);
        } else {
          onCancelMotion('recovery_critical_hp', context);
          onEscape(context);
        }
        break;
      case CLASSES.IDLE:
        log(`recovery_idle_noop level=${level}`);
        break;
      case CLASSES.ENTITY:
        onCancelMotion('recovery_entity', context);
        break;
      case CLASSES.COMBAT:
        onCancelMotion('recovery_combat', context);
        break;
      default:
        break;
    }
  }

  // 恢复仲裁是唯一的退出/重连决策方；实际断开与重连由 Session 通过 onReconnect 执行。
  function quitSafely(cls, level, context) {
    if (quitPending) return;
    quitPending = true;
    const reason = cls === CLASSES.DESYNC
      ? 'entity_desync'
      : (cls === CLASSES.STUCK ? 'stuck_reconnect' : 'recovery_reconnect');
    log(`recovery_reconnect class=${cls} level=${level} reason=${reason} source=${context.source || ''}`);
    releaseAll(`recovery:${reason}`);
    try {
      onReconnect(reason, { ...context, class: cls, level });
    } catch (err) {
      log(`recovery_reconnect_failed ${err && err.message ? err.message : String(err)}`);
    }
  }

  function getState() {
    return Object.fromEntries(Object.entries(cs).map(([cls, s]) => [cls, { ...s }]));
  }

  function status() {
    return {
      active: viewRecovery(active),
      last,
      history: history.slice(),
      classes: getState(),
      quit_pending: quitPending,
    };
  }

  return {
    CLASSES,
    SYMPTOMS,
    report,
    reset,
    resetAll,
    getState,
    // 兼容原有恢复租约接口
    acquire,
    release,
    releaseAll,
    record,
    status,
  };
}

module.exports = {
  createRecoveryEngine,
  CLASSES,
  SYMPTOMS,
  SYMPTOM_TO_CLASS,
  PRIORITY,
  COOLDOWN_MS,
  DECAY_MS,
  MAX_LEVEL,
};
