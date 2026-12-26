'use strict';

// 高层仓储存取任务 storage.deposit / storage.withdraw：
// 只在授权区域内扫描容器，靠近后经容器原子能力打开、存取、关闭，并回读背包/容器核对真实变化。
// 不直接操作底层角色，不丢弃物品；容器满/数量不足/不可达均按统一 reason 阻塞。

const { TaskError } = require('../errors');
const { normalizeScope } = require('../../capabilities');
const { CONTAINER_BLOCKS } = require('../../primitives/container');
const { reasonOf } = require('../../primitives/reasons');
const {
  observedPosition,
  distance,
  blockKey,
  inventoryCount,
  approachTarget,
  isAbortCode,
  bareName,
} = require('./common');

const ITEM_ID_RE = /^[a-z0-9_]+$/;
const MAX_ITEM_COUNT = 2304;
const SCAN_COUNT = 64;
const CONTAINER_BLOCK_LIST = Object.freeze([...CONTAINER_BLOCKS]);
const HARD_BLOCK_CODES = new Set([
  'out_of_scope', 'protected_block', 'block_not_allowed', 'capability_unavailable', 'invalid_params',
]);

function validateStorageBase(params) {
  const item = bareName(params.item);
  if (!ITEM_ID_RE.test(item)) {
    throw new TaskError('invalid_params', 'item 必须是物品 ID（小写字母、数字、下划线，如 cobblestone）', {
      param: 'item', value: params.item,
    });
  }
  if (params.count !== undefined
    && (!Number.isInteger(params.count) || params.count < 1 || params.count > MAX_ITEM_COUNT)) {
    throw new TaskError('invalid_params', `count 必须在 1–${MAX_ITEM_COUNT} 之间`, {
      param: 'count', value: params.count,
    });
  }
}

function validateDeposit(params) {
  validateStorageBase(params);
}

function validateWithdraw(params) {
  validateStorageBase(params);
}

function findRegion(ctx, regionId) {
  const scope = normalizeScope(ctx.scope);
  return (scope.regions || []).find((r) => r.id === regionId) || null;
}

function validBlock(b) {
  return b && typeof b.x === 'number' && Number.isFinite(b.x)
    && typeof b.y === 'number' && Number.isFinite(b.y)
    && typeof b.z === 'number' && Number.isFinite(b.z);
}

