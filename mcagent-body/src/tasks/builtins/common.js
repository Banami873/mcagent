'use strict';

// 内置任务的共享小工具：只做观察结果读取、库存槽位统计与移动结果归类，
// 不封装动作，所有身体动作仍通过 ctx.act 调用原子能力。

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
  if (!actResult || typeof actResult !== 'object') return '';
  const inner = actResult.result;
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

module.exports = {
  INVENTORY_SLOTS,
  observedPosition,
  distance,
  round,
  usedInventorySlots,
  readMoveOutcome,
  verifyArrived,
  finishMove,
};
