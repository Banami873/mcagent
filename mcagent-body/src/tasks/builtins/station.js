'use strict';

// 高层任务 place.station：在授权区域内把背包里的工作台或熔炉放到附近合适的位置并回读核对。
// 缺方块时返回缺料清单与 material_request，没有合适位置或越界时停下说明原因。

const { normalizeScope } = require('../../capabilities');
const { createMaterialRequest } = require('../provision');
const {
  observedPosition,
  distance,
  inventoryCount,
  buildBlockView,
  inspectBox,
  approachTarget,
  isAbortCode,
  isReplaceableBlock,
  isSolidBlock,
  bareName,
} = require('./common');

const STATIONS = ['crafting_table', 'furnace'];

function sameCell(a, b) {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

function standSpots(view, target) {
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const out = [];
  for (const [dx, dz] of dirs) {
    const cell = { x: target.x + dx, y: target.y, z: target.z + dz };
    if (!isReplaceableBlock(view.blockAt(cell))) continue;
    if (!isSolidBlock(view.blockAt({ x: cell.x, y: cell.y - 1, z: cell.z }))) continue;
    out.push(cell);
  }
  return out;
}

function findStationSpot(view, bounds, selfPos) {
  const selfFeet = selfPos
    ? { x: Math.floor(selfPos.x), y: Math.floor(selfPos.y), z: Math.floor(selfPos.z) }
    : null;
  const selfHead = selfFeet ? { x: selfFeet.x, y: selfFeet.y + 1, z: selfFeet.z } : null;
  const candidates = [];
  for (let y = bounds.min.y; y <= bounds.max.y; y += 1) {
    for (let z = bounds.min.z; z <= bounds.max.z; z += 1) {
      for (let x = bounds.min.x; x <= bounds.max.x; x += 1) {
        const cell = { x, y, z };
        if (selfFeet && (sameCell(cell, selfFeet) || sameCell(cell, selfHead))) continue;
        if (selfFeet && Math.abs(y - selfFeet.y) > 1) continue;
        const block = view.blockAt(cell);
        if (!isReplaceableBlock(block)) continue;
        const below = view.blockAt({ x, y: y - 1, z });
        if (!isSolidBlock(below)) continue;
        if (selfFeet && standSpots(view, cell).length === 0) continue;
        const dist = selfPos ? distance(selfPos, { x: x + 0.5, y: y + 0.5, z: z + 0.5 }) : 0;
        candidates.push({ cell, dist });
      }
    }
  }
  candidates.sort((a, b) => a.dist - b.dist);
  return candidates.length > 0 ? candidates[0].cell : null;
}

function registerPlaceStation(registry) {
  return registry.define({
    name: 'place.station',
    version: 1,
    title: '放置功能方块（工作台或熔炉，区域内选位并回读核对）',
    params: {
      region: 'region_id',
      station: `enum:${STATIONS.join('|')}`,
    },
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 120000,
    requires: ['move', 'inspect', 'place', 'equip', 'inventory'],
    async run(ctx, params) {
      const scope = normalizeScope(ctx.scope);
      const region = (scope.regions || []).find((r) => r.id === params.region);
      if (!region) {
        return { status: 'blocked', reason: 'region_not_authorized', data: { region: params.region } };
      }
      const station = bareName(params.station);
      const obs = await ctx.observe();
      if (obs && obs.status && obs.status.dead === true) {
        return { status: 'failed', reason: 'dead', data: { region: region.id, station } };
      }
      const have = inventoryCount(obs.inventory, station);
      if (have < 1) {
        const missing = [{ item: station, need: 1, have }];
        return {
          status: 'blocked',
          reason: 'missing_materials',
          data: {
            region: region.id,
            station,
            missing,
            material_request: createMaterialRequest({ task: 'place.station', region: region.id, missing }),
          },
        };
      }

      const bounds = {
        min: {
          x: Math.floor(Math.min(region.min.x, region.max.x)),
          y: Math.floor(Math.min(region.min.y, region.max.y)),
          z: Math.floor(Math.min(region.min.z, region.max.z)),
        },
        max: {
          x: Math.floor(Math.max(region.min.x, region.max.x)),
          y: Math.floor(Math.max(region.min.y, region.max.y)),
          z: Math.floor(Math.max(region.min.z, region.max.z)),
        },
      };
      const inspectedRes = await inspectBox(ctx, bounds, { attempts: 5, intervalMs: 250 });
      if (!inspectedRes.ok) {
        const failed = inspectedRes.result;
        return { ...failed, data: { region: region.id, station, ...(failed.data || {}) } };
      }
      const view = buildBlockView(inspectedRes.inspected);
      const selfPos = observedPosition(obs);
      const target = findStationSpot(view, bounds, selfPos);
      if (!target) {
        return {
          status: 'blocked',
          reason: 'no_suitable_position',
          data: { region: region.id, station },
        };
      }

      if (selfPos) {
        const dist = distance(selfPos, { x: target.x + 0.5, y: target.y + 0.5, z: target.z + 0.5 });
        if (dist > 4.0) {
          const stands = standSpots(view, target).sort((a, b) => (
            distance(selfPos, { x: a.x + 0.5, y: a.y + 0.5, z: a.z + 0.5 })
            - distance(selfPos, { x: b.x + 0.5, y: b.y + 0.5, z: b.z + 0.5 })
          ));
          const stand = stands[0];
          if (!stand) {
            return {
              status: 'blocked',
              reason: 'no_suitable_position',
              data: { region: region.id, station, at: target },
            };
          }
          const moved = await approachTarget(ctx, stand, {
            range: 0, timeoutMs: 15000, reachDistance: 2, extra: { region: region.id, station, at: target },
          });
          if (moved) return moved;
        }
      }

      try {
        const eq = await ctx.act('equip', { item: station, destination: 'hand' });
        const held = eq && eq.state && eq.state.equipped && eq.state.equipped.name
          ? bareName(eq.state.equipped.name)
          : station;
        if (held !== station) {
          return {
            status: 'blocked',
            reason: 'wrong_item',
            data: { region: region.id, station, item: station, held },
          };
        }
      } catch (err) {
        if (err && isAbortCode(err.code)) throw err;
        const code = err && err.code;
        if (code === 'item_not_found') {
          const missing = [{ item: station, need: 1, have: inventoryCount(obs.inventory, station) }];
          return {
            status: 'blocked',
            reason: 'missing_materials',
            data: {
              region: region.id,
              station,
              missing,
              material_request: createMaterialRequest({ task: 'place.station', region: region.id, missing }),
            },
          };
        }
        if (['out_of_scope', 'protected_block', 'block_not_allowed', 'capability_unavailable', 'invalid_params'].includes(code)) {
          return { status: 'blocked', reason: code, data: { region: region.id, station } };
        }
        throw err;
      }

      ctx.progress({ step: 'intent', action: 'place', at: target, block: station, region: region.id });
      try {
        await ctx.act('place', { x: target.x, y: target.y, z: target.z, against: 'down', item: station });
      } catch (err) {
        if (err && isAbortCode(err.code)) throw err;
        const code = err && err.code;
        if ([
          'out_of_scope', 'protected_block', 'block_not_allowed', 'invalid_support', 'out_of_range',
          'target_occupied', 'wrong_item', 'no_held_item', 'capability_unavailable', 'verification_failed',
        ].includes(code)) {
          return { status: 'blocked', reason: code, data: { region: region.id, station, at: target } };
        }
        throw err;
      }

      const readBack = await inspectBox(ctx, { min: target, max: target }, { attempts: 3, intervalMs: 100 });
      if (!readBack.ok) {
        const failed = readBack.result;
        return { ...failed, data: { region: region.id, station, at: target, ...(failed.data || {}) } };
      }
      const afterView = buildBlockView(readBack.inspected);
      const actual = afterView.blockAt(target);
      const actualName = bareName(actual && actual.name);
      if (actualName !== station) {
        return {
          status: 'failed',
          reason: 'verification_failed',
          data: { region: region.id, station, at: target, actual: actualName || null },
        };
      }
      ctx.progress({ step: 'placed', at: target, block: station, region: region.id });
      return {
        status: 'succeeded',
        data: { region: region.id, station, placed: target, verified: true },
      };
    },
  });
}

module.exports = { registerPlaceStation, findStationSpot, standSpots, STATIONS };
