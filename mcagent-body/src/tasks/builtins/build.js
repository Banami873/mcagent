'use strict';

// 高层任务 build.structure：在登记区域里按形状与尺寸建造木板结构。
// 设计生成移植自 Blockhead 的 simpleStructureDesign（见 src/building/simple.js），
// 校验/编译复用 src/building/schema.js、validation.js、compiler.js；
// 编译出的逐块坐标只在校验后内部使用，执行时每块都经 ctx.act('place') 写后核对。

const { TaskError } = require('../errors');
const { normalizeScope } = require('../../capabilities');
const { classifyObservedBlock } = require('../../terrain/classification');
const { validateBuildingDesign, DEFAULT_BUILDING_LIMITS } = require('../../building/validation');
const { compileBuildingDesign } = require('../../building/compiler');
const { WOOD_TYPES, preferredPlank, simpleStructureDesign } = require('../../building/simple');
const { createMaterialRequest } = require('../provision');
const {
  observedPosition,
  buildBlockView,
  inventoryCount,
  inspectBox,
  approachTarget,
  isAbortCode,
  isReplaceableBlock,
  isSolidBlock,
  bareName,
} = require('./common');

const BUILD_SHAPES = ['room', 'wall', 'tower', 'pyramid'];
const PLANK_MATERIALS = ['planks', ...WOOD_TYPES.map((wood) => `${wood}_planks`)];
const MAX_WIDTH = 15;
const MAX_HEIGHT = 12;
const MAX_LENGTH = 15;
const MAX_BLUEPRINT_BLOCKS = 1024;
const SUPPORT_DIRS = [
  { against: 'down', dx: 0, dy: -1, dz: 0 },
  { against: 'north', dx: 0, dy: 0, dz: -1 },
  { against: 'west', dx: -1, dy: 0, dz: 0 },
  { against: 'south', dx: 0, dy: 0, dz: 1 },
  { against: 'east', dx: 1, dy: 0, dz: 0 },
  { against: 'up', dx: 0, dy: 1, dz: 0 },
];

function validateBuild(params) {
  if (!BUILD_SHAPES.includes(params.shape)) {
    throw new TaskError('invalid_params', `shape 必须是 ${BUILD_SHAPES.join('/')}`, { param: 'shape', value: params.shape });
  }
  if (params.width < 1 || params.width > MAX_WIDTH) {
    throw new TaskError('invalid_params', `width 必须在 1–${MAX_WIDTH} 之间`, { param: 'width', value: params.width });
  }
  if (params.height < 1 || params.height > MAX_HEIGHT) {
    throw new TaskError('invalid_params', `height 必须在 1–${MAX_HEIGHT} 之间`, { param: 'height', value: params.height });
  }
  if (params.length < 1 || params.length > MAX_LENGTH) {
    throw new TaskError('invalid_params', `length 必须在 1–${MAX_LENGTH} 之间`, { param: 'length', value: params.length });
  }
  if (params.shape === 'wall' && params.length !== 1) {
    throw new TaskError('invalid_params', 'wall 的 length 必须为 1（宽度用 width 控制）', { param: 'length' });
  }
  if (params.shape === 'pyramid') {
    if (params.width % 2 === 0 || params.length % 2 === 0) {
      throw new TaskError('invalid_params', 'pyramid 的 width 与 length 必须为奇数', { param: 'width' });
    }
    const maxHeight = Math.ceil(Math.min(params.width, params.length) / 2);
    if (params.height > maxHeight) {
      throw new TaskError('invalid_params', `pyramid 的 height ${params.height} 超过该底面的上限 ${maxHeight}`, { param: 'height' });
    }
  }
}

function distanceToBlockFeet(selfPos, pos) {
  if (!selfPos) return Infinity;
  return Math.hypot(
    selfPos.x - (pos.x + 0.5),
    selfPos.y - (pos.y + 0.5),
    selfPos.z - (pos.z + 0.5),
  );
}

function supportAgainst(view, pos) {
  for (const dir of SUPPORT_DIRS) {
    const support = view.blockAt({ x: pos.x + dir.dx, y: pos.y + dir.dy, z: pos.z + dir.dz });
    if (isSolidBlock(support)) return dir.against;
  }
  return null;
}

