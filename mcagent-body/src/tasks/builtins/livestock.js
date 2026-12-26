'use strict';

// 高层任务 breed.animals / shear.sheep：在授权区域内完成动物繁殖与剪毛。
// 只经任务上下文调用能力：entities 读取区域实体、move 靠近、feed_animal 投喂、
// shear 剪毛、collect 拾取掉落的羊毛、observe 读背包统计；不直接引用 mineflayer。
// 完成判定以真实世界回读为准：幼崽实体数量增加、羊剪毛状态变化或背包羊毛增量。

const { TaskError } = require('../errors');
const { normalizeScope } = require('../../capabilities');
const { createMaterialRequest } = require('../provision');
const {
  observedPosition,
  distance,
  inventoryCount,
  approachTarget,
  isAbortCode,
  sleepAbortable,
  bareName,
} = require('./common');

const BREED_FOODS = Object.freeze({
  cow: 'wheat',
  sheep: 'wheat',
  pig: 'carrot',
  chicken: 'wheat_seeds',
  rabbit: 'carrot',
});
const BREED_ANIMALS = Object.freeze(['cow', 'sheep', 'pig', 'chicken', 'rabbit']);
const ITEM_ID_RE = /^[a-z0-9_]+$/;
const MAX_BREED_COUNT = 16;
const MAX_SHEAR_COUNT = 64;
const DEFAULT_BREED_WAIT_MS = 12000;
const BREED_POLL_MS = 250;
const APPROACH_RANGE = 2;
const APPROACH_TIMEOUT_MS = 15000;
const COLLECT_RADIUS = 3;
const COLLECT_TIMEOUT_MS = 2500;
const SHEAR_TOOL = 'shears';

function validateBreed(params) {
  if (params.count !== undefined
    && (!Number.isInteger(params.count) || params.count < 1 || params.count > MAX_BREED_COUNT)) {
    throw new TaskError('invalid_params', `count 必须在 1–${MAX_BREED_COUNT} 之间`, {
      param: 'count', value: params.count,
    });
  }
  if (params.item !== undefined) {
    const item = bareName(params.item);
    if (!ITEM_ID_RE.test(item)) {
      throw new TaskError('invalid_params', 'item 必须是物品 ID（如 wheat）', {
        param: 'item', value: params.item,
      });
    }
  }
}

function validateShear(params) {
  if (params.count !== undefined
    && (!Number.isInteger(params.count) || params.count < 1 || params.count > MAX_SHEAR_COUNT)) {
    throw new TaskError('invalid_params', `count 必须在 1–${MAX_SHEAR_COUNT} 之间`, {
      param: 'count', value: params.count,
    });
  }
}

// 幼崽出现窗口：参考 craftagent 的 12 秒；测试/运维可用环境变量收紧，默认不短于 12 秒。
function babyWaitMs() {
  const raw = Number(process.env.MCAGENT_BREED_WAIT_MS);
  if (Number.isFinite(raw) && raw > 0) return Math.min(raw, 60000);
  return DEFAULT_BREED_WAIT_MS;
}

function woolTotal(inv) {
  const items = inv && Array.isArray(inv.items) ? inv.items : [];
  let total = 0;
  for (const it of items) {
    if (!it) continue;
    const name = bareName(it.name);
    if (name === 'wool' || name.endsWith('_wool')) total += Number(it.count) || 0;
  }
  return total;
}