async function scanContainers(ctx, region) {
  try {
    const scanned = await ctx.act('scan', {
      min: region.min,
      max: region.max,
      blocks: [...CONTAINER_BLOCK_LIST],
      count: SCAN_COUNT,
    });
    const hits = scanned && scanned.state && Array.isArray(scanned.state.blocks)
      ? scanned.state.blocks
      : [];
    return { ok: true, hits: hits.filter(validBlock) };
  } catch (err) {
    if (err && isAbortCode(err.code)) throw err;
    if (err && ['out_of_scope', 'region_too_large', 'scan_failed', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
      return { ok: false, reason: err.code };
    }
    throw err;
  }
}

function sortByDistance(hits, selfPos) {
  const list = hits.slice();
  if (selfPos) list.sort((a, b) => distance(a, selfPos) - distance(b, selfPos));
  return list;
}

function countInWindowSummary(window, item) {
  const items = window && Array.isArray(window.items) ? window.items : [];
  let sum = 0;
  for (const it of items) {
    if (!it || bareName(it.name) !== item) continue;
    const count = Number(it.count) || 0;
    if (count > 0) sum += count;
  }
  return sum;
}

async function openContainerAt(ctx, pos, detail) {
  const res = await ctx.act('container_open', { x: pos.x, y: pos.y, z: pos.z });
  const state = res && res.state && typeof res.state === 'object' ? res.state : {};
  const windowId = state.window_id === undefined || state.window_id === null
    ? ''
    : String(state.window_id).trim();
  if (!windowId) throw new TaskError('no_open_window', '容器能力未返回 window_id', detail);
  return { windowId, window: state.window || null, target: state.target || null };
}

async function closeContainer(ctx, windowId) {
  if (!windowId) return;
  try {
    await ctx.act('container_close', { window_id: windowId });
  } catch (err) {
    if (err && (err.code === 'cancelled' || err.code === 'preempted') && ctx.signal && ctx.signal.aborted) throw err;
    if (err && err.code === 'timeout' && ctx.signal && ctx.signal.aborted) throw err;
    // 关闭失败不覆盖主结果；能力层在取消时会自行清理窗口状态。
  }
}

function registerStorageDeposit(registry) {
  return registry.define({
    name: 'storage.deposit',
    version: 1,
    title: '存入物品（授权区域内找容器存入并回读背包与容器数量）',
    params: {
      region: 'region_id',
      item: 'item_id',
      count: 'int>=1?',
    },
    validate: validateDeposit,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 180000,
    requires: ['move', 'scan', 'container_open', 'container_put', 'container_close'],
    async run(ctx, params) {
      const item = bareName(params.item);
      const requested = params.count === undefined ? null : params.count;
      const region = findRegion(ctx, params.region);
      if (!region) {
        return {
          status: 'blocked',
          reason: 'region_not_authorized',
          data: { region: params.region, item, count: requested },
        };
      }
      const state = ctx.shared;
      if (!state.tried || typeof state.tried !== 'object') state.tried = {};
      if (!Number.isInteger(state.checked) || state.checked < 0) state.checked = 0;
      if (state.lastError === undefined) state.lastError = null;
      if (state.baseline === undefined) state.baseline = null;
      if (!Array.isArray(state.containers)) state.containers = [];

      return ctx.loop({
        maxIterations: 160,
        noProgressLimit: 4,
        maxConsecutiveFailures: 2,
      }, async ({ guard }) => {
        const obs = await ctx.observe();
        if (obs && obs.status && obs.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: { region: region.id, item, count: requested } };
        }
        const invNow = inventoryCount(obs.inventory, item);
        if (state.baseline === null) state.baseline = invNow;
        const target = requested === null ? state.baseline : requested;
        const deposited = Math.max(0, state.baseline - invNow);
        const remaining = Math.max(0, target - deposited);
        const base = {
          region: region.id, item, count: target, needed: target, found: invNow, have: invNow, deposited, remaining,
        };
        if (target <= 0) {
          return { status: 'blocked', reason: 'missing_materials', data: { ...base, found: 0, have: 0 } };
        }
        if (remaining <= 0) {
          const last = state.containers.length > 0 ? state.containers[state.containers.length - 1] : null;
          const evidence = {
            region: region.id,
            item,
            count: target,
            deposited,
            before: {
              inventory: state.baseline,
              container: last ? last.before.container : null,
            },
            after: {
              inventory: invNow,
              container: last ? last.after.container : null,
            },
            inventory_delta: invNow - state.baseline,
            container_delta: last ? last.after.container - last.before.container : null,
            containers: state.containers.slice(),
            containers_checked: state.checked,
            ...(last ? { container: last.container } : {}),
          };
          ctx.progress({ step: 'deposited', ...evidence });
          return { status: 'succeeded', data: { ...evidence, verified: true } };
        }
        if (invNow < remaining) {
          return { status: 'blocked', reason: 'missing_materials', data: base };
        }

        const scan = await scanContainers(ctx, region);
        if (!scan.ok) return { status: 'blocked', reason: scan.reason, data: base };
        const hits = scan.hits;
        const selfPos = observedPosition(obs);
        const available = sortByDistance(hits, selfPos).filter((h) => !state.tried[blockKey(h)]);
        if (available.length === 0) {
          const reason = state.lastError && state.lastError.reason
            ? state.lastError.reason
            : 'target_not_found';
          return {
            status: 'blocked',
            reason,
            data: {
              ...base,
              containers: hits.length,
              attempted: state.checked,
              trips: state.containers.slice(),
              ...(state.lastError ? { last_error: state.lastError } : {}),
            },
          };
        }

        const chosen = available[0];
        const targetPos = { x: chosen.x, y: chosen.y, z: chosen.z };
        const key = blockKey(targetPos);
        const container = { ...targetPos, block: chosen.name || 'container' };
        ctx.progress({ step: 'container_found', region: region.id, container, item, count: target, remaining });

        const approached = await approachTarget(ctx, targetPos, {
          range: 2,
          timeoutMs: 20000,
          reachDistance: 5,
          extra: { ...base, container },
        });
        if (approached) {
          if (approached.status === 'failed' && approached.reason === 'died') {
            return { status: 'failed', reason: 'died', data: { ...base, container } };
          }
          state.tried[key] = true;
          state.checked += 1;
          state.lastError = {
            reason: approached.reason || approached.status || 'target_not_found',
            stage: 'move',
            container,
          };
          guard.checkpoint(`deposit:skip_move:${key}:${state.lastError.reason}:${state.checked}`);
          ctx.progress({ step: 'skip', container, reason: state.lastError.reason });
          return undefined;
        }

        let opened;
        try {
          opened = await openContainerAt(ctx, targetPos, { ...base, container });
        } catch (err) {
          if (err && (err.code === 'cancelled' || err.code === 'preempted')) throw err;
          if (err && err.code === 'timeout') {
            return { status: 'blocked', reason: 'timeout', data: { ...base, container } };
          }
          if (err && HARD_BLOCK_CODES.has(err.code)) {
            return { status: 'blocked', reason: err.code, data: { ...base, container } };
          }
          const code = err && err.code ? err.code : 'unknown_error';
          state.tried[key] = true;
          state.checked += 1;
          state.lastError = { reason: code, stage: 'open', container };
          guard.checkpoint(`deposit:skip_open:${key}:${code}:${state.checked}`);
          ctx.progress({ step: 'skip', container, reason: code });
          return undefined;
        }

        const windowId = opened.windowId;
        const containerBefore = countInWindowSummary(opened.window, item);
        const want = Math.min(remaining, invNow);
        let putCount = 0;
        let putFailed = null;
        let containerFull = false;
        let fullDetail = null;
        try {
          try {
            const res = await ctx.act('container_put', { window_id: windowId, item, count: want });
            putCount = Number(res && res.state && res.state.put) || 0;
          } catch (err) {
            if (err && (err.code === 'cancelled' || err.code === 'preempted')) throw err;
            if (err && err.code === 'inventory_full') {
              containerFull = true;
              fullDetail = err.detail || null;
              const capacity = err.detail && Number(err.detail.capacity);
              if (Number.isFinite(capacity) && capacity > 0) {
                const retryCount = Math.min(capacity, want);
                try {
                  const res = await ctx.act('container_put', { window_id: windowId, item, count: retryCount });
                  putCount = Number(res && res.state && res.state.put) || 0;
                } catch (err2) {
                  if (err2 && (err2.code === 'cancelled' || err2.code === 'preempted')) throw err2;
                  putFailed = err2;
                }
              }
            } else {
              putFailed = err;
            }
          }
        } finally {
          await closeContainer(ctx, windowId);
        }

        if (putFailed) {
          const code = putFailed.code || 'unknown_error';
          if (code === 'timeout') {
            return { status: 'blocked', reason: 'timeout', data: { ...base, container } };
          }
          if (code === 'inventory_full') {
            state.tried[key] = true;
            state.checked += 1;
            state.lastError = {
              reason: 'inventory_full',
              stage: 'put',
              container,
              ...(putFailed.detail ? { detail: putFailed.detail } : {}),
            };
            guard.checkpoint(`deposit:full:${key}:${state.checked}`);
            ctx.progress({ step: 'container_full', container });
            return undefined;
          }
          if (code === 'target_not_found' || code === 'item_not_found') {
            return { status: 'blocked', reason: 'missing_materials', data: { ...base, container } };
          }
          if (code === 'verification_failed') {
            return {
              status: 'failed',
              reason: 'verification_failed',
              data: { ...base, container, detail: putFailed.detail || null },
            };
          }
          if (HARD_BLOCK_CODES.has(code)) {
            return { status: 'blocked', reason: code, data: { ...base, container } };
          }
          return {
            status: 'failed',
            reason: reasonOf(putFailed),
            data: { ...base, container, code },
          };
        }
        if (containerFull && putCount === 0) {
          state.tried[key] = true;
          state.checked += 1;
          state.lastError = {
            reason: 'inventory_full',
            stage: 'put',
            container,
            ...(fullDetail ? { detail: fullDetail } : {}),
          };
          guard.checkpoint(`deposit:full:${key}:${state.checked}`);
          ctx.progress({ step: 'container_full', container, item, deposited, remaining });
          return undefined;
        }
        if (putCount <= 0 || putCount > want || (!containerFull && putCount !== want)) {
          return {
            status: 'failed',
            reason: 'verification_failed',
            data: { ...base, container, deposited: putCount, expected: want },
          };
        }

        const afterObs = await ctx.observe();
        if (afterObs && afterObs.status && afterObs.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: { ...base, container } };
        }
        const invAfter = inventoryCount(afterObs.inventory, item);
        const invDelta = invAfter - invNow;

        let containerAfter = null;
        let readError = null;
        try {
          const reopened = await openContainerAt(ctx, targetPos, { ...base, container });
          try {
            containerAfter = countInWindowSummary(reopened.window, item);
          } finally {
            await closeContainer(ctx, reopened.windowId);
          }
        } catch (err) {
          if (err && (err.code === 'cancelled' || err.code === 'preempted')) throw err;
          if (err && err.code === 'timeout') {
            return { status: 'blocked', reason: 'timeout', data: { ...base, container } };
          }
          readError = err && err.code ? err.code : 'unknown_error';
        }

        const entry = {
          container,
          deposited: putCount,
          before: { inventory: invNow, container: containerBefore },
          after: { inventory: invAfter, container: containerAfter },
          inventory_delta: invDelta,
          container_delta: containerAfter === null ? null : containerAfter - containerBefore,
        };
        const failData = {
          region: region.id,
          item,
          count: target,
          deposited,
          ...entry,
          containers: state.containers.slice(),
        };
        if (readError !== null || containerAfter === null) {
          return {
            status: 'failed',
            reason: 'verification_failed',
            data: { ...failData, detail: { stage: 'readback', code: readError } },
          };
        }
        if (invDelta !== -putCount || containerAfter - containerBefore !== putCount) {
          return { status: 'failed', reason: 'verification_failed', data: failData };
        }
        state.containers.push(entry);
        state.checked += 1;
        const depositedNow = Math.max(0, state.baseline - invAfter);
        const remainingNow = Math.max(0, target - depositedNow);
        if (containerFull) {
          state.tried[key] = true;
          state.lastError = {
            reason: 'inventory_full',
            stage: 'put',
            container,
            ...(fullDetail ? { detail: fullDetail } : {}),
          };
        }
        guard.checkpoint(`deposit:trip:${key}:${putCount}:${state.containers.length}`);
        if (containerFull) {
          ctx.progress({
            step: 'container_full',
            container,
            item,
            deposited: depositedNow,
            remaining: remainingNow,
          });
        } else {
          ctx.progress({ step: 'deposited', partial: true, ...entry });
        }
        return undefined;
      });
    },
  });
}