function registerBuildStructure(registry) {
  return registry.define({
    name: 'build.structure',
    version: 1,
    title: '建造简单结构（房间/墙/塔/金字塔）',
    params: {
      region: 'region_id',
      shape: 'enum:room|wall|tower|pyramid',
      width: 'int>=1',
      height: 'int>=1',
      length: 'int>=1',
      material: `enum:${PLANK_MATERIALS.join('|')}?`,
      anchor: 'id?',
    },
    validate: validateBuild,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 600000,
    requires: ['move', 'inspect', 'place', 'equip', 'inventory'],
    async run(ctx, params) {
      const scope = normalizeScope(ctx.scope);
      const region = (scope.regions || []).find((r) => r.id === params.region);
      if (!region) {
        return { status: 'blocked', reason: 'region_not_authorized', data: { region: params.region } };
      }
      const bounds = {
        minX: Math.floor(Math.min(region.min.x, region.max.x)),
        maxX: Math.floor(Math.max(region.min.x, region.max.x)),
        minY: Math.floor(Math.min(region.min.y, region.max.y)),
        maxY: Math.floor(Math.max(region.min.y, region.max.y)),
        minZ: Math.floor(Math.min(region.min.z, region.max.z)),
        maxZ: Math.floor(Math.max(region.min.z, region.max.z)),
      };
      const width = params.width;
      const height = params.height;
      const length = params.length;
      const regionWidth = bounds.maxX - bounds.minX + 1;
      const regionLength = bounds.maxZ - bounds.minZ + 1;
      if (width > regionWidth || length > regionLength) {
        return {
          status: 'blocked',
          reason: 'region_too_small',
          data: { region: region.id, width, length, region_width: regionWidth, region_length: regionLength },
        };
      }

      const anchor = params.anchor || 'center';
      let originX;
      let originZ;
      if (anchor === 'center') {
        originX = bounds.minX + Math.floor((regionWidth - width) / 2);
        originZ = bounds.minZ + Math.floor((regionLength - length) / 2);
      } else if (anchor === 'corner') {
        originX = bounds.minX;
        originZ = bounds.minZ;
      } else {
        const place = (scope.places || []).find((p) => p.id === anchor);
        if (!place) {
          return { status: 'blocked', reason: 'place_not_authorized', data: { place: anchor } };
        }
        originX = Math.floor(place.x);
        originZ = Math.floor(place.z);
        if (
          originX < bounds.minX || originX + width - 1 > bounds.maxX
          || originZ < bounds.minZ || originZ + length - 1 > bounds.maxZ
        ) {
          return {
            status: 'blocked',
            reason: 'out_of_scope',
            data: { place: anchor, region: region.id, origin: { x: originX, z: originZ }, width, length },
          };
        }
      }

      const state = ctx.shared;
      if (!Number.isInteger(state.placed) || state.placed < 0) state.placed = 0;

      const obs = await ctx.observe();
      if (obs && obs.status && obs.status.dead === true) {
        return { status: 'failed', reason: 'dead', data: { region: region.id, shape: params.shape } };
      }

      if (!state.plan) {
        const groundBox = {
          min: { x: originX, y: bounds.minY, z: originZ },
          max: { x: originX + width - 1, y: bounds.maxY, z: originZ + length - 1 },
        };
        const inspectedRes = await inspectBox(ctx, groundBox, { attempts: 5, intervalMs: 250 });
        if (!inspectedRes.ok) {
          return inspectedRes.result;
        }
        const groundView = buildBlockView(inspectedRes.inspected);
        const surfaces = [];
        for (let z = originZ; z <= originZ + length - 1; z += 1) {
          for (let x = originX; x <= originX + width - 1; x += 1) {
            let top = null;
            for (let y = bounds.maxY; y >= bounds.minY; y -= 1) {
              const cls = classifyObservedBlock(groundView.blockAt({ x, y, z }));
              if (cls === 'solid' || cls === 'falling') {
                top = y;
                break;
              }
            }
            if (top === null) {
              return {
                status: 'blocked',
                reason: 'unsafe_geometry',
                data: { region: region.id, detail: `column (${x}, ${z}) has no observed ground` },
              };
            }
            surfaces.push(top + 1);
          }
        }
        const minSurface = Math.min(...surfaces);
        const maxSurface = Math.max(...surfaces);
        if (minSurface !== maxSurface) {
          return {
            status: 'blocked',
            reason: 'terrain_uneven',
            data: {
              region: region.id,
              surface_min: minSurface,
              surface_max: maxSurface,
              columns: surfaces.length,
            },
          };
        }
        const originY = surfaces[0];
        if (originY + height > bounds.maxY) {
          return {
            status: 'blocked',
            reason: 'region_too_small',
            data: { region: region.id, origin_y: originY, height, region_max_y: bounds.maxY },
          };
        }

        const items = obs.inventory && Array.isArray(obs.inventory.items) ? obs.inventory.items : [];
        let plank;
        if (params.material !== undefined && params.material !== 'planks') {
          plank = bareName(params.material);
        } else {
          plank = preferredPlank({ inventory: { items: () => items } });
        }
        const origin = { x: originX, y: originY, z: originZ, dimension: 'overworld' };
        const design = simpleStructureDesign(params.shape, width, height, length, origin, plank);
        try {
          validateBuildingDesign(design, DEFAULT_BUILDING_LIMITS);
        } catch (err) {
          return {
            status: 'blocked',
            reason: 'blueprint_invalid',
            data: { region: region.id, detail: err && err.message ? err.message : 'invalid building design' },
          };
        }
        let compiled;
        try {
          compiled = compileBuildingDesign(design, origin, DEFAULT_BUILDING_LIMITS);
        } catch (err) {
          const message = err && err.message ? err.message : 'compile failed';
          let reason = 'blueprint_invalid';
          if (/exceeds configured building limits/.test(message)) reason = 'blueprint_too_large';
          else if (/conflicting components/.test(message)) reason = 'blueprint_conflict';
          return { status: 'blocked', reason, data: { region: region.id, detail: message } };
        }
        if (compiled.operations.length > MAX_BLUEPRINT_BLOCKS) {
          return {
            status: 'blocked',
            reason: 'blueprint_too_large',
            data: { region: region.id, blocks: compiled.operations.length, max: MAX_BLUEPRINT_BLOCKS },
          };
        }
        for (const op of compiled.operations) {
          const abs = op.absolute;
          if (
            abs.x < bounds.minX || abs.x > bounds.maxX
            || abs.y < bounds.minY || abs.y > bounds.maxY
            || abs.z < bounds.minZ || abs.z > bounds.maxZ
          ) {
            return {
              status: 'blocked',
              reason: 'out_of_scope',
              data: { region: region.id, at: abs, op: op.id },
            };
          }
        }
        state.plan = {
          origin,
          plank,
          shape: params.shape,
          width,
          height,
          length,
          ops: compiled.operations,
          phases: compiled.phases.length,
          hash: compiled.hash,
          materials: compiled.estimates.materials,
          blocks: compiled.estimates.blocks,
        };
      }

      const plan = state.plan;
      const dataOf = () => ({
        region: region.id,
        shape: plan.shape,
        width: plan.width,
        height: plan.height,
        length: plan.length,
        origin: plan.origin,
        placed: state.placed,
        total: plan.blocks,
      });
      const inspectBoxArea = {
        min: { x: plan.origin.x, y: plan.origin.y - 1, z: plan.origin.z },
        max: { x: plan.origin.x + width - 1, y: plan.origin.y + height, z: plan.origin.z + length - 1 },
      };

      return ctx.loop({
        maxIterations: plan.blocks * 4 + 50,
        noProgressLimit: 4,
        maxConsecutiveFailures: 2,
      }, async ({ guard }) => {
        const currentObs = await ctx.observe();
        if (currentObs && currentObs.status && currentObs.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: dataOf() };
        }
        const inspectedRes = await inspectBox(ctx, inspectBoxArea, { attempts: 5, intervalMs: 250 });
        if (!inspectedRes.ok) {
          const failed = inspectedRes.result;
          return { ...failed, data: { ...dataOf(), ...(failed.data || {}) } };
        }
        const view = buildBlockView(inspectedRes.inspected);

        let firstPending = null;
        const needs = new Map();
        let satisfied = 0;
        for (const op of plan.ops) {
          const actual = view.blockAt(op.absolute);
          const actualName = bareName(actual && actual.name);
          if (actualName === bareName(op.material)) {
            satisfied += 1;
            continue;
          }
          const cls = classifyObservedBlock(actual);
          if (cls === 'unobserved') {
            return { status: 'blocked', reason: 'world_not_observed', data: { ...dataOf(), at: op.absolute } };
          }
          let needDig = false;
          if (op.replaceExisting && cls === 'solid') needDig = true;
          else if (cls === 'passable' && isReplaceableBlock(actual)) needDig = false;
          else if (op.replaceExisting && cls === 'passable') needDig = false;
          else {
            return {
              status: 'blocked',
              reason: 'site_not_clear',
              data: { ...dataOf(), at: op.absolute, block: actualName || null, expected: op.material, op: op.id },
            };
          }
          const material = bareName(op.material);
          needs.set(material, (needs.get(material) || 0) + 1);
          if (!firstPending) firstPending = { op, needDig, actualName };
        }

        if (!firstPending) {
          return {
            status: 'succeeded',
            data: {
              region: region.id,
              shape: plan.shape,
              width: plan.width,
              height: plan.height,
              length: plan.length,
              origin: plan.origin,
              material: plan.plank,
              blocks: plan.blocks,
              phases: plan.phases,
              placed: state.placed,
              satisfied,
              geometry_hash: plan.hash,
              verified: true,
            },
          };
        }

        const missing = [];
        for (const [material, need] of needs) {
          const have = inventoryCount(currentObs.inventory, material);
          if (have < need) missing.push({ item: material, need, have });
        }
        if (missing.length > 0) {
          return {
            status: 'blocked',
            reason: 'missing_materials',
            data: {
              ...dataOf(),
              missing,
              materials: plan.materials,
              remaining: needs.size > 0 ? [...needs.values()].reduce((a, b) => a + b, 0) : 0,
              material_request: createMaterialRequest({ task: 'build.structure', region: region.id, missing }),
            },
          };
        }

        const op = firstPending.op;
        const target = { x: op.absolute.x, y: op.absolute.y, z: op.absolute.z };
        if (firstPending.needDig) {
          ctx.progress({
            step: 'intent',
            action: 'dig',
            at: target,
            block: firstPending.actualName || null,
            op: op.id,
            placed: state.placed,
            total: plan.blocks,
          });
          try {
            await ctx.act('dig', target);
          } catch (err) {
            if (err && isAbortCode(err.code)) throw err;
            const code = err && err.code;
            if (code === 'block_missing') {
              guard.checkpoint(`gone:${op.id}:${satisfied}`);
              return undefined;
            }
            if (['out_of_range', 'out_of_scope', 'protected_block', 'block_not_allowed', 'capability_unavailable'].includes(code)) {
              return { status: 'blocked', reason: code, data: { ...dataOf(), at: target, op: op.id } };
            }
            throw err;
          }
          guard.checkpoint(`dig:${op.id}:${satisfied}`);
          return undefined;
        }

        const against = supportAgainst(view, op.absolute);
        if (!against) {
          return {
            status: 'blocked',
            reason: 'invalid_support',
            data: { ...dataOf(), at: target, material: op.material, op: op.id },
          };
        }

        const material = bareName(op.material);
        if (state.held !== material) {
          let eq;
          try {
            eq = await ctx.act('equip', { item: material, destination: 'hand' });
          } catch (err) {
            if (err && isAbortCode(err.code)) throw err;
            if (err && err.code === 'item_not_found') {
              const missing = [{ item: material, need: 1, have: inventoryCount(currentObs.inventory, material) }];
              return {
                status: 'blocked',
                reason: 'missing_materials',
                data: {
                  ...dataOf(),
                  missing,
                  material_request: createMaterialRequest({ task: 'build.structure', region: region.id, missing }),
                },
              };
            }
            if (err && ['out_of_scope', 'protected_block', 'block_not_allowed', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
              return { status: 'blocked', reason: err.code, data: dataOf() };
            }
            throw err;
          }
          state.held = eq && eq.state && eq.state.equipped && eq.state.equipped.name ? eq.state.equipped.name : material;
          if (bareName(state.held) !== material) {
            return { status: 'blocked', reason: 'wrong_item', data: { ...dataOf(), item: material, held: state.held } };
          }
        }

        const selfPos = observedPosition(currentObs);
        if (distanceToBlockFeet(selfPos, target) > 4.0) {
          const moved = await approachTarget(ctx, { x: target.x, y: plan.origin.y, z: target.z }, {
            range: 1, timeoutMs: 15000, reachDistance: 5, extra: dataOf(),
          });
          if (moved) return moved;
        }

        ctx.progress({
          step: 'intent',
          action: 'place',
          at: target,
          block: material,
          op: op.id,
          placed: state.placed,
          total: plan.blocks,
        });
        try {
          await ctx.act('place', {
            x: target.x,
            y: target.y,
            z: target.z,
            against,
            item: material,
          });
        } catch (err) {
          if (err && isAbortCode(err.code)) throw err;
          const code = err && err.code;
          if (code === 'wrong_item' || code === 'no_held_item') {
            state.held = null;
            return undefined;
          }
          if (code === 'block_missing') {
            guard.checkpoint(`gone_place:${op.id}:${satisfied}`);
            return undefined;
          }
          if (['out_of_scope', 'protected_block', 'block_not_allowed', 'invalid_support', 'out_of_range', 'target_occupied', 'capability_unavailable', 'verification_failed'].includes(code)) {
            return { status: 'blocked', reason: code, data: { ...dataOf(), at: target, op: op.id } };
          }
          throw err;
        }
        state.placed += 1;
        ctx.progress({
          step: 'placed',
          at: target,
          block: material,
          op: op.id,
          placed: state.placed,
          total: plan.blocks,
        });
        guard.checkpoint(`place:${op.id}:${state.placed}`);
        return undefined;
      });
    },
  });
}

module.exports = { registerBuildStructure, validateBuild, supportAgainst, PLANK_MATERIALS };
