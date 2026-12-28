'use strict';

const { TaskError } = require('./errors');

// 动作级失败补救表：只处理单个动作可以自愈的原因。
// 任务级原因（缺料、背包满、无路径、找不到目标）由任务与 provision/needs 逻辑处理；
// 取消、抢占、超时、断线、死亡不在本层重发；越权与保护类原因绝不补救。

const DEFAULT_MAX_PER_REASON = 1;
const DEFAULT_MAX_TOTAL = 2;
const DEFAULT_COOLDOWN_MS = 5000;
const DEFAULT_WAIT_MS = 100;

// 明确不补救的原因，列出来便于对照 reasons.js；表里没有的原因同样不补救。
const NO_REMEDY_REASONS = Object.freeze([
  'out_of_scope',
  'protected_block',
  'wrong_item',
  'capability_unavailable',
  'cancelled',
  'preempted',
  'interrupted',
  'timeout',
  'dead',
  'not_connected',
]);

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function targetCoords(params) {
  if (!params || typeof params !== 'object') return null;
  const pick = (value) => {
    if (Array.isArray(value)) {
      if (value.length === 3 && value.every(isFiniteNumber)) return { x: value[0], y: value[1], z: value[2] };
      return null;
    }
    if (value && typeof value === 'object' && isFiniteNumber(value.x) && isFiniteNumber(value.y) && isFiniteNumber(value.z)) {
      return { x: value.x, y: value.y, z: value.z };
    }
    return null;
  };
  return pick(params) || pick(params.pos) || pick(params.target) || pick(params.position);
}

function abortCode(signal) {
  const reason = signal && signal.reason;
  if (reason === 'preempted' || reason === 'timeout') return reason;
  return 'cancelled';
}

// 可取消等待：任务取消/抢占时立即退出，交给内核放弃补救。
function waitCancellable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new TaskError(abortCode(signal), '补救等待被中止'));
      return;
    }
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(new TaskError(abortCode(signal), '补救等待被中止'));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitThenRetry(ctx, info) {
  const waitMs = info && info.waitMs !== undefined ? info.waitMs : DEFAULT_WAIT_MS;
  await waitCancellable(waitMs, ctx.signal);
  return { retry: true };
}

const REMEDY_TABLE = Object.freeze({
  no_tool: Object.freeze({
    name: 'select_tool',
    when: (info) => targetCoords(info && info.params) !== null,
    async run(ctx, info) {
      const coords = targetCoords(info && info.params);
      if (!coords) return { retry: false };
      await ctx.act('select_tool', coords);
      return { retry: true };
    },
  }),
  verification_failed: Object.freeze({
    name: 'observe',
    when: () => true,
    async run(ctx) {
      await ctx.observe();
      return { retry: true };
    },
  }),
  target_occupied: Object.freeze({
    name: 'wait',
    when: () => true,
    run: waitThenRetry,
  }),
  not_interactable: Object.freeze({
    name: 'wait',
    when: () => true,
    run: waitThenRetry,
  }),
});

function createRemedyState() {
  return { counts: {}, lastAt: {}, total: 0 };
}

function readLimit(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new TaskError('invalid_params', `${name} 必须为大于等于 0 的整数`);
  }
  return value;
}

function readDuration(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TaskError('invalid_params', `${name} 必须为非负数`);
  }
  return value;
}

// 默认补救策略：按任务运行记录次数与冷却，resolve 返回可执行的补救项或 null。
function createRemedyPolicy(options = {}) {
  const opts = options || {};
  const maxPerReason = readLimit(opts.maxPerReason, DEFAULT_MAX_PER_REASON, 'maxPerReason');
  const maxTotal = readLimit(opts.maxTotal, DEFAULT_MAX_TOTAL, 'maxTotal');
  const cooldownMs = readDuration(opts.cooldownMs, DEFAULT_COOLDOWN_MS, 'cooldownMs');
  const waitMs = readDuration(opts.waitMs, DEFAULT_WAIT_MS, 'waitMs');
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();

  return {
    resolve(reason, info, state) {
      if (typeof reason !== 'string') return null;
      const entry = REMEDY_TABLE[reason];
      if (!entry) return null;
      const st = state || createRemedyState();
      if (!st.counts) st.counts = {};
      if (!st.lastAt) st.lastAt = {};
      if (st.total === undefined) st.total = 0;
      if (st.total >= maxTotal) return null;
      if ((st.counts[reason] || 0) >= maxPerReason) return null;
      const at = now();
      if (st.lastAt[reason] !== undefined && at - st.lastAt[reason] < cooldownMs) return null;
      if (typeof entry.when === 'function' && !entry.when(info)) return null;
      st.total += 1;
      st.counts[reason] = (st.counts[reason] || 0) + 1;
      st.lastAt[reason] = at;
      return {
        name: entry.name,
        run: (ctx, runInfo) => entry.run(ctx, { ...runInfo, waitMs }),
      };
    },
  };
}

module.exports = {
  REMEDY_TABLE,
  NO_REMEDY_REASONS,
  createRemedyPolicy,
  createRemedyState,
  targetCoords,
};