function registerStorageWithdraw(registry) {
  return registry.define({
    name: 'storage.withdraw',
    version: 1,
    title: '取出物品（授权区域内逐容器查找并取出，回读背包增量）',
    params: {
      region: 'region_id',
      item: 'item_id',
      count: 'int>=1?',
    },
    validate: validateWithdraw,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 180000,
    requires: ['move', 'scan', 'container_open', 'container_take', 'container_close'],
    async run(ctx, params) {
      const item = bareName(params.item);
      const target = params.count === undefined ? 1 : params.count;
      const region = findRegion(ctx, params.region);
      if (!region) {
        return {
          status: 'blocked',
          reason: 'region_not_authorized',
          data: { region: params.region, item, count: target },
        };
      }
      const state = ctx.shared;
      if (!state.visited || typeof state.visited !== 'object') state.visited = {};
      if (state.baseline === undefined) state.baseline = null;
      if (!Number.isInteger(state.checked) || state.checked < 0) state.checked = 0;
      if (!Number.isInteger(state.withdrawn) || state.withdrawn < 0) state.withdrawn = 0;
      if (state.lastError === undefined) state.lastError = null;
      if (!Array.isArray(state.containers)) state.containers = [];

      const insufficient = (extra = {}) => {
        const found = state.withdrawn;
        const reason = found > 0
          ? 'missing_materials'
          : (state.lastError && state.lastError.reason ? state.lastError.reason : 'target_not_found');
        return {
          status: 'blocked',
          reason,
          data: {
            region: region.id,
            item,
            count: target,
            needed: target,
            found,
            withdrawn: found,
            remaining: Math.max(0, target - found),
            containers_checked: state.checked,
            containers: state.containers.slice(),
            ...(state.lastError ? { last_error: state.lastError } : {}),
            ...extra,
          },
        };
      };

      return ctx.loop({
        maxIterations: 128,
        noProgressLimit: 4,
        maxConsecutiveFailures: 2,
      }, async ({ guard }) => {
        const obs = await ctx.observe();
        if (obs && obs.status && obs.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: { region: region.id, item, count: target } };
        }
        const invNow = inventoryCount(obs.inventory, item);
        if (state.baseline === null) state.baseline = invNow;
        state.withdrawn = Math.max(0, invNow - state.baseline);
        if (state.withdrawn >= target) {
          return {
            status: 'succeeded',
            data: {
              region: region.id,
              item,
              count: target,
              withdrawn: state.withdrawn,
              before: state.baseline,
              after: invNow,
              containers_checked: state.checked,
              containers: state.containers.slice(),
              verified: true,
            },
          };
        }

        const scan = await scanContainers(ctx, region);
        if (!scan.ok) {
          return {
            status: 'blocked',
            reason: scan.reason,
            data: { region: region.id, item, count: target, needed: target, found: state.withdrawn },
          };
        }
        const hits = scan.hits;
        const selfPos = observedPosition(obs);
        const available = sortByDistance(hits, selfPos).filter((h) => !state.visited[blockKey(h)]);
        if (available.length === 0) return insufficient({ containers_found: hits.length });

        const chosen = available[0];
        const targetPos = { x: chosen.x, y: chosen.y, z: chosen.z };
        const key = blockKey(targetPos);
        const container = { ...targetPos, block: chosen.name || 'container' };
        ctx.progress({ step: 'container_found', region: region.id, container, item, count: target });

        const approached = await approachTarget(ctx, targetPos, {
          range: 2,
          timeoutMs: 20000,
          reachDistance: 5,
          extra: { region: region.id, item, count: target, container },
        });
        if (approached) {
          if (approached.status === 'failed' && approached.reason === 'died') {
            return { status: 'failed', reason: 'died', data: { region: region.id, item, count: target, container } };
          }
          state.visited[key] = true;
          state.checked += 1;
          state.lastError = {
            reason: approached.reason || approached.status || 'target_not_found',
            stage: 'move',
            container,
          };
          guard.checkpoint(`withdraw:skip_move:${key}:${state.checked}`);
          ctx.progress({ step: 'skip', container, reason: state.lastError.reason });
          return undefined;
        }

        let opened;
        try {
          opened = await openContainerAt(ctx, targetPos, { region: region.id, item, count: target, container });
        } catch (err) {
          if (err && (err.code === 'cancelled' || err.code === 'preempted')) throw err;
          if (err && err.code === 'timeout') {
            return { status: 'blocked', reason: 'timeout', data: { region: region.id, item, count: target, container } };
          }
          if (err && HARD_BLOCK_CODES.has(err.code)) {
            return { status: 'blocked', reason: err.code, data: { region: region.id, item, count: target, container } };
          }
          const code = err && err.code ? err.code : 'unknown_error';
          state.visited[key] = true;
          state.checked += 1;
          state.lastError = { reason: code, stage: 'open', container };
          guard.checkpoint(`withdraw:skip_open:${key}:${code}:${state.checked}`);
          ctx.progress({ step: 'skip', container, reason: code });
          return undefined;
        }

        const windowId = opened.windowId;
        const have = countInWindowSummary(opened.window, item);
        if (have <= 0) {
          await closeContainer(ctx, windowId);
          state.visited[key] = true;
          state.checked += 1;
          guard.checkpoint(`withdraw:empty:${key}:${state.checked}`);
          ctx.progress({ step: 'container_empty', container, item });
          return undefined;
        }

        const remainingNeed = Math.max(1, target - state.withdrawn);
        const takeCount = Math.min(remainingNeed, have);
        let taken = 0;
        let takeFailed = null;
        try {
          const res = await ctx.act('container_take', { window_id: windowId, item, count: takeCount });
          taken = Number(res && res.state && res.state.taken) || 0;
        } catch (err) {
          if (err && (err.code === 'cancelled' || err.code === 'preempted')) throw err;
          takeFailed = err;
        } finally {
          await closeContainer(ctx, windowId);
        }

        if (takeFailed) {
          const code = takeFailed.code || 'unknown_error';
          if (code === 'timeout') {
            return { status: 'blocked', reason: 'timeout', data: { region: region.id, item, count: target, container } };
          }
          if (code === 'inventory_full') {
            return { status: 'blocked', reason: 'inventory_full', data: { region: region.id, item, count: target, container } };
          }
          if (code === 'target_not_found' || code === 'item_not_found') {
            state.visited[key] = true;
            state.checked += 1;
            guard.checkpoint(`withdraw:gone:${key}:${state.checked}`);
            return undefined;
          }
          if (code === 'verification_failed') {
            return {
              status: 'failed',
              reason: 'verification_failed',
              data: { region: region.id, item, count: target, container, detail: takeFailed.detail || null },
            };
          }
          if (HARD_BLOCK_CODES.has(code)) {
            return { status: 'blocked', reason: code, data: { region: region.id, item, count: target, container } };
          }
          return {
            status: 'failed',
            reason: reasonOf(takeFailed),
            data: { region: region.id, item, count: target, container, code },
          };
        }

        const afterObs = await ctx.observe();
        if (afterObs && afterObs.status && afterObs.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: { region: region.id, item, count: target, container } };
        }
        const afterCount = inventoryCount(afterObs.inventory, item);
        const increment = afterCount - invNow;
        const evidence = {
          region: region.id,
          item,
          count: target,
          container,
          taken,
          before: invNow,
          after: afterCount,
          increment,
          containers_checked: state.checked + 1,
        };
        if (taken <= 0 || increment < taken) {
          return { status: 'failed', reason: 'verification_failed', data: evidence };
        }
        state.withdrawn = Math.max(0, afterCount - state.baseline);
        state.visited[key] = true;
        state.checked += 1;
        state.containers.push({
          container,
          taken,
          before: invNow,
          after: afterCount,
          increment,
        });
        guard.checkpoint(`withdraw:${key}:${state.withdrawn}:${state.checked}`);
        ctx.progress({ step: 'withdrawn', ...evidence, withdrawn: state.withdrawn });
        if (state.withdrawn >= target) {
          return {
            status: 'succeeded',
            data: {
              region: region.id,
              item,
              count: target,
              withdrawn: state.withdrawn,
              before: state.baseline,
              after: afterCount,
              containers_checked: state.checked,
              verified: true,
              containers: state.containers.slice(),
            },
          };
        }
        return undefined;
      });
    },
  });
}

module.exports = {
  registerStorageDeposit,
  registerStorageWithdraw,
  validateDeposit,
  validateWithdraw,
  MAX_ITEM_COUNT,
};
