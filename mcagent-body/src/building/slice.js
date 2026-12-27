// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-27): ported from src/skills/base.ts (BaseBuilder.verifyDesignOperations,
// runDesignSlice, runDesignSliceWork, waitForDesignDoorHalf, reachCell, clearNaturalCell, buildSupportColumn,
// installDeferredReplacementSupports, placeSimpleTarget, stepOutOfCell, moveWithinSimpleBuildReach, placeAtCell)
// and the helpers they use from src/minecraft/{world,inventory,movement}.ts and src/skills/base.ts.
// Changes:
//  - TypeScript → CommonJS; mineflayer `bot` replaced by ctx.act('move'|'dig'|'place'|'equip'|'select_tool')
//    and an inspect-backed world view (snapshots refreshed around each operation); inspect failures surface
//    as blocked world_not_observed instead of unloaded bot.blockAt nulls.
//  - The slice runs one blueprint operation per ctx.loop iteration; the resume cursor and counters live in
//    ctx.shared (kept by the kernel across preemption). Blockhead's project phase ids, slice yield caps and
//    persistent BuildProjectManager are not part of this runner.
//  - Result reasons use MC Agent names (missing_materials, site_not_clear, invalid_support, placement_failed,
//    world_changed, world_not_observed) and shortages carry a material_request; upstream error codes are kept
//    in the detail text.
//  - Creative mode, creative provisioning, pathfinder scaffolding, own-fill drop and equipToolForBlock are
//    omitted: MC Agent bodies act in survival through scoped primitives. Air variants (cave_air/void_air) count
//    as open cells.
'use strict';

const { Vec3 } = require('vec3');
const { isProtectedFixtureName } = require('../terrain/classification');
const { isNaturalBlock } = require('../minecraft/natural-blocks');
const { createMaterialRequest } = require('../tasks/provision');
const {
  bareName,
  isReplaceableBlock,
  isAbortCode,
  sleepAbortable,
  observedPosition,
  readMoveOutcome,
  inventoryCount,
} = require('../tasks/builtins/common');

const SUPPORT_FILL = ['dirt', 'cobblestone', 'cobbled_deepslate', 'stone', 'andesite', 'diorite', 'granite', 'netherrack'];
const TREE_TRUNK = /_log$|_wood$/;
const SIMPLE_BUILD_PLACE_REACH = 4.0;
const SIMPLE_BUILD_APPROACH_RANGE = 2;
const TRAVEL_TIMEOUT_MS = 120000;
const STAND_SPOT_RADIUS = 3;
const STAND_SPOT_DROP = 4;
const STAND_SPOT_TRIES = 4;
const DESIGN_SITE_NEAR = 8;
const MAX_INSPECT_SLAB_CELLS = 30000;
const ORTHOGONAL = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const TERMINAL_PLACE_CODES = ['out_of_scope', 'protected_block', 'block_not_allowed', 'capability_unavailable', 'invalid_params'];
const FACE_AGAINST = {
  '0,1,0': 'down',
  '0,-1,0': 'up',
  '1,0,0': 'west',
  '-1,0,0': 'east',
  '0,0,1': 'north',
  '0,0,-1': 'south',
};

/** Plank blueprints accept any wood; doors match any wooden door. */
function materialMatches(actual, material) {
  if (actual === material) return true;
  if (material.endsWith('_planks')) return actual.endsWith('_planks');
  const woodenDoor = (name) => name.endsWith('_door') && !name.startsWith('iron_') && !name.includes('trapdoor');
  return woodenDoor(material) && woodenDoor(actual);
}

function isPlanksItemName(name) {
  return /^[a-z_]+_planks$/.test(bareName(String(name || '')));
}

function isDoorBlock(block) {
  if (block === null || block === undefined) return false;
  const name = bareName(block.name);
  return name.endsWith('_door') && !name.endsWith('trapdoor');
}

function isAir(block) {
  if (block === null || block === undefined) return false;
  const name = bareName(block.name);
  return name === 'air' || name === 'cave_air' || name === 'void_air';
}

function isPlaceableAir(block) {
  return isAir(block);
}

function isSolid(block) {
  return block !== null && block !== undefined && block.boundingBox === 'block';
}

/** Blocks that open a UI (or toggle) on right-click, so they never serve as a placement reference. */
function isInteractableBlock(block) {
  if (block === null || block === undefined) return false;
  const name = bareName(block.name);
  return /(?:chest|barrel|shulker_box|furnace|smoker|crafting_table|_table|anvil|_bed|_door|trapdoor|fence_gate|button|lever|hopper|dropper|dispenser|brewing_stand|beacon|loom|stonecutter|grindstone|lectern|jukebox|note_block|composter|cauldron|bell|repeater|comparator|daylight_detector)$/.test(name)
    || name === 'chest' || name === 'ender_chest' || name === 'trapped_chest';
}

function cellKey(cell) {
  return `${cell.x},${cell.y},${cell.z}`;
}

function operationCell(blueprint, operation) {
  return new Vec3(
    operation.absolute?.x ?? blueprint.origin.x + operation.x,
    operation.absolute?.y ?? blueprint.origin.y + operation.y,
    operation.absolute?.z ?? blueprint.origin.z + operation.z,
  );
}

/** Own-build replacement authority applies only to this exact frozen cell. */
function sameOperationCell(blueprint, operation, cell) {
  return (operation.absolute?.x ?? blueprint.origin.x + operation.x) === cell.x
    && (operation.absolute?.y ?? blueprint.origin.y + operation.y) === cell.y
    && (operation.absolute?.z ?? blueprint.origin.z + operation.z) === cell.z
    && (operation.absolute?.dimension ?? blueprint.origin.dimension) === blueprint.origin.dimension;
}

