'use strict';

// 高层任务 build.design：按 Blockhead 蓝图设计在登记区域建造，逐块放置并核对。
// 设计来源（地标模板/村庄小屋/勘测计划）、朝向编译、勘测前置核对与分段执行分别移植自
// Blockhead src/building/{templates,village,saved-plan}.ts、src/building/compiler.ts 与 src/skills/base.ts。
// 逐块坐标只在任务内部编译和使用，参数只接受区域、蓝图名、朝向与锚点等语义项。
//
// 与 Blockhead 的差异：Blockhead 由 BuildProjectManager 把蓝图切成 50 块一段跨调度轮次执行；
// 这里由 runDesignSlice 在单个任务内逐操作推进，游标与计数放在 ctx.shared，被抢占后从原处续建。
// 原点的确定：模板/村庄按区域与 anchor 求占地最小角，y 取占地中心柱子的地表上一格
// （优先取最上方非树叶的自然方块，避免已建成的部分把基准抬高）；勘测计划固定用计划里的勘测 home。

const { TaskError } = require('../errors');
const { normalizeScope } = require('../../capabilities');
const { validateBuildingDesign, DEFAULT_BUILDING_LIMITS } = require('../../building/validation');
const { compileBuildingDesign, compileOrientedDesign } = require('../../building/compiler');
const { LANDMARK_TEMPLATES, landmarkTemplate } = require('../../building/templates');
const { villageDesign } = require('../../building/village');
const { DEFAULT_SAVED_PLANS_DIR, readSavedPlan, loadSavedBuildPlan } = require('../../building/saved-plan');
const { VILLAGE_KINDS, PLAN_NAME_RE } = require('../../building/catalog');
const { classifyObservedBlock } = require('../../terrain/classification');
const { isNaturalBlock } = require('../../minecraft/natural-blocks');
const { bareName, buildBlockView, inspectBox } = require('./common');
const { runDesignSlice } = require('../../building/slice');

const KINDS = ['template', 'village', 'plan'];
const SCALES = ['small', 'medium', 'large'];
const ORIENTATIONS = ['north', 'east', 'south', 'west'];
// 大型地标（如 large 摩天楼）逐块建造可能超过一小时；耗时过长按 blocked timeout 收口，重新提交会跳过已建部分。
const BUILD_DESIGN_TIMEOUT_MS = 6 * 60 * 60 * 1000;

function messageOf(err) {
  return err && err.message ? String(err.message) : String(err);
}

function validateBuildDesign(params) {
  if (!KINDS.includes(params.kind)) {
    throw new TaskError('invalid_params', `kind 必须是 ${KINDS.join('/')}`, { param: 'kind', value: params.kind });
  }
  if (params.kind === 'template') {
    if (!LANDMARK_TEMPLATES.includes(params.template)) {
      throw new TaskError('invalid_params', 'kind=template 时必须提供 template', { param: 'template' });
    }
  } else if (params.kind === 'village') {
    if (!VILLAGE_KINDS.includes(params.village)) {
      throw new TaskError('invalid_params', 'kind=village 时必须提供 village', { param: 'village' });
    }
  } else if (typeof params.plan !== 'string' || !PLAN_NAME_RE.test(params.plan)) {
    throw new TaskError('invalid_params', 'kind=plan 时必须提供 plan（小写字母、数字和连字符）', { param: 'plan' });
  }
}

function boundsOf(region) {
  return {
    minX: Math.floor(Math.min(region.min.x, region.max.x)),
    maxX: Math.floor(Math.max(region.min.x, region.max.x)),
    minY: Math.floor(Math.min(region.min.y, region.max.y)),
    maxY: Math.floor(Math.max(region.min.y, region.max.y)),
    minZ: Math.floor(Math.min(region.min.z, region.max.z)),
    maxZ: Math.floor(Math.max(region.min.z, region.max.z)),
  };
}

