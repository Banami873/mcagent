'use strict';

const { TaskError } = require('../errors');
const { normalizeScope } = require('../../capabilities');
const {
  INVENTORY_SLOTS,
  usedInventorySlots,
  observedPosition,
  distance,
  round,
} = require('./common');

const LOG_PATTERN = '^(?:stripped_)?[a-z0-9_]+_(?:log|wood|stem|hyphae)$';
const LOG_RE = new RegExp(LOG_PATTERN);
const MAX_TARGET_LOGS = 64;
const DEFAULT_TARGET_LOGS = 1;

function posKey(p) {
  return `${p.x},${p.y},${p.z}`;
}

function treeComponent(hits, seed) {
  const byKey = new Map(hits.map((h) => [posKey(h), h]));
  const seen = new Set([posKey(seed)]);
  const queue = [seed];
  const out = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    out.push({ x: cur.x, y: cur.y, z: cur.z });
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const key = `${cur.x + dx},${cur.y + dy},${cur.z + dz}`;
          if (seen.has(key) || !byKey.has(key)) continue;
          seen.add(key);
          queue.push(byKey.get(key));
        }
      }
    }
  }
  return out;
}

function validateWoodcut(params) {
  if (params.species !== undefined && !LOG_RE.test(params.species)) {
    throw new TaskError('invalid_params', 'species 必须是原木/木头类方块 ID（如 oak_log）', {
      param: 'species',
      value: params.species,
    });
  }
  if (params.count !== undefined && params.count > MAX_TARGET_LOGS) {
    throw new TaskError('invalid_params', `count 不能超过 ${MAX_TARGET_LOGS}`, {
      param: 'count',
      max: MAX_TARGET_LOGS,
    });
  }
}