/** Verify an exact operation range against the authoritative live world. */
function verifyDesignOperations(blueprint, blockAt, operationStart = 0, operationEnd = blueprint.operations.length, maxMismatchSamples = 32) {
  const start = Math.max(0, Math.min(operationStart, blueprint.operations.length));
  const end = Math.max(start, Math.min(operationEnd, blueprint.operations.length));
  const cellOf = (operation) => operationCell(blueprint, operation);
  const supersededByLater = (operation, index, endIndex) => {
    const a = cellOf(operation);
    return blueprint.operations.slice(index + 1, endIndex).some((candidate) => {
      const b = cellOf(candidate);
      return a.x === b.x && a.y === b.y && a.z === b.z;
    });
  };
  const mismatches = [];
  let verified = 0;
  for (let index = start; index < end; index += 1) {
    const operation = blueprint.operations[index];
    if (supersededByLater(operation, index, end)) continue;
    const cell = cellOf(operation);
    const block = blockAt(cell);
    const actual = block === null || block === undefined ? undefined : bareName(block.name);
    if (actual !== undefined && materialMatches(actual, operation.material)) verified += 1;
    else if (mismatches.length < maxMismatchSamples) mismatches.push({ operationId: operation.id, expected: operation.material, actual });
  }
  let inspected = 0;
  for (let index = start; index < end; index += 1) {
    if (!supersededByLater(blueprint.operations[index], index, end)) inspected += 1;
  }
  return { operationStart: start, operationEnd: end, inspected, verified, mismatches };
}

function distanceBetween(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

/** True when a player standing with its feet at `position` overlaps `cell` (0.6 x 1.8 hitbox). */
function bodyOverlapsCell(position, cell) {
  return cell.x + 1 > position.x - 0.3 && cell.x < position.x + 0.3
    && cell.z + 1 > position.z - 0.3 && cell.z < position.z + 0.3
    && cell.y + 1 > position.y && cell.y < position.y + 1.8;
}

/**
 * A placement spot for `cell`: the solid block directly below when there is one, else any solid
 * (or this run's own placed) orthogonal neighbor, with the face pointing from the reference toward
 * the cell. Interactable blocks can never serve as a reference face.
 */
function findReferenceFor(view, cell, placed) {
  const below = view.blockAt(cell.offset(0, -1, 0));
  if (below !== null && isSolid(below) && !isInteractableBlock(below)) {
    return { reference: below, face: new Vec3(0, 1, 0) };
  }
  for (const [dx, dy, dz] of ORTHOGONAL) {
    const neighbor = cell.offset(dx, dy, dz);
    const block = view.blockAt(neighbor);
    if (block === null || isInteractableBlock(block)) continue;
    if (!isSolid(block) && !placed.has(cellKey(neighbor))) continue;
    return { reference: block, face: new Vec3(-dx, -dy, -dz) };
  }
  return null;
}

function isPlacementWithinReach(selfPos, support) {
  if (!selfPos || !support || !support.reference || !support.reference.position) return false;
  const eye = { x: selfPos.x, y: selfPos.y + 1.62, z: selfPos.z };
  const reference = support.reference.position;
  const face = support.face;
  const target = {
    x: reference.x + 0.5 + face.x * 0.5,
    y: reference.y + 0.5 + face.y * 0.5,
    z: reference.z + 0.5 + face.z * 0.5,
  };
  return distanceBetween(eye, target) <= SIMPLE_BUILD_PLACE_REACH;
}

/** Standing spots (feet positions, cell centres) from which `cell` can be placed, nearest first. */
function placementStandSpots(view, cell, support, selfPos) {
  const target = support === null
    ? cell.offset(0.5, 0.5, 0.5)
    : support.reference.position.offset(0.5, 0.5, 0.5).plus(support.face.scaled(0.5));
  const open = (block) => block !== null && block.boundingBox === 'empty' && !/water|lava|fire/.test(block.name);
  const spots = [];
  for (let dx = -STAND_SPOT_RADIUS; dx <= STAND_SPOT_RADIUS; dx += 1) {
    for (let dz = -STAND_SPOT_RADIUS; dz <= STAND_SPOT_RADIUS; dz += 1) {
      for (let dy = -STAND_SPOT_DROP; dy <= 0; dy += 1) {
        const feet = cell.offset(dx, dy, dz);
        const stand = feet.offset(0.5, 0, 0.5);
        if (bodyOverlapsCell(stand, cell)) continue;
        if (stand.offset(0, 1.62, 0).distanceTo(target) > SIMPLE_BUILD_PLACE_REACH) continue;
        if (!open(view.blockAt(feet)) || !open(view.blockAt(feet.offset(0, 1, 0))) || !isSolid(view.blockAt(feet.offset(0, -1, 0)))) continue;
        spots.push(stand);
      }
    }
  }
  if (selfPos) spots.sort((a, b) => a.distanceTo(selfPos) - b.distanceTo(selfPos));
  return spots;
}

/**
 * Survival standing spots for placing `cell`, best first: just below it, then on top of each solid
 * side neighbour where the feet are clear and there is room for a head.
 */
function simpleBuildApproaches(view, cell) {
  const out = [{ x: cell.x, y: cell.y - 1, z: cell.z }];
  const solid = (x, y, z) => {
    const block = view.blockAt(new Vec3(x, y, z));
    return block !== null && block.boundingBox === 'block';
  };
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const x = cell.x + dx;
    const z = cell.z + dz;
    if (solid(x, cell.y, z) && !solid(x, cell.y + 1, z) && !solid(x, cell.y + 2, z)) out.push({ x, y: cell.y + 1, z });
  }
  return out;
}