function registerBreedAnimals(registry) {
  return registry.define({
    name: 'breed.animals',
    version: 1,
    title: '喂养动物繁殖（授权区域投喂并等待幼崽出现核对）',
    params: {
      region: 'region_id',
      animal: `enum:${BREED_ANIMALS.join('|')}`,
      count: 'int>=1?',
      item: 'item_id?',
    },
    validate: validateBreed,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 300000,
    requires: ['move', 'entities', 'feed_animal'],
    async run(ctx, params) {
      const animal = String(params.animal);
      const targetCount = params.count === undefined ? 1 : params.count;
      const food = params.item === undefined ? BREED_FOODS[animal] : bareName(params.item);
      const scope = normalizeScope(ctx.scope);
      const region = (scope.regions || []).find((r) => r.id === params.region);
      if (!region) {
        return {
          status: 'blocked',
          reason: 'region_not_authorized',
          data: { region: params.region, animal, item: food, target: targetCount },
        };
      }
      const baseData = { region: region.id, animal, item: food, target: targetCount };
      const obs = await ctx.observe();
      if (obs && obs.status && obs.status.dead === true) {
        return { status: 'failed', reason: 'dead', data: baseData };
      }
      const foodHave = inventoryCount(obs.inventory, food);
      const foodNeed = targetCount * 2;
      if (foodHave < foodNeed) {
        const missing = [{ item: food, need: foodNeed, have: foodHave }];
        return {
          status: 'blocked',
          reason: 'missing_materials',
          data: {
            ...baseData,
            missing,
            material_request: createMaterialRequest({
              task: 'breed.animals', region: region.id, missing,
            }),
          },
        };
      }

      const state = ctx.shared;
      if (!Array.isArray(state.pairs)) state.pairs = [];
      if (!Array.isArray(state.fed_ids)) state.fed_ids = [];
      if (!state.skipped || typeof state.skipped !== 'object') state.skipped = {};
      if (state.pending_fed === undefined) state.pending_fed = null;
      if (state.baseline_babies === undefined) state.baseline_babies = null;
      if (state.unconfirmed === undefined) state.unconfirmed = 0;
      if (state.lastError === undefined) state.lastError = null;

      const fetchEntities = async () => {
        try {
          const res = await ctx.act('entities', { region: region.id, species: animal });
          const st = res && res.state ? res.state : {};
          return { ok: true, entities: Array.isArray(st.entities) ? st.entities : [] };
        } catch (err) {
          if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
          if (err && ['out_of_scope', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
            return { ok: false, reason: err.code, entities: [] };
          }
          throw err;
        }
      };

      const evidence = (extra = {}) => ({
        ...baseData,
        fed_pairs: state.pairs.length,
        pairs: state.pairs,
        babies_before: state.baseline_babies,
        ...extra,
      });

      return ctx.loop({
        maxIterations: Math.max(20, targetCount * 10),
        noProgressLimit: 4,
        maxConsecutiveFailures: 2,
      }, async ({ guard }) => {
        const initial = await fetchEntities();
        if (!initial.ok) {
          return { status: 'blocked', reason: initial.reason, data: evidence({ verified: false }) };
        }
        const entities = initial.entities;
        const adults = entities.filter((e) => e && e.species === animal && e.baby !== true);
        const babies = entities.filter((e) => e && e.species === animal && e.baby === true);
        if (state.baseline_babies === null) state.baseline_babies = babies.length;

        const babyDelta = babies.length - state.baseline_babies;
        if (babyDelta >= targetCount) {
          const data = evidence({ babies_after: babies.length, baby_delta: babyDelta, verified: true });
          ctx.progress({ step: 'bred', ...data });
          return { status: 'succeeded', data };
        }

        if (state.pairs.length >= targetCount) {
          guard.checkpoint(`fed_pairs:${state.pairs.length}:${state.baseline_babies}`);
          ctx.progress({
            step: 'waiting_babies',
            ...evidence({ babies_after: babies.length, baby_delta: babyDelta, verified: false }),
          });
          const waitMs = babyWaitMs();
          const deadline = Date.now() + waitMs;
          let latestCount = babies.length;
          for (;;) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            await sleepAbortable(ctx, Math.min(BREED_POLL_MS, remaining));
            const check = await fetchEntities();
            if (!check.ok) {
              return {
                status: 'blocked',
                reason: check.reason,
                data: evidence({ babies_after: latestCount, verified: false }),
              };
            }
            latestCount = check.entities.filter((e) => e && e.species === animal && e.baby === true).length;
            const delta = latestCount - state.baseline_babies;
            ctx.progress({
              step: 'waiting_babies',
              ...evidence({ babies_after: latestCount, baby_delta: delta, verified: false }),
            });
            if (delta >= targetCount) {
              const data = evidence({ babies_after: latestCount, baby_delta: delta, verified: true });
              ctx.progress({ step: 'bred', ...data });
              return { status: 'succeeded', data };
            }
          }
          const data = evidence({
            babies_after: latestCount,
            baby_delta: latestCount - state.baseline_babies,
            verified: false,
            waited_ms: waitMs,
          });
          return { status: 'failed', reason: 'verification_failed', data };
        }

        const obsNow = await ctx.observe();
        if (obsNow && obsNow.status && obsNow.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: evidence() };
        }
        const selfPos = observedPosition(obsNow);
        const pendingId = state.pending_fed ? String(state.pending_fed.entity_id) : null;
        const eligible = adults.filter((e) => (
          !state.fed_ids.includes(String(e.id))
          && !state.skipped[String(e.id)]
          && (pendingId === null || String(e.id) !== pendingId)
        ));
        eligible.sort((a, b) => (selfPos ? distance(a, selfPos) - distance(b, selfPos) : 0));
        if (eligible.length === 0 || (state.pending_fed === null && eligible.length < 2)) {
          const data = evidence({
            adults: adults.length,
            need_adults: targetCount * 2,
            verified: false,
            ...(state.lastError ? { last_error: state.lastError } : {}),
          });
          if (state.unconfirmed > 0) return { status: 'failed', reason: 'verification_failed', data };
          return { status: 'blocked', reason: 'target_not_found', data };
        }

        const candidate = eligible[0];
        const targetPos = { x: candidate.x, y: candidate.y, z: candidate.z };
        const moved = await approachTarget(ctx, targetPos, {
          range: APPROACH_RANGE,
          timeoutMs: APPROACH_TIMEOUT_MS,
          extra: evidence({ verified: false }),
        });
        if (moved) {
          if (moved.status === 'failed' && moved.reason === 'died') {
            return { status: 'failed', reason: 'died', data: evidence() };
          }
          state.skipped[String(candidate.id)] = true;
          state.lastError = { status: moved.status || 'blocked', reason: moved.reason || null };
          guard.checkpoint(`skip_move:${candidate.id}:${moved.reason || moved.status}`);
          ctx.progress({
            step: 'skip',
            entity_id: candidate.id,
            reason: moved.reason || moved.status,
            fed_pairs: state.pairs.length,
          });
          return undefined;
        }

        let fedRes;
        try {
          fedRes = await ctx.act('feed_animal', { entity_id: candidate.id, item: food });
        } catch (err) {
          if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
          if (err && isAbortCode(err.code)) {
            state.skipped[String(candidate.id)] = true;
            state.lastError = { status: 'blocked', reason: err.code };
            guard.checkpoint(`skip_feed:${candidate.id}:${err.code}`);
            return undefined;
          }
          if (err && err.code === 'missing_materials') {
            const detail = err.detail && typeof err.detail === 'object' ? err.detail : {};
            const missing = [{
              item: food,
              need: Number(detail.need) || 1,
              have: Number(detail.have) || 0,
            }];
            return {
              status: 'blocked',
              reason: 'missing_materials',
              data: {
                ...evidence({ verified: false }),
                missing,
                material_request: createMaterialRequest({
                  task: 'breed.animals', region: region.id, missing,
                }),
              },
            };
          }
          if (err && ['out_of_scope', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
            return { status: 'blocked', reason: err.code, data: evidence({ verified: false }) };
          }
          if (err && ['target_not_found', 'out_of_range', 'unsupported_target'].includes(err.code)) {
            state.skipped[String(candidate.id)] = true;
            state.lastError = { status: 'blocked', reason: err.code };
            guard.checkpoint(`skip_feed:${candidate.id}:${err.code}`);
            ctx.progress({ step: 'skip', entity_id: candidate.id, reason: err.code });
            return undefined;
          }
          throw err;
        }

        const fedState = fedRes && fedRes.state ? fedRes.state : {};
        if (fedState.confirmed !== true) {
          state.skipped[String(candidate.id)] = true;
          state.unconfirmed += 1;
          state.lastError = { status: 'failed', reason: 'verification_failed' };
          guard.checkpoint(`unconfirmed_feed:${candidate.id}:${state.unconfirmed}`);
          ctx.progress({
            step: 'feed_unconfirmed',
            entity_id: candidate.id,
            animal,
            item: food,
          });
          return undefined;
        }

        const parent = { entity_id: candidate.id, x: candidate.x, y: candidate.y, z: candidate.z };
        if (state.pending_fed === null) {
          state.pending_fed = parent;
          guard.checkpoint(`fed_one:${parent.entity_id}`);
          ctx.progress({
            step: 'fed',
            animal,
            item: food,
            entity_id: parent.entity_id,
            paired: false,
          });
          return undefined;
        }
        const pair = {
          animal,
          food,
          parents: [state.pending_fed, parent],
          love_observed: fedState.love_after === true || fedState.consumed > 0,
        };
        state.fed_ids.push(String(pair.parents[0].entity_id), String(pair.parents[1].entity_id));
        state.pairs.push(pair);
        state.pending_fed = null;
        state.unconfirmed = 0;
        guard.checkpoint(`pair:${state.pairs.length}:${pair.parents.map((p) => p.entity_id).join(',')}`);
        ctx.progress({
          step: 'fed',
          animal,
          item: food,
          entity_id: parent.entity_id,
          paired: true,
          fed_pairs: state.pairs.length,
        });
        return undefined;
      });
    },
  });
}