function pointInBounds(pos, bounds) {
  return pos.x >= bounds.minX && pos.x <= bounds.maxX
    && pos.y >= bounds.minY && pos.y <= bounds.maxY
    && pos.z >= bounds.minZ && pos.z <= bounds.maxZ;
}

function boundsViolation(blueprint, bounds) {
  for (const operation of blueprint.operations) {
    const abs = operation.absolute;
    if (!pointInBounds(abs, bounds)) return operation;
  }
  return null;
}

function compileFailure(region, err) {
  const message = messageOf(err);
  let reason = 'blueprint_invalid';
  if (/exceeds configured building limits/.test(message)) reason = 'blueprint_too_large';
  else if (/conflicting components/.test(message)) reason = 'blueprint_conflict';
  return { status: 'blocked', reason, data: { region: region.id, detail: message } };
}

// 占地最小角：center/corner 相对区域，其他值必须是已授权地点（scope.places）。
function footprintOrigin(region, bounds, anchor, footprint, scope) {
  const regionWidth = bounds.maxX - bounds.minX + 1;
  const regionLength = bounds.maxZ - bounds.minZ + 1;
  if (footprint.width > regionWidth || footprint.depth > regionLength) {
    return {
      blocked: {
        status: 'blocked',
        reason: 'region_too_small',
        data: {
          region: region.id, width: footprint.width, depth: footprint.depth, region_width: regionWidth, region_length: regionLength,
        },
      },
    };
  }
  if (anchor === 'center') {
    return {
      origin: {
        x: bounds.minX + Math.floor((regionWidth - footprint.width) / 2),
        z: bounds.minZ + Math.floor((regionLength - footprint.depth) / 2),
      },
    };
  }
  if (anchor === 'corner') return { origin: { x: bounds.minX, z: bounds.minZ } };
  const place = (scope.places || []).find((p) => p.id === anchor);
  if (!place) {
    return { blocked: { status: 'blocked', reason: 'place_not_authorized', data: { place: anchor } } };
  }
  const x = Math.floor(place.x);
  const z = Math.floor(place.z);
  if (x < bounds.minX || x + footprint.width - 1 > bounds.maxX || z < bounds.minZ || z + footprint.depth - 1 > bounds.maxZ) {
    return {
      blocked: {
        status: 'blocked',
        reason: 'out_of_scope',
        data: { place: anchor, region: region.id, origin: { x, z }, width: footprint.width, depth: footprint.depth },
      },
    };
  }
  return { origin: { x, z } };
}

// 中心柱子的地表：最上方非树叶的自然实心方块；没有自然方块时退回最上方实心/下落方块。
function groundSurface(view, cx, cz, bounds) {
  let topSolid = null;
  for (let y = bounds.maxY; y >= bounds.minY; y -= 1) {
    const block = view.blockAt({ x: cx, y, z: cz });
    const cls = classifyObservedBlock(block === null ? null : block);
    if (cls !== 'solid' && cls !== 'falling') continue;
    if (topSolid === null) topSolid = y;
    const name = bareName(block.name);
    if (isNaturalBlock(name) && !/_leaves$/.test(name)) return y;
  }
  return topSolid;
}