// --- inspect-backed world view -------------------------------------------------------------------------

function boxVolume(box) {
  return (box.max.x - box.min.x + 1) * (box.max.y - box.min.y + 1) * (box.max.z - box.min.z + 1);
}

function clipBox(box, bounds) {
  const clipped = {
    min: {
      x: Math.max(box.min.x, bounds.minX),
      y: Math.max(box.min.y, bounds.minY),
      z: Math.max(box.min.z, bounds.minZ),
    },
    max: {
      x: Math.min(box.max.x, bounds.maxX),
      y: Math.min(box.max.y, bounds.maxY),
      z: Math.min(box.max.z, bounds.maxZ),
    },
  };
  if (clipped.min.x > clipped.max.x || clipped.min.y > clipped.max.y || clipped.min.z > clipped.max.z) return null;
  return clipped;
}

/** Split a box into slabs no larger than the inspect capability's per-call cell budget. */
function splitBox(box, maxCells) {
  if (boxVolume(box) <= maxCells) return [box];
  const dx = box.max.x - box.min.x;
  const dy = box.max.y - box.min.y;
  const dz = box.max.z - box.min.z;
  if (dy >= dx && dy >= dz) {
    const mid = box.min.y + Math.floor((dy + 1) / 2) - 1;
    return [
      ...splitBox({ min: box.min, max: { ...box.max, y: mid } }, maxCells),
      ...splitBox({ min: { ...box.min, y: mid + 1 }, max: box.max }, maxCells),
    ];
  }
  if (dx >= dz) {
    const mid = box.min.x + Math.floor((dx + 1) / 2) - 1;
    return [
      ...splitBox({ min: box.min, max: { ...box.max, x: mid } }, maxCells),
      ...splitBox({ min: { ...box.min, x: mid + 1 }, max: box.max }, maxCells),
    ];
  }
  const mid = box.min.z + Math.floor((dz + 1) / 2) - 1;
  return [
    ...splitBox({ min: box.min, max: { ...box.max, z: mid } }, maxCells),
    ...splitBox({ min: { ...box.min, z: mid + 1 }, max: box.max }, maxCells),
  ];
}

function createWorldView(ctx, bounds) {
  const cells = new Map();
  const missing = new Set();

  function applyInspected(inspected) {
    const box = inspected && inspected.bounds ? inspected.bounds : null;
    if (box) {
      for (let y = box.min.y; y <= box.max.y; y += 1) {
        for (let z = box.min.z; z <= box.max.z; z += 1) {
          for (let x = box.min.x; x <= box.max.x; x += 1) {
            const key = `${x},${y},${z}`;
            cells.set(key, { name: 'air', boundingBox: 'empty', position: new Vec3(x, y, z) });
            missing.delete(key);
          }
        }
      }
    }
    const list = inspected && Array.isArray(inspected.cells) ? inspected.cells : [];
    for (const cell of list) {
      if (!cell) continue;
      const name = bareName(cell.name);
      cells.set(`${cell.x},${cell.y},${cell.z}`, {
        name,
        boundingBox: typeof cell.boundingBox === 'string' ? cell.boundingBox : 'block',
        ...(cell.diggable === false ? { diggable: false } : {}),
        position: new Vec3(cell.x, cell.y, cell.z),
      });
    }
    const unobserved = inspected && Array.isArray(inspected.unobserved) ? inspected.unobserved : [];
    for (const cell of unobserved) {
      if (!cell) continue;
      const key = `${cell.x},${cell.y},${cell.z}`;
      cells.delete(key);
      missing.add(key);
    }
  }

  async function inspectOnce(box) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      let res;
      try {
        res = await ctx.act('inspect', box);
      } catch (err) {
        if (err && ['out_of_scope', 'region_too_large', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
          return { ok: false, result: { status: 'blocked', reason: err.code, data: err.detail || {} } };
        }
        throw err;
      }
      const state = res && res.state && res.state.bounds && Array.isArray(res.state.cells)
        ? res.state
        : null;
      if (state === null) {
        return { ok: false, result: { status: 'blocked', reason: 'world_not_observed', data: { unobserved: true, sample: [] } } };
      }
      const unobserved = Array.isArray(state.unobserved) ? state.unobserved : [];
      if (unobserved.length === 0) {
        applyInspected(state);
        return { ok: true };
      }
      applyInspected(state);
      if (attempt < 4) await sleepAbortable(ctx, 250);
    }
    return {
      ok: false,
      result: {
        status: 'blocked',
        reason: 'world_not_observed',
        data: { unobserved: true, sample: Array.from(missing).slice(0, 3) },
      },
    };
  }

  async function refresh(box) {
    const clipped = clipBox(box, bounds);
    if (clipped === null) return { ok: true };
    for (const slab of splitBox(clipped, MAX_INSPECT_SLAB_CELLS)) {
      const res = await inspectOnce(slab);
      if (!res.ok) return res;
    }
    return { ok: true };
  }

  function range(cell, rx, dy0, dy1) {
    return {
      min: { x: cell.x - rx, y: cell.y + dy0, z: cell.z - rx },
      max: { x: cell.x + rx, y: cell.y + dy1, z: cell.z + rx },
    };
  }

  function blockAt(pos) {
    const key = `${pos.x},${pos.y},${pos.z}`;
    if (missing.has(key)) return null;
    const block = cells.get(key);
    return block === undefined ? null : block;
  }

  return {
    blockAt,
    refresh,
    around: (cell, rx = 4, dy0 = -8, dy1 = 3) => refresh(range(cell, rx, dy0, dy1)),
    refreshCells: (cell) => refresh(range(cell, 1, -1, 1)),
  };
}