function registerShearSheep(registry) {
  return registry.define({
    name: 'shear.sheep',
    version: 1,
    title: '给羊剪毛（授权区域剪毛并回读羊状态/背包羊毛增量核对）',
    params: {
      region: 'region_id',
      count: 'int>=1?',
    },
    validate: validateShear,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 180000,
    requires: ['move', 'entities', 'shear', 'collect'],
    async run(ctx, params) {
      const targetCount = params.count === undefined ? 1 : params.count;
      const scope = normalizeScope(ctx.scope);
      const region = (scope.regions || []).find((r) => r.id === params.region);
      if (!region) {
        return {
          status: 'blocked',
          reason: 'region_not_authorized',
          data: { region: params.region, target: targetCount },
        };
      }
      const baseData = { region: region.id, target: targetCount };
      const obs = await ctx.observe();
      if (obs && obs.status && obs.status.dead === true) {
        return { status: 'failed', reason: 'dead', data: baseData };
      }
      const shearsHave = inventoryCount(obs.inventory, SHEAR_TOOL);
      if (shearsHave < 1) {
        return {
          status: 'blocked',
          reason: 'no_tool',
          data: {
            ...baseData,
            missing: [{ item: SHEAR_TOOL, need: 1, have: 0 }],
            sheared: 0,
            verified: false,
          },
        };
      }

      const state = ctx.shared;
      if (!Array.isArray(state.sheep)) state.sheep = [];
      if (!state.skipped || typeof state.skipped !== 'object') state.skipped = {};
      if (state.wool_baseline === undefined) state.wool_baseline = woolTotal(obs.inventory);
      if (state.unconfirmed === undefined) state.unconfirmed = 0;
      if (state.lastError === undefined) state.lastError = null;

      const fetchSheep = async () => {
        try {
          const res = await ctx.act('entities', { region: region.id, species: 'sheep' });
          const st = res && res.state ? res.state : {};
          return { ok: true, entities: Array.isArray(st.entities) ? st.entities : [] };
        } catch (err) {
          if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
          if (err && ['out_of_scope', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
            return { ok: false, reason: err.code, entities: [] };
          }
          throw err;
        }
      };

      const evidence = (extra = {}) => ({
        ...baseData,
        sheared: state.sheep.length,
        sheep: state.sheep,
        ...extra,
      });

      return ctx.loop({
        maxIterations: Math.max(20, targetCount * 6),
        noProgressLimit: 4,
        maxConsecutiveFailures: 2,
      }, async ({ guard }) => {
        const obsNow = await ctx.observe();
        if (obsNow && obsNow.status && obsNow.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: evidence() };
        }
        if (state.sheep.length >= targetCount) {
          const woolAfter = woolTotal(obsNow.inventory);
          const data = evidence({
            wool_before: state.wool_baseline,
            wool_after: woolAfter,
            wool_increased: woolAfter - state.wool_baseline,
            verified: true,
          });
          ctx.progress({ step: 'sheared', ...data });
          return { status: 'succeeded', data };
        }

        const found = await fetchSheep();
        if (!found.ok) {
          return { status: 'blocked', reason: found.reason, data: evidence({ verified: false }) };
        }
        const entities = found.entities;
        const selfPos = observedPosition(obsNow);
        const candidates = entities.filter((e) => (
          e && e.species === 'sheep'
          && e.baby !== true
          && e.sheared !== true
          && !state.skipped[String(e.id)]
          && !state.sheep.some((s) => String(s.entity_id) === String(e.id))
        ));
        candidates.sort((a, b) => (selfPos ? distance(a, selfPos) - distance(b, selfPos) : 0));
        if (candidates.length === 0) {
          const data = evidence({
            found: entities.length,
            verified: false,
            ...(state.lastError ? { last_error: state.lastError } : {}),
          });
          if (state.unconfirmed > 0) return { status: 'failed', reason: 'verification_failed', data };
          return { status: 'blocked', reason: 'target_not_found', data };
        }

        const candidate = candidates[0];
        const targetPos = { x: candidate.x, y: candidate.y, z: candidate.z };
        const moved = await approachTarget(ctx, targetPos, {
          range: APPROACH_RANGE,
          timeoutMs: APPROACH_TIMEOUT_MS,
          extra: evidence({ verified: false }),
        });
        if (moved) {
          if (moved.status === 'failed' && moved.reason === 'died') {
            return { status: 'failed', reason: 'died', data: evidence() };
          }
          state.skipped[String(candidate.id)] = true;
          state.lastError = { status: moved.status || 'blocked', reason: moved.reason || null };
          guard.checkpoint(`skip_move:${candidate.id}:${moved.reason || moved.status}`);
          ctx.progress({
            step: 'skip',
            entity_id: candidate.id,
            reason: moved.reason || moved.status,
            sheared: state.sheep.length,
          });
          return undefined;
        }

        let res;
        try {
          res = await ctx.act('shear', { entity_id: candidate.id });
        } catch (err) {
          if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
          if (err && isAbortCode(err.code)) {
            state.skipped[String(candidate.id)] = true;
            state.lastError = { status: 'blocked', reason: err.code };
            guard.checkpoint(`skip_shear:${candidate.id}:${err.code}`);
            return undefined;
          }
          if (err && ['no_tool', 'wrong_item', 'out_of_scope', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
            return { status: 'blocked', reason: err.code, data: evidence({ verified: false }) };
          }
          if (err && ['target_not_found', 'out_of_range', 'unsupported_target'].includes(err.code)) {
            state.skipped[String(candidate.id)] = true;
            state.lastError = { status: 'blocked', reason: err.code };
            guard.checkpoint(`skip_shear:${candidate.id}:${err.code}`);
            ctx.progress({ step: 'skip', entity_id: candidate.id, reason: err.code });
            return undefined;
          }
          throw err;
        }

        const st = res && res.state ? res.state : {};
        if (st.confirmed !== true) {
          state.skipped[String(candidate.id)] = true;
          state.unconfirmed += 1;
          state.lastError = { status: 'failed', reason: 'verification_failed' };
          guard.checkpoint(`unconfirmed_shear:${candidate.id}:${state.unconfirmed}`);
          ctx.progress({
            step: 'shear_unconfirmed',
            entity_id: candidate.id,
            sheep: candidate,
          });
          return undefined;
        }

        const verifiedBy = [];
        let woolDelta = Number(st.wool_delta) || 0;
        if (woolDelta > 0) verifiedBy.push('inventory');
        if (st.sheared_after === true) verifiedBy.push('sheep_state');
        const woolBefore = Number(st.wool_before) || 0;
        let woolAfter = Number(st.wool_after) || 0;
        let collected = false;
        if (woolDelta <= 0) {
          // 剪毛掉落的羊毛可能以掉落物实体落地：即使羊状态回读不到，也尝试拾取并核对入包。
          try {
            const collectRes = await ctx.act('collect', {
              x: targetPos.x,
              y: targetPos.y,
              z: targetPos.z,
              radius: COLLECT_RADIUS,
              count: 4,
              timeout_ms: COLLECT_TIMEOUT_MS,
            });
            collected = Boolean(collectRes && collectRes.state && collectRes.state.confirmed);
          } catch (err) {
            if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
            collected = false;
          }
          const afterObs = await ctx.observe();
          const nowWool = woolTotal(afterObs.inventory);
          woolAfter = nowWool;
          woolDelta = Math.max(0, nowWool - woolBefore);
          if (woolDelta > 0) verifiedBy.push('inventory');
        }
        if (verifiedBy.length === 0) {
          state.skipped[String(candidate.id)] = true;
          state.unconfirmed += 1;
          state.lastError = { status: 'failed', reason: 'verification_failed' };
          guard.checkpoint(`unconfirmed_shear:${candidate.id}:${state.unconfirmed}`);
          ctx.progress({
            step: 'shear_unconfirmed',
            entity_id: candidate.id,
            sheep: candidate,
          });
          return undefined;
        }
        const entry = {
          entity_id: candidate.id,
          x: candidate.x,
          y: candidate.y,
          z: candidate.z,
          sheared_before: st.sheared_before === true,
          sheared_after: st.sheared_after === true,
          wool_before: woolBefore,
          wool_after: woolAfter,
          wool_delta: woolDelta,
          verified_by: verifiedBy,
          ...(collected ? { collected: true } : {}),
          confirmed: true,
        };
        state.sheep.push(entry);
        state.unconfirmed = 0;
        guard.checkpoint(`sheared:${candidate.id}:${state.sheep.length}`);
        ctx.progress({
          step: 'sheared',
          sheared: state.sheep.length,
          target: targetCount,
          entity_id: candidate.id,
          wool_delta: woolDelta,
        });
        return undefined;
      });
    },
  });
}

module.exports = {
  registerBreedAnimals,
  registerShearSheep,
  validateBreed,
  validateShear,
  BREED_FOODS,
  BREED_ANIMALS,
  MAX_BREED_COUNT,
  MAX_SHEAR_COUNT,
};