function registerWoodcutGather(registry) {
  return registry.define({
    name: 'woodcut.gather',
    version: 1,
    title: '伐木（找树、砍净、拾取、背包管理）',
    params: {
      region: 'region_id',
      species: 'block_id?',
      count: 'int>=1?',
    },
    validate: validateWoodcut,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 300000,
    requires: ['move', 'scan', 'dig', 'select_tool', 'collect', 'inventory', 'toss'],
    async run(ctx, params) {
      const scope = normalizeScope(ctx.scope);
      const region = (scope.regions || []).find((r) => r.id === params.region);
      if (!region) {
        return {
          status: 'blocked',
          reason: 'region_not_authorized',
          data: { region: params.region },
        };
      }
      const targetCount = params.count === undefined ? DEFAULT_TARGET_LOGS : params.count;
      const species = params.species || null;
      const state = ctx.shared;
      if (!Number.isInteger(state.cut) || state.cut < 0) state.cut = 0;
      if (!Array.isArray(state.tree)) state.tree = null;
      if (!Number.isFinite(state.standY)) state.standY = null;
      if (!Number.isInteger(state.unconfirmedCollects) || state.unconfirmedCollects < 0) state.unconfirmedCollects = 0;

      const scanParams = species
        ? { min: region.min, max: region.max, blocks: [species], count: 128 }
        : { min: region.min, max: region.max, pattern: LOG_PATTERN, count: 128 };

      return ctx.loop({
        maxIterations: Math.max(20, targetCount * 12),
        noProgressLimit: 4,
        maxConsecutiveFailures: 2,
      }, async ({ guard }) => {
        if (state.cut >= targetCount && (!Array.isArray(state.tree) || state.tree.length === 0)) {
          return {
            status: 'succeeded',
            data: {
              region: region.id,
              species: species || 'any_log',
              cut: state.cut,
              target: targetCount,
            },
          };
        }

        const obs = await ctx.observe();
        if (obs && obs.status && obs.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: { cut: state.cut, target: targetCount } };
        }
        const slotsUsed = usedInventorySlots(obs.inventory);
        if (slotsUsed >= INVENTORY_SLOTS) {
          const unloaded = await ctx.task('inventory.unload', {});
          if (unloaded.status !== 'succeeded') {
            return {
              status: unloaded.status === 'failed' ? 'failed' : 'blocked',
              reason: `unload_${unloaded.reason || unloaded.status}`,
              data: {
                cut: state.cut,
                target: targetCount,
                unload: { reason: unloaded.reason || null, ...(unloaded.data || {}) },
              },
            };
          }
          const afterObs = await ctx.observe();
          const afterUsed = usedInventorySlots(afterObs.inventory);
          guard.checkpoint(`unload:${slotsUsed}->${afterUsed}`);
          return undefined;
        }

        let scanned;
        try {
          scanned = await ctx.act('scan', scanParams);
        } catch (err) {
          if (err && ['out_of_scope', 'region_too_large', 'scan_failed', 'capability_unavailable'].includes(err.code)) {
            return { status: 'blocked', reason: err.code, data: { cut: state.cut, target: targetCount } };
          }
          throw err;
        }
        const hits = scanned && scanned.state && Array.isArray(scanned.state.blocks) ? scanned.state.blocks.slice() : [];
        const hitByKey = new Map(hits.map((h) => [posKey(h), h]));
        if (Array.isArray(state.tree) && state.tree.length > 0) {
          state.tree = state.tree
            .map((p) => hitByKey.get(posKey(p)))
            .filter(Boolean)
            .map((p) => ({ x: p.x, y: p.y, z: p.z }));
          if (state.tree.length === 0) {
            state.tree = null;
            state.standY = null;
          }
        }
        if (hits.length === 0) {
          if (state.cut >= targetCount) {
            return {
              status: 'succeeded',
              data: {
                region: region.id,
                species: species || 'any_log',
                cut: state.cut,
                target: targetCount,
              },
            };
          }
          return {
            status: 'blocked',
            reason: 'no_targets',
            data: {
              region: region.id,
              species: species || 'any_log',
              cut: state.cut,
              target: targetCount,
            },
          };
        }
        const selfPos = observedPosition(obs);
        const byDist = (a, b) => (selfPos ? distance(a, selfPos) - distance(b, selfPos) : 0);
        if (!state.tree) {
          const seed = hits.slice().sort(byDist)[0];
          state.tree = treeComponent(hits, seed);
          // 站在树干底部那层砍，上层原木靠触及距离够到；不能按原木自身高度站位。
          state.standY = Math.min(...state.tree.map((p) => p.y));
          guard.checkpoint(`tree:${seed.x},${seed.y},${seed.z}:${state.tree.length}:${state.cut}`);
        }
        const treeKeys = new Set(state.tree.map(posKey));
        const candidates = hits.filter((h) => treeKeys.has(posKey(h)));
        if (candidates.length === 0) {
          state.tree = null;
          state.standY = null;
          guard.checkpoint(`tree_cleared:${state.cut}`);
          return undefined;
        }
        candidates.sort(byDist);
        const target = candidates[0];
        const targetPos = { x: target.x, y: target.y, z: target.z };

        const moved = await ctx.act('move', {
          x: target.x,
          y: Number.isFinite(state.standY) ? state.standY : target.y,
          z: target.z,
          range: 2,
          timeout_ms: 20000,
        });
        const moveRes = moved && moved.state ? moved.state.result : null;
        const moveOutcome = moveRes && typeof moveRes === 'object'
          ? moveRes.result
          : '';
        if (moveOutcome === 'timeout') {
          const afterTimeout = await ctx.observe();
          const pos = observedPosition(afterTimeout);
          if (!pos || distance(pos, targetPos) > 5) {
            return {
              status: 'blocked',
              reason: 'move_timeout',
              data: { cut: state.cut, target: targetCount, target_block: target.name },
            };
          }
        } else if (moveOutcome !== 'arrived') {
          if (moveOutcome === 'no_path') {
            return { status: 'failed', reason: 'no_path', data: { cut: state.cut, target: targetCount } };
          }
          if (moveOutcome === 'stuck') {
            return { status: 'blocked', reason: 'stuck', data: { cut: state.cut, target: targetCount } };
          }
          if (moveOutcome === 'stopped') {
            return { status: 'blocked', reason: 'stopped', data: { cut: state.cut, target: targetCount } };
          }
          if (moveOutcome === 'died') {
            return { status: 'failed', reason: 'died', data: { cut: state.cut, target: targetCount } };
          }
          return {
            status: 'failed',
            reason: `move_${moveOutcome || 'unknown'}`,
            data: { cut: state.cut, target: targetCount },
          };
        }

        try {
          await ctx.act('select_tool', { x: target.x, y: target.y, z: target.z });
          await ctx.act('dig', { x: target.x, y: target.y, z: target.z });
        } catch (err) {
          if (err && err.code === 'out_of_range') {
            return {
              status: 'blocked',
              reason: 'out_of_range',
              data: { cut: state.cut, target: targetCount, target_block: target.name },
            };
          }
          if (err && err.code === 'block_missing') {
            if (Array.isArray(state.tree)) {
              state.tree = state.tree.filter((p) => posKey(p) !== posKey(targetPos));
              if (state.tree.length === 0) {
                state.tree = null;
                state.standY = null;
              }
            }
            guard.checkpoint(`gone:${target.x},${target.y},${target.z}:${state.cut}`);
            return undefined;
          }
          throw err;
        }

        state.cut += 1;
        if (Array.isArray(state.tree)) {
          state.tree = state.tree.filter((p) => posKey(p) !== posKey(targetPos));
          if (state.tree.length === 0) {
            state.tree = null;
            state.standY = null;
          }
        }
        ctx.progress({
          step: 'cut',
          cut: state.cut,
          target: targetCount,
          at: targetPos,
          block: target.name,
          tree_remaining: Array.isArray(state.tree) ? state.tree.length : 0,
        });
        guard.checkpoint(`cut:${target.x},${target.y},${target.z}:${state.cut}`);

        const collectParams = {
          x: target.x,
          y: target.y,
          z: target.z,
          radius: 3,
          count: 8,
          timeout_ms: 6000,
        };
        let collectConfirmed = false;
        for (let attempt = 0; attempt < 2 && !collectConfirmed; attempt += 1) {
          const collected = await ctx.act('collect', collectParams);
          collectConfirmed = Boolean(collected && collected.state && collected.state.confirmed === true);
        }
        if (!collectConfirmed) {
          state.unconfirmedCollects += 1;
          return {
            status: 'blocked',
            reason: 'collect_unconfirmed',
            data: {
              region: region.id,
              species: species || 'any_log',
              cut: state.cut,
              target: targetCount,
              unconfirmed_collects: state.unconfirmedCollects,
              last: { ...targetPos, block: target.name },
            },
          };
        }

        if (state.cut >= targetCount && (!Array.isArray(state.tree) || state.tree.length === 0)) {
          return {
            status: 'succeeded',
            data: {
              region: region.id,
              species: species || 'any_log',
              cut: state.cut,
              target: targetCount,
              collect_confirmed: true,
              last: {
                ...targetPos,
                block: target.name,
                distance: selfPos ? round(distance(selfPos, targetPos)) : null,
              },
            },
          };
        }
        return undefined;
      });
    },
  });
}

module.exports = { registerWoodcutGather, LOG_PATTERN, LOG_RE, MAX_TARGET_LOGS };