function blueprintExtent(blueprint) {
  let minX = Infinity; let minY = Infinity; let minZ = Infinity;
  let maxX = -Infinity; let maxY = -Infinity; let maxZ = -Infinity;
  for (const operation of blueprint.operations) {
    const cell = operationCell(blueprint, operation);
    minX = Math.min(minX, cell.x); maxX = Math.max(maxX, cell.x);
    minY = Math.min(minY, cell.y); maxY = Math.max(maxY, cell.y);
    minZ = Math.min(minZ, cell.z); maxZ = Math.max(maxZ, cell.z);
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

// --- bounded, resumable design slice runner -------------------------------------------------------------

/**
 * Execute a frozen blueprint against the authorized world within `bounds`.
 * options: { blueprint, bounds, regionId, taskName, meta, clearTrees }
 */
async function runDesignSlice(ctx, options) {
  const blueprint = options.blueprint;
  const bounds = options.bounds;
  const total = blueprint.operations.length;
  const state = ctx.shared;
  if (!Number.isInteger(state.cursor) || state.cursor < 0 || state.cursor > total) state.cursor = 0;
  if (!Number.isInteger(state.verified) || state.verified < 0) state.verified = 0;
  if (!Number.isInteger(state.placed) || state.placed < 0) state.placed = 0;
  delete state.held;

  const taskName = options.taskName || 'build.design';
  const regionId = options.regionId || null;
  const meta = options.meta || {};
  const clearTrees = options.clearTrees === true;
  const view = createWorldView(ctx, bounds);
  const placed = new Set();
  let selfPos = null;

  const baseData = () => ({
    ...meta,
    region: regionId,
    origin: blueprint.origin,
    blocks: total,
    phases: blueprint.phases.length,
    materials: blueprint.estimates.materials,
    geometry_hash: blueprint.hash,
    placed: state.placed,
    satisfied: state.verified,
    remaining: total - state.cursor,
    current_operation_index: state.cursor,
  });

  function blocked(reason, extra = {}) {
    return { status: 'blocked', reason, data: { ...baseData(), ...extra } };
  }

  function inspectFailure(res) {
    const failed = (res && res.result) || { status: 'blocked', reason: 'world_not_observed', data: {} };
    return { ...failed, data: { ...baseData(), ...(failed.data || {}) } };
  }

  async function observe() {
    const obs = await ctx.observe();
    const pos = observedPosition(obs);
    selfPos = pos ? new Vec3(pos.x, pos.y, pos.z) : null;
    return obs;
  }

  const extent = blueprintExtent(blueprint);
  const viewBox = {
    min: { x: extent.minX - 1, y: Math.max(bounds.minY, extent.minY - 6), z: extent.minZ - 1 },
    max: { x: extent.maxX + 1, y: Math.min(bounds.maxY, extent.maxY + 1), z: extent.maxZ + 1 },
  };

  const initial = await view.refresh(viewBox);
  if (!initial.ok) return inspectFailure(initial);

  // A persisted cursor is historical evidence, not proof the world still matches it. Refuse drift before
  // making new changes, especially when an owner has installed fixtures in a previously completed wall.
  if (state.cursor > 0) {
    const previous = verifyDesignOperations(blueprint, (pos) => view.blockAt(pos), 0, state.cursor, total);
    const replacements = blueprint.operations.slice(state.cursor, total).filter((operation) => operation.replaceExisting);
    previous.mismatches = previous.mismatches.filter((mismatch) => {
      const original = blueprint.operations.find((operation) => operation.id === mismatch.operationId);
      if (original === undefined || !original.structural || original.replaceExisting || mismatch.actual === undefined) return true;
      const cell = operationCell(blueprint, original);
      const transitioning = replacements.some((replacement) => sameOperationCell(blueprint, replacement, cell)
        && (['air', 'cave_air', 'void_air'].includes(mismatch.actual) || materialMatches(mismatch.actual, replacement.material)));
      if (transitioning) previous.verified += 1;
      return !transitioning;
    });
    if (previous.verified !== previous.inspected) {
      return blocked('world_changed', {
        first_unresolved_operation_id: previous.mismatches[0]?.operationId ?? null,
        mismatch_samples: previous.mismatches.slice(0, 32),
        verified_prefix: previous.verified,
        inspected_prefix: previous.inspected,
        detail: `design completed prefix no longer matches the world (${previous.verified}/${previous.inspected}); preserve fixtures and reconcile before resuming`,
      });
    }
    state.verified = Math.max(state.verified, previous.verified);
  }

  // --- movement and placement helpers (BaseBuilder ports) ------------------------------------------------

  async function travelTo(point, range, timeoutMs) {
    let res;
    try {
      res = await ctx.act('move', {
        x: point.x, y: point.y, z: point.z, range, timeout_ms: timeoutMs,
      });
    } catch (err) {
      if (isAbortCode(err.code)) throw err;
      if (['out_of_scope', 'invalid_params', 'capability_unavailable'].includes(err.code)) return { ok: false, status: err.code };
      throw err;
    }
    const outcome = readMoveOutcome(res);
    return { ok: outcome === 'arrived', status: outcome || 'unknown' };
  }

  function aborting() {
    return Boolean(ctx.signal && ctx.signal.aborted);
  }

  function eyeInReachOf(cell) {
    if (!selfPos) return false;
    const eye = new Vec3(selfPos.x, selfPos.y + 1.62, selfPos.z);
    const center = new Vec3(cell.x + 0.5, cell.y + 0.5, cell.z + 0.5);
    return eye.distanceTo(center) <= 4.3;
  }

  async function reachCell(cell) {
    if (eyeInReachOf(cell)) return true;
    await travelTo(cell, 3, 30000);
    await observe();
    return eyeInReachOf(cell);
  }

  async function digAt(cell) {
    const params = { x: cell.x, y: cell.y, z: cell.z };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await ctx.act('dig', params);
        await view.around(cell, 1, -1, 1);
        return true;
      } catch (err) {
        if (isAbortCode(err.code)) throw err;
        if (err.code === 'no_tool' && attempt === 0) {
          try {
            await ctx.act('select_tool', { ...params, require_harvest: true });
            state.held = null;
            continue;
          } catch (toolErr) {
            if (isAbortCode(toolErr.code)) throw toolErr;
          }
        }
        return false;
      }
    }
    return false;
  }

  async function clearNaturalCell(cell, clearable = (name) => isNaturalBlock(name)) {
    if (!(await reachCell(cell))) return false;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const block = view.blockAt(cell);
      if (block === null || isAir(block)) return true;
      if (!clearable(block.name)) return false;
      if (!(await digAt(cell))) return false;
      await sleepAbortable(ctx, 150);
    }
    const final = view.blockAt(cell);
    return final === null || isAir(final);
  }

  async function placeSimpleTarget(cell, itemName, door, placedSet, expected = (block) => (door ? isDoorBlock(block) : (block !== null && isPlanksItemName(block.name)))) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (expected(view.blockAt(cell))) return true;
      const travel = await moveWithinSimpleBuildReach(cell, attempt);
      if (!travel.ok) continue;
      if (aborting()) return false;
      await stepOutOfCell(cell, placedSet);
      const placedBlock = await placeAtCell(itemName, cell, placedSet, expected);
      if (placedBlock !== null && expected(view.blockAt(cell))) return true;
      if (aborting()) return false;
    }
    return false;
  }

  async function placeAtCell(itemName, cell, placedSet, expected) {
    const isDoor = itemName.endsWith('_door') && !itemName.endsWith('trapdoor');
    const below = isDoor ? view.blockAt(cell.offset(0, -1, 0)) : null;
    const support = isDoor
      ? (below !== null && isSolid(below) && !isInteractableBlock(below) ? { reference: below, face: new Vec3(0, 1, 0) } : null)
      : findReferenceFor(view, cell, placedSet);
    if (support === null) return null;
    if (!isPlacementWithinReach(selfPos, support)) return null;
    const against = FACE_AGAINST[`${support.face.x},${support.face.y},${support.face.z}`];
    if (against === undefined) return null;
    if (state.held !== itemName) {
      let equipped;
      try {
        equipped = await ctx.act('equip', { item: itemName, destination: 'hand' });
      } catch (err) {
        if (isAbortCode(err.code)) throw err;
        if (err.code === 'item_not_found') {
          state.held = null;
          return null;
        }
        if (TERMINAL_PLACE_CODES.includes(err.code)) throw err;
        return null;
      }
      state.held = equipped && equipped.state && equipped.state.equipped && equipped.state.equipped.name
        ? bareName(equipped.state.equipped.name)
        : itemName;
      if (state.held !== itemName) {
        state.held = null;
        return null;
      }
    }
    try {
      await ctx.act('place', { x: cell.x, y: cell.y, z: cell.z, against, item: itemName });
    } catch (err) {
      if (isAbortCode(err.code)) throw err;
      const code = err.code;
      if (code === 'wrong_item' || code === 'no_held_item') {
        state.held = null;
        return null;
      }
      if (TERMINAL_PLACE_CODES.includes(code)) throw err;
      return null;
    }
    await view.around(cell, 1, -1, 1);
    const after = view.blockAt(cell);
    return after !== null && expected(after) ? after : null;
  }

  async function moveWithinSimpleBuildReach(cell, approachIndex = 0) {
    if (!selfPos) return { ok: false, status: 'no_entity' };
    const distance = Math.hypot(selfPos.x - cell.x, selfPos.y - cell.y, selfPos.z - cell.z);
    const currentSupport = findReferenceFor(view, cell, new Set());
    const currentReferenceInReach = currentSupport === null || isPlacementWithinReach(selfPos, currentSupport);
    if (distance <= SIMPLE_BUILD_PLACE_REACH && currentReferenceInReach) return { ok: true, status: 'already_there' };
    const approaches = simpleBuildApproaches(view, cell);
    const approach = approaches[approachIndex % approaches.length];
    const travel = await travelTo(approach, SIMPLE_BUILD_APPROACH_RANGE, TRAVEL_TIMEOUT_MS);
    await observe();
    if (aborting()) return { ok: false, status: 'stopped' };
    return { ok: travel.ok, status: travel.status, destination: approach };
  }

  async function stepOutOfCell(cell, placedSet = new Set()) {
    if (!selfPos || !bodyOverlapsCell(selfPos, cell)) return;
    const support = findReferenceFor(view, cell, placedSet);
    const ready = () => !selfPos || (!bodyOverlapsCell(selfPos, cell) && (support === null || isPlacementWithinReach(selfPos, support)));
    await view.around(cell, 4, -8, 3);
    const spots = placementStandSpots(view, cell, support, selfPos);
    for (const spot of spots.slice(0, STAND_SPOT_TRIES)) {
      await travelTo(spot, 0, 8000);
      await observe();
      if (ready() || aborting()) return;
    }
    const feetY = Math.floor(selfPos ? selfPos.y : cell.y);
    for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2], [2, 2], [-2, -2], [2, -2], [-2, 2]]) {
      await travelTo({ x: cell.x + dx + 0.5, y: feetY, z: cell.z + dz + 0.5 }, 1, 8000);
      await observe();
      if (!selfPos || !bodyOverlapsCell(selfPos, cell) || aborting()) return;
    }
  }

  async function buildSupportColumn(cell, placedSet, allowPlanks = false) {
    const column = [];
    let probe = cell.offset(0, -1, 0);
    for (let depth = 0; depth < 6; depth += 1) {
      const block = view.blockAt(probe);
      if (block === null) return false;
      if (isSolid(block)) break;
      if (!isAir(block) && !isPlaceableAir(block)) return false;
      column.push(probe);
      probe = probe.offset(0, -1, 0);
    }
    if (column.length === 0 || column.length >= 6) return false;
    for (const support of column.reverse()) {
      const obs = await observe();
      const items = obs && obs.inventory && Array.isArray(obs.inventory.items) ? obs.inventory.items : [];
      const filler = items.find((candidate) => SUPPORT_FILL.includes(bareName(candidate.name)))
        ?? (allowPlanks ? items.find((candidate) => bareName(candidate.name).endsWith('_planks')) : undefined);
      if (filler === undefined) return false;
      if (!(await reachCell(support))) return false;
      await view.around(support, 2, -2, 1);
      const below = view.blockAt(support.offset(0, -1, 0));
      if (below === null || !isSolid(below)) return false;
      const fillerName = bareName(filler.name);
      const installed = await placeSimpleTarget(support, fillerName, false, placedSet, (block) => bareName(block?.name ?? '') === fillerName);
      if (!installed) return false;
      placedSet.add(cellKey(support));
    }
    return true;
  }

  async function installDeferredReplacementSupports(index, target, itemName, material, placedSet) {
    const future = blueprint.operations.slice(index + 1);
    const supports = [];
    let candidate = target.offset(0, -1, 0);
    for (let depth = 0; depth < 16; depth += 1) {
      const deferred = future.some((operation) => {
        const x = operation.absolute?.x ?? blueprint.origin.x + operation.x;
        const y = operation.absolute?.y ?? blueprint.origin.y + operation.y;
        const z = operation.absolute?.z ?? blueprint.origin.z + operation.z;
        return operation.replaceExisting && x === candidate.x && y === candidate.y && z === candidate.z;
      });
      if (!deferred) return false;
      supports.push(candidate);
      if (findReferenceFor(view, candidate, placedSet) !== null) break;
      candidate = candidate.offset(0, -1, 0);
    }
    for (const support of supports.reverse()) {
      const existing = view.blockAt(support);
      if (bareName(existing?.name ?? '') === material) {
        placedSet.add(cellKey(support));
        continue;
      }
      if (existing !== null && !isAir(existing)) return false;
      await view.around(support, 2, -2, 1);
      const installed = await placeSimpleTarget(support, itemName, false, placedSet, (block) => bareName(block?.name ?? '') === material);
      if (!installed) return false;
      placedSet.add(cellKey(support));
    }
    return supports.length > 0;
  }

  async function waitForDesignDoorHalf(cell, material) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (aborting()) return false;
      const block = view.blockAt(cell);
      if (materialMatches(bareName(block?.name ?? ''), material)) return true;
      if (block !== null && !isAir(block)) return false;
      if (attempt < 5) {
        await sleepAbortable(ctx, 150);
        await view.refreshCells(cell);
      }
    }
    return false;
  }

  // --- initial approach (Blockhead): bring the body near the site; placements walk into reach themselves.
  const pendingOp = blueprint.operations[state.cursor];
  const approachY = pendingOp ? operationCell(blueprint, pendingOp).y : blueprint.origin.y;
  const approach = await travelTo({ x: blueprint.origin.x - 2, y: approachY, z: blueprint.origin.z - 2 }, 3, TRAVEL_TIMEOUT_MS);
  await observe();
  const nearSite = selfPos !== null && Math.hypot(selfPos.x - blueprint.origin.x, selfPos.z - blueprint.origin.z) <= DESIGN_SITE_NEAR;
  if (!approach.ok && !nearSite) {
    const reason = ['no_path', 'died', 'stuck', 'stopped', 'out_of_scope', 'invalid_params', 'capability_unavailable'].includes(approach.status)
      ? approach.status
      : 'move_timeout';
    return blocked(reason, { detail: `could not reach design anchor: ${approach.status}`, travel_status: approach.status });
  }

  const remaining = total - state.cursor;
  return ctx.loop({
    maxIterations: Math.max(1, remaining * 2 + 20),
    noProgressLimit: 4,
    maxConsecutiveFailures: 2,
  }, async ({ guard }) => {
    try {
      const obs = await observe();
      if (obs && obs.status && obs.status.dead === true) {
        return { status: 'failed', reason: 'dead', data: baseData() };
      }
      if (state.cursor >= total) {
        const refreshed = await view.refresh(viewBox);
        if (!refreshed.ok) return inspectFailure(refreshed);
        const check = verifyDesignOperations(blueprint, (pos) => view.blockAt(pos), 0, total, 32);
        if (check.verified !== check.inspected || check.mismatches.length > 0) {
          return blocked('world_changed', {
            first_unresolved_operation_id: check.mismatches[0]?.operationId ?? null,
            mismatch_samples: check.mismatches,
            verified_prefix: check.verified,
            inspected_prefix: check.inspected,
            detail: `final verification found ${check.mismatches.length} mismatched operations (${check.verified}/${check.inspected})`,
          });
        }
        state.verified = check.verified;
        return {
          status: 'succeeded',
          data: { ...baseData(), placed: state.placed, satisfied: check.verified, verified: true },
        };
      }

      const index = state.cursor;
      const operation = blueprint.operations[index];
      const cell = operationCell(blueprint, operation);
      const at = { x: cell.x, y: cell.y, z: cell.z };
      ctx.progress({
        step: 'operation', index, total, at, material: operation.material, op: operation.id, placed: state.placed, satisfied: state.verified,
      });

      const around = await view.around(cell, 4, -8, 3);
      if (!around.ok) return inspectFailure(around);

      // Placing the lower door fills both cells; wait for the paired upper update instead of placing again.
      const below = cell.offset(0, -1, 0);
      const pairedLower = operation.material.endsWith('_door')
        && blueprint.operations.slice(0, index).some((candidate) => candidate.material.endsWith('_door')
          && materialMatches(candidate.material, operation.material) && sameOperationCell(blueprint, candidate, below))
        && materialMatches(bareName(view.blockAt(below)?.name ?? ''), operation.material);
      const beforeHalf = pairedLower ? view.blockAt(cell) : null;
      if (pairedLower && (beforeHalf === null || isAir(beforeHalf)) && !(await waitForDesignDoorHalf(cell, operation.material))) {
        return blocked('placement_failed', {
          first_unresolved_operation_id: operation.id,
          mismatch_samples: [{ operationId: operation.id, expected: operation.material, actual: bareName(view.blockAt(cell)?.name ?? '') || undefined }],
          detail: `design slice could not observe paired door half ${operation.id}`,
        });
      }

      const existing = view.blockAt(cell);
      const existingName = bareName(existing?.name ?? '');
      if (materialMatches(existingName, operation.material)) {
        state.verified += 1;
        state.cursor = index + 1;
        guard.checkpoint(`verified:${operation.id}:${state.verified}`);
        return undefined;
      }
      // Re-running a design over ground already built (a fresh submission after timeout/materials)
      // meets the old structural wall where a later door/window replacement now stands. When that later
      // operation is already satisfied in the world, this superseded cell is done.
      if (existingName !== '' && operation.replaceExisting !== true
        && blueprint.operations.slice(index + 1).some((later) => later.replaceExisting === true
          && sameOperationCell(blueprint, later, cell) && materialMatches(existingName, later.material))) {
        state.verified += 1;
        state.cursor = index + 1;
        guard.checkpoint(`superseded:${operation.id}:${state.verified}`);
        return undefined;
      }

      // Natural terrain, and (when authorized for village builds) trunks/torches/own cobble scaffolding.
      const clearable = (name) => isNaturalBlock(name) || (clearTrees && (TREE_TRUNK.test(bareName(name)) || /^(wall_)?torch$/.test(bareName(name)) || /^(cobblestone|cobbled_deepslate)$/.test(bareName(name))));
      if (existing !== null && !isAir(existing) && clearable(existing.name)) {
        await clearNaturalCell(cell, clearable);
        const afterClear = await view.around(cell, 2, -2, 1);
        if (!afterClear.ok) return inspectFailure(afterClear);
      }

      // A door/window cut into a wall this blueprint built: break only our own block, never anything else.
      if (operation.replaceExisting === true) {
        const current = view.blockAt(cell);
        const ours = current !== null && !isAir(current)
          && blueprint.operations.slice(0, index).some((candidate) => candidate.replaceExisting !== true && sameOperationCell(blueprint, candidate, cell) && materialMatches(bareName(current.name), candidate.material));
        if (ours && await reachCell(cell)) {
          await digAt(cell);
          await view.around(cell, 2, -2, 1);
        }
      }

      const obstruction = view.blockAt(cell);
      if (obstruction !== null && !isAir(obstruction)) {
        const obstructionName = bareName(obstruction.name);
        const hint = isProtectedFixtureName(obstructionName)
          ? 'protected fixture: preserve it; owner must choose a different design or explicitly reconcile the site'
          : TREE_TRUNK.test(obstructionName) && !clearTrees
            ? 'log ownership is ambiguous; tree clearance is not authorized for this build; owner must inspect and approve removal or change the design'
            : 'clearance was not authorized or could not be verified; inspect access and protection before retrying';
        return blocked('site_not_clear', {
          at: operationCell(blueprint, operation).toArray ? { x: cell.x, y: cell.y, z: cell.z, dimension: blueprint.origin.dimension } : at,
          block: obstructionName,
          expected: operation.material,
          op: operation.id,
          detail: `design blocked at ${cell.x},${cell.y},${cell.z} (${blueprint.origin.dimension}) by ${obstruction.name}; operation ${operation.id} requires ${operation.material}; ${hint}`,
        });
      }

      const items = obs && obs.inventory && Array.isArray(obs.inventory.items) ? obs.inventory.items : [];
      const itemName = (items.find((candidate) => bareName(candidate.name) === operation.material)
        ?? items.find((candidate) => materialMatches(bareName(candidate.name), operation.material))
        ?? {}).name;
      if (itemName === undefined) {
        const available = items.filter((candidate) => materialMatches(bareName(candidate.name), operation.material))
          .reduce((sum, candidate) => sum + (Number(candidate.count) || 0), 0);
        const required = blueprint.operations.slice(index, total)
          .filter((candidate) => materialMatches(candidate.material, operation.material)).length;
        const missing = [{ item: operation.material, need: required, have: available }];
        return {
          status: 'blocked',
          reason: 'missing_materials',
          data: {
            ...baseData(),
            first_unresolved_operation_id: operation.id,
            missing,
            shortages: [{ material: operation.material, required, available }],
            material_request: createMaterialRequest({ task: taskName, region: regionId, missing }),
          },
        };
      }
      const item = bareName(itemName);

      // A door is placed from its lower cell and fills both halves.
      let placeCell = cell;
      if (operation.material.endsWith('_door')) {
        const belowIsDoor = blueprint.operations.some((candidate) => candidate.material.endsWith('_door') && sameOperationCell(blueprint, candidate, below));
        const lower = view.blockAt(below);
        if (belowIsDoor && !materialMatches(bareName(lower?.name ?? ''), operation.material)) {
          if (lower !== null && !isAir(lower) && isNaturalBlock(lower.name)) {
            await clearNaturalCell(below);
            await view.around(below, 2, -2, 1);
          }
          placeCell = below;
        }
      }
      const upperDoorHalf = operation.material.endsWith('_door')
        && materialMatches(bareName(view.blockAt(placeCell.offset(0, -1, 0))?.name ?? ''), operation.material);
      if (operation.material.endsWith('_door') && !upperDoorHalf) {
        // Doors need a sturdy block underneath, and the upper half needs air too.
        const supportCell = placeCell.offset(0, -1, 0);
        const support = view.blockAt(supportCell);
        if (support !== null && (isAir(support) || /_leaves$/.test(bareName(support.name)))) {
          if (!isAir(support)) await clearNaturalCell(supportCell);
          await buildSupportColumn(placeCell, placed, true);
        }
        const headCell = placeCell.offset(0, 1, 0);
        const head = view.blockAt(headCell);
        if (head !== null && !isAir(head) && !materialMatches(bareName(head.name), operation.material)) {
          if (isNaturalBlock(head.name)) {
            await clearNaturalCell(headCell);
            await view.around(headCell, 2, -2, 1);
          } else if (blueprint.operations.slice(0, index).some((candidate) => candidate.replaceExisting !== true && sameOperationCell(blueprint, candidate, headCell) && materialMatches(bareName(head.name), candidate.material)) && await reachCell(headCell)) {
            await digAt(headCell);
            await view.around(headCell, 2, -2, 1);
          }
        }
      }

      const expected = (candidate) => materialMatches(bareName(candidate?.name ?? ''), operation.material);
      let placedBlock = await placeSimpleTarget(placeCell, item, operation.material.endsWith('_door'), placed, expected);
      if (placedBlock && placeCell !== cell) placedBlock = expected(view.blockAt(cell));
      if (!placedBlock && findReferenceFor(view, cell, placed) === null) {
        // Frozen compiler-1.0 projects may have deferred door/window cells where this structural column
        // needs support: install only that explicitly-deferred vertical chain, bottom-up, then retry.
        const recovered = await installDeferredReplacementSupports(index, cell, item, operation.material, placed);
        if (recovered) placedBlock = await placeSimpleTarget(cell, item, false, placed, expected);
      }
      if (!placedBlock && findReferenceFor(view, cell, placed) === null) {
        // A wall cell over a dip: fill down to the ground with throwaway blocks.
        if (await buildSupportColumn(cell, placed)) {
          placedBlock = await placeSimpleTarget(cell, item, operation.material.endsWith('_door'), placed, expected);
        }
      }
      if (!placedBlock) {
        const actual = bareName(view.blockAt(cell)?.name ?? '') || undefined;
        const sample = { operationId: operation.id, expected: operation.material, actual };
        if (findReferenceFor(view, cell, placed) === null) {
          return blocked('invalid_support', {
            at: { x: cell.x, y: cell.y, z: cell.z, dimension: blueprint.origin.dimension },
            material: operation.material,
            op: operation.id,
            first_unresolved_operation_id: operation.id,
            mismatch_samples: [sample],
            detail: `design operation ${operation.id} has no authoritative support block at ${cell.x},${cell.y},${cell.z}`,
          });
        }
        return blocked('placement_failed', {
          at: { x: cell.x, y: cell.y, z: cell.z, dimension: blueprint.origin.dimension },
          op: operation.id,
          first_unresolved_operation_id: operation.id,
          mismatch_samples: [sample],
          detail: `design slice could not verify operation ${operation.id}`,
        });
      }

      placed.add(cellKey(cell));
      state.placed += 1;
      state.verified += 1;
      state.cursor = index + 1;
      guard.checkpoint(`placed:${operation.id}:${state.cursor}`);
      ctx.progress({
        step: 'placed', at, material: operation.material, op: operation.id, placed: state.placed, satisfied: state.verified, remaining: total - state.cursor,
      });
      return undefined;
    } catch (err) {
      if (err && isAbortCode(err.code)) throw err;
      if (err && TERMINAL_PLACE_CODES.includes(err.code)) {
        return blocked(err.code, { detail: err.message || err.code });
      }
      throw err;
    }
  });
}

module.exports = {
  DESIGN_SITE_NEAR,
  SIMPLE_BUILD_PLACE_REACH,
  SUPPORT_FILL,
  TREE_TRUNK,
  bodyOverlapsCell,
  blueprintExtent,
  createWorldView,
  findReferenceFor,
  isAir,
  isDoorBlock,
  isInteractableBlock,
  isPlaceableAir,
  isPlanksItemName,
  isSolid,
  materialMatches,
  placementStandSpots,
  runDesignSlice,
  sameOperationCell,
  simpleBuildApproaches,
  verifyDesignOperations,
};