async function buildModulePlan(ctx, params, region, bounds, scope) {
  const kind = params.kind;
  let design;
  try {
    design = kind === 'template' ? landmarkTemplate(params.template, params.scale || 'medium') : villageDesign(params.village);
  } catch (err) {
    return { status: 'blocked', reason: 'blueprint_invalid', data: { region: region.id, detail: messageOf(err) } };
  }
  // 地标模板按 Blockhead 工具入口一样过白名单校验；村庄小屋是 Blockhead 内部自建设计（用原木与栅栏），不过白名单。
  if (kind === 'template') {
    try {
      validateBuildingDesign(design, DEFAULT_BUILDING_LIMITS);
    } catch (err) {
      return { status: 'blocked', reason: 'blueprint_invalid', data: { region: region.id, detail: messageOf(err) } };
    }
  }
  const orientation = params.orientation || 'north';
  let probe;
  try {
    probe = compileOrientedDesign(design, { x: 0, y: 0, z: 0, dimension: 'overworld' }, orientation, DEFAULT_BUILDING_LIMITS);
  } catch (err) {
    return compileFailure(region, err);
  }
  const placed = footprintOrigin(region, bounds, params.anchor || 'center', probe.footprint, scope);
  if (placed.blocked) return placed.blocked;
  const cx = placed.origin.x + Math.floor((probe.footprint.width - 1) / 2);
  const cz = placed.origin.z + Math.floor((probe.footprint.depth - 1) / 2);
  const probed = await inspectBox(ctx, { min: { x: cx, y: bounds.minY, z: cz }, max: { x: cx, y: bounds.maxY, z: cz } }, { attempts: 5, intervalMs: 250 });
  if (!probed.ok) return probed.result;
  const surfaceY = groundSurface(buildBlockView(probed.inspected), cx, cz, bounds);
  if (surfaceY === null) {
    return {
      status: 'blocked',
      reason: 'unsafe_geometry',
      data: { region: region.id, detail: `column (${cx}, ${cz}) has no observed ground` },
    };
  }
  const origin = { x: placed.origin.x, y: surfaceY + 1, z: placed.origin.z, dimension: 'overworld' };
  if (origin.y + probe.footprint.height - 1 > bounds.maxY) {
    return {
      status: 'blocked',
      reason: 'region_too_small',
      data: { region: region.id, origin_y: origin.y, height: probe.footprint.height, region_max_y: bounds.maxY },
    };
  }
  let blueprint;
  try {
    blueprint = compileOrientedDesign(design, origin, orientation, DEFAULT_BUILDING_LIMITS);
  } catch (err) {
    return compileFailure(region, err);
  }
  const outside = boundsViolation(blueprint, bounds);
  if (outside) {
    return {
      status: 'blocked',
      reason: 'out_of_scope',
      data: { region: region.id, at: outside.absolute, op: outside.id },
    };
  }
  return {
    plan: {
      kind,
      designName: design.name,
      template: kind === 'template' ? params.template : null,
      village: kind === 'village' ? params.village : null,
      savedPlan: null,
      orientation,
      origin,
      footprint: blueprint.footprint,
      blueprint,
    },
  };
}

// 勘测计划固定在勘测时的 home 建造：先读 home 与前置格，核对区域包含关系并检查前置格当前方块。
// 计划的方向在勘测时已确定，orientation/anchor 参数对 kind=plan 不生效。
async function buildSavedPlan(ctx, params, region, bounds, plansDir) {
  let saved;
  try {
    saved = await readSavedPlan(params.plan, plansDir);
  } catch (err) {
    const missing = err && err.code === 'ENOENT';
    return {
      status: 'blocked',
      reason: missing ? 'plan_not_found' : 'plan_invalid',
      data: { region: region.id, plan: params.plan, detail: messageOf(err) },
    };
  }
  const home = saved.home;
  if (!pointInBounds(home, bounds)) {
    return {
      status: 'blocked',
      reason: 'out_of_scope',
      data: { region: region.id, plan: params.plan, at: { x: home.x, y: home.y, z: home.z, dimension: home.dimension } },
    };
  }
  let box = null;
  for (const cell of saved.preconditions) {
    const at = { x: home.x + cell.x, y: home.y + cell.y, z: home.z + cell.z };
    if (!pointInBounds(at, bounds)) {
      return { status: 'blocked', reason: 'out_of_scope', data: { region: region.id, plan: params.plan, at } };
    }
    box = box === null
      ? { min: { ...at }, max: { ...at } }
      : {
        min: { x: Math.min(box.min.x, at.x), y: Math.min(box.min.y, at.y), z: Math.min(box.min.z, at.z) },
        max: { x: Math.max(box.max.x, at.x), y: Math.max(box.max.y, at.y), z: Math.max(box.max.z, at.z) },
      };
  }
  const inspected = await inspectBox(ctx, box, { attempts: 5, intervalMs: 250 });
  if (!inspected.ok) return inspected.result;
  const view = buildBlockView(inspected.inspected);
  let loaded;
  try {
    loaded = await loadSavedBuildPlan(params.plan, home, (pos) => view.blockAt(pos), plansDir);
  } catch (err) {
    const message = messageOf(err);
    return {
      status: 'blocked',
      reason: /^survey changed/.test(message) ? 'plan_mismatch' : 'plan_invalid',
      data: { region: region.id, plan: params.plan, detail: message },
    };
  }
  let blueprint;
  try {
    blueprint = compileBuildingDesign(loaded.design, home, DEFAULT_BUILDING_LIMITS);
  } catch (err) {
    return compileFailure(region, err);
  }
  const outside = boundsViolation(blueprint, bounds);
  if (outside) {
    return {
      status: 'blocked',
      reason: 'out_of_scope',
      data: { region: region.id, plan: params.plan, at: outside.absolute, op: outside.id },
    };
  }
  return {
    plan: {
      kind: 'plan',
      designName: loaded.design.name,
      template: null,
      village: null,
      savedPlan: params.plan,
      orientation: loaded.design.orientation || 'north',
      origin: home,
      footprint: blueprint.footprint,
      blueprint,
    },
  };
}

