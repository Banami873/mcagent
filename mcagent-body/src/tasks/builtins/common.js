'use strict';

// 内置任务的共享小工具：只做观察结果读取、库存槽位统计、移动结果归类、
// 只读方块视图与可取消等待，不封装动作；所有身体动作仍通过 ctx.act 调用原子能力。

const { TaskError } = require('../errors');
const { preferredPlank } = require('../../building/simple');

const INVENTORY_SLOTS = 36;

function finite(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function round(v, digits = 2) {
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}

function observedPosition(obs) {
  const self = obs && obs.status && obs.status.self;
  if (!self || !finite(self.x) || !finite(self.y) || !finite(self.z)) return null;
  return { x: self.x, y: self.y, z: self.z };
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function usedInventorySlots(inv) {
  const items = inv && Array.isArray(inv.items) ? inv.items : [];
  let used = 0;
  for (const item of items) {
    if (!item || !(Number(item.count) > 0)) continue;
    if (typeof item.slot === 'number' && (item.slot < 9 || item.slot > 44)) continue;
    used += 1;
  }
  return used;
}

function readMoveOutcome(actResult) {
  if (!actResult || typeof actResult !== 'object' || !actResult.state) return '';
  const inner = actResult.state.result;
  const outcome = inner && typeof inner === 'object' ? inner.result : inner;
  return typeof outcome === 'string' ? outcome : '';
}

async function verifyArrived(ctx, target, range) {
  const obs = await ctx.observe();
  const pos = observedPosition(obs);
  if (!pos) return { pos: null, dist: null, within: false };
  const dist = distance(pos, target);
  return { pos, dist, within: dist <= range + 1 };
}

// 将寻路原语结果转换为任务结果；到达或超时都先观察实际位置核对，不盲目重发。
async function finishMove(ctx, { target, range, data = {} }, moveResult) {
  const outcome = readMoveOutcome(moveResult);
  if (outcome === 'arrived' || outcome === 'timeout' || outcome === 'disconnected') {
    const check = await verifyArrived(ctx, target, range);
    const payload = {
      ...data,
      position: check.pos,
      distance: check.dist === null ? null : round(check.dist),
    };
    if (check.within) {
      if (outcome !== 'arrived') payload.verified_after = outcome;
      ctx.progress({ step: 'arrived', ...payload });
      return { status: 'succeeded', data: payload };
    }
    if (outcome === 'arrived') {
      return { status: 'blocked', reason: 'not_at_target', data: payload };
    }
    return {
      status: 'blocked',
      reason: outcome === 'timeout' ? 'move_timeout' : 'disconnected',
      data: payload,
    };
  }
  if (outcome === 'no_path') return { status: 'failed', reason: 'no_path', data };
  if (outcome === 'stuck') return { status: 'blocked', reason: 'stuck', data };
  if (outcome === 'stopped') return { status: 'blocked', reason: 'stopped', data };
  if (outcome === 'died') return { status: 'failed', reason: 'died', data };
  return { status: 'failed', reason: `move_${outcome || 'unknown'}`, data };
}

function bareName(name) {
  return String(name || '').replace(/^minecraft:/, '');
}

// 泛化木板名 planks 按背包现有木板/原木自动选具体木种；其他物品名原样返回。
function resolveGenericItem(itemName, inv) {
  const name = bareName(itemName);
  if (name !== 'planks') return name;
  const items = inv && Array.isArray(inv.items) ? inv.items : [];
  return preferredPlank({ inventory: { items: () => items } });
}

function blockKey(pos) {
  return `${pos.x},${pos.y},${pos.z}`;
}

function inventoryCount(inv, itemName) {
  const target = bareName(itemName);
  const items = inv && Array.isArray(inv.items) ? inv.items : [];
  let total = 0;
  for (const item of items) {
    if (!item || bareName(item.name) !== target) continue;
    const count = Number(item.count) || 0;
    if (count > 0) total += count;
  }
  return total;
}

// 把 inspect 能力返回的方块表包成只读的 bot-like 视图，供 terrain/building 的纯函数复用。
// 未观察的格子返回 null；已观察但未列出的格子视为空气。
function buildBlockView(inspected) {
  const cells = new Map();
  const list = inspected && Array.isArray(inspected.cells) ? inspected.cells : [];
  for (const cell of list) {
    if (!cell) continue;
    const view = {
      name: String(cell.name || 'air'),
      boundingBox: typeof cell.boundingBox === 'string' ? cell.boundingBox : 'block',
    };
    if (cell.diggable === false) view.diggable = false;
    cells.set(blockKey(cell), view);
  }
  const unobserved = new Set();
  const missing = inspected && Array.isArray(inspected.unobserved) ? inspected.unobserved : [];
  for (const cell of missing) {
    if (cell) unobserved.add(blockKey(cell));
  }
  const air = { name: 'air', boundingBox: 'empty', diggable: false };
  return {
    blockAt(pos) {
      const key = blockKey(pos);
      if (unobserved.has(key)) return null;
      return cells.get(key) || air;
    },
  };
}

function isReplaceableBlock(block) {
  if (!block) return false;
  const name = bareName(block.name);
  if (name === 'air' || name === 'cave_air' || name === 'void_air') return true;
  return block.boundingBox === 'empty' && name !== 'lava' && name !== 'water';
}

function isSolidBlock(block) {
  if (!block) return false;
  const name = bareName(block.name);
  if (name === 'air' || name === 'cave_air' || name === 'void_air') return false;
  if (block.boundingBox === 'empty') return false;
  return true;
}

function abortTaskError(signal) {
  const reason = signal && signal.aborted ? signal.reason : null;
  if (reason === 'preempted') return new TaskError('preempted', '任务被抢占');
  if (reason === 'timeout') return new TaskError('timeout', '任务超时');
  return new TaskError('cancelled', '任务已取消');
}

function isAbortCode(code) {
  return code === 'cancelled' || code === 'preempted' || code === 'timeout';
}

function sleepAbortable(ctx, ms) {
  return new Promise((resolve, reject) => {
    const signal = ctx && ctx.signal;
    if (signal && signal.aborted) {
      reject(abortTaskError(signal));
      return;
    }
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(abortTaskError(signal));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

// 只读检查一个盒子；区块未加载时做有限次等待，仍不可见则返回 blocked world_not_observed。
async function inspectBox(ctx, box, options = {}) {
  const attempts = options.attempts === undefined ? 5 : options.attempts;
  const intervalMs = options.intervalMs === undefined ? 250 : options.intervalMs;
  let last = null;
  for (let i = 0; i < attempts; i += 1) {
    let inspected;
    try {
      const res = await ctx.act('inspect', box);
      inspected = (res && res.state) || {};
    } catch (err) {
      if (err && ['out_of_scope', 'region_too_large', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
        return { ok: false, result: { status: 'blocked', reason: err.code, data: err.detail || {} } };
      }
      throw err;
    }
    const unobserved = inspected && Array.isArray(inspected.unobserved) ? inspected.unobserved : [];
    if (unobserved.length === 0) return { ok: true, inspected };
    last = inspected;
    if (i < attempts - 1) await sleepAbortable(ctx, intervalMs);
  }
  return {
    ok: false,
    result: {
      status: 'blocked',
      reason: 'world_not_observed',
      data: {
        unobserved: last && Array.isArray(last.unobserved) ? last.unobserved.length : 0,
        sample: last && Array.isArray(last.unobserved) ? last.unobserved.slice(0, 3) : [],
      },
    },
  };
}

// 移动到目标附近，结果按寻路结果归类；成功返回 null，否则返回任务结果对象。
async function approachTarget(ctx, target, options = {}) {
  const range = options.range === undefined ? 2 : options.range;
  const timeoutMs = options.timeoutMs === undefined ? 20000 : options.timeoutMs;
  const extra = options.extra ? { ...options.extra } : {};
  let moved;
  try {
    moved = await ctx.act('move', {
      x: target.x,
      y: target.y,
      z: target.z,
      range,
      timeout_ms: timeoutMs,
      ...(options.avoidWater ? { avoid_water: true } : {}),
    });
  } catch (err) {
    if (err && isAbortCode(err.code)) throw err;
    if (err && ['out_of_scope', 'invalid_params', 'capability_unavailable'].includes(err.code)) {
      return { status: 'blocked', reason: err.code, data: extra };
    }
    throw err;
  }
  const outcome = readMoveOutcome(moved);
  if (outcome === 'arrived') return null;
  if (outcome === 'timeout') {
    const after = await ctx.observe();
    const pos = observedPosition(after);
    const reach = options.reachDistance === undefined ? 5 : options.reachDistance;
    if (!pos || distance(pos, target) > reach) {
      return { status: 'blocked', reason: 'move_timeout', data: extra };
    }
    return null;
  }
  if (outcome === 'no_path') return { status: 'failed', reason: 'no_path', data: extra };
  if (outcome === 'stuck') return { status: 'blocked', reason: 'stuck', data: extra };
  if (outcome === 'stopped') return { status: 'blocked', reason: 'stopped', data: extra };
  if (outcome === 'died') return { status: 'failed', reason: 'died', data: extra };
  return { status: 'failed', reason: `move_${outcome || 'unknown'}`, data: extra };
}

module.exports = {
  INVENTORY_SLOTS,
  observedPosition,
  distance,
  round,
  usedInventorySlots,
  readMoveOutcome,
  verifyArrived,
  finishMove,
  bareName,
  resolveGenericItem,
  blockKey,
  inventoryCount,
  buildBlockView,
  isReplaceableBlock,
  isSolidBlock,
  isAbortCode,
  sleepAbortable,
  inspectBox,
  approachTarget,
};