function registerBuildDesign(registry, options = {}) {
  const plansDir = options.buildPlansDir || DEFAULT_SAVED_PLANS_DIR;
  return registry.define({
    name: 'build.design',
    version: 1,
    title: '按蓝图建造（地标模板/村庄小屋/勘测计划）',
    params: {
      region: 'region_id',
      kind: `enum:${KINDS.join('|')}`,
      template: `enum:${LANDMARK_TEMPLATES.join('|')}?`,
      scale: `enum:${SCALES.join('|')}?`,
      village: `enum:${VILLAGE_KINDS.join('|')}?`,
      plan: 'id?',
      orientation: `enum:${ORIENTATIONS.join('|')}?`,
      anchor: 'id?',
    },
    validate: validateBuildDesign,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: BUILD_DESIGN_TIMEOUT_MS,
    requires: ['move', 'inspect', 'place', 'dig', 'equip', 'select_tool', 'inventory'],
    async run(ctx, params) {
      const scope = normalizeScope(ctx.scope);
      const region = (scope.regions || []).find((r) => r.id === params.region);
      if (!region) {
        return { status: 'blocked', reason: 'region_not_authorized', data: { region: params.region } };
      }
      const bounds = boundsOf(region);
      const state = ctx.shared;
      const planKey = [
        params.region, params.kind, params.template || '', params.scale || '',
        params.village || '', params.plan || '', params.orientation || '', params.anchor || '',
      ].join('|');
      if (!state.plan || state.plan.key !== planKey) {
        const built = params.kind === 'plan'
          ? await buildSavedPlan(ctx, params, region, bounds, plansDir)
          : await buildModulePlan(ctx, params, region, bounds, scope);
        if (!built.plan) return built;
        state.plan = { key: planKey, ...built.plan };
        state.cursor = 0;
        state.verified = 0;
        state.placed = 0;
      }
      const plan = state.plan;
      return runDesignSlice(ctx, {
        blueprint: plan.blueprint,
        bounds,
        regionId: region.id,
        taskName: 'build.design',
        clearTrees: false,
        meta: {
          kind: plan.kind,
          design: plan.designName,
          ...(plan.template ? { template: plan.template } : {}),
          ...(plan.village ? { village: plan.village } : {}),
          ...(plan.savedPlan ? { plan: plan.savedPlan } : {}),
          orientation: plan.orientation,
          footprint: plan.footprint,
        },
      });
    },
  });
}

module.exports = { registerBuildDesign, validateBuildDesign, BUILD_DESIGN_TIMEOUT_MS };
