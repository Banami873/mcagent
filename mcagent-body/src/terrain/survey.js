'use strict';

// 找平任务的纯勘察逻辑：只读方块视图，不动作。
// 输出每列表面、按层待挖格、待填格、连续水段与危险项，供任务做方案报价与分阶段施工。

const { classifyObservedBlock } = require('./classification');

const WATER_NAMES = new Set(['water', 'flowing_water']);
const LAVA_NAMES = new Set(['lava', 'flowing_lava']);
// 水生植物（海草/海带）在方块表里是可穿过的植物方块，但含水（相当于水源）；沼泽排水必须把它们当水格处理，否则会从这些格重新渗水。
const WATER_PLANT_NAMES = new Set(['seagrass', 'tall_seagrass', 'kelp', 'kelp_plant']);

function bare(name) {
  return String(name || '').replace(/^minecraft:/, '');
}

function isWaterBlock(block) {
  return Boolean(block) && WATER_NAMES.has(bare(block.name));
}

function isWaterPlantBlock(block) {
  return Boolean(block) && WATER_PLANT_NAMES.has(bare(block.name));
}

function isLavaBlock(block) {
  return Boolean(block) && LAVA_NAMES.has(bare(block.name));
}

// 水源格：inspect 标的 water_source，或原始方块属性 level=0 且非下落水。
function isWaterSource(block) {
  if (!isWaterBlock(block)) return false;
  if (block.water_source === true) return true;
  if (typeof block.getProperties === 'function') {
    try {
      const props = block.getProperties();
      if (props && props.level !== undefined) {
        return String(props.level) === '0' && String(props.falling) !== 'true';
      }
    } catch (_) {
      return false;
    }
  }
  return false;
}

function fail(errorCode, message, detail) {
  return { ok: false, errorCode, message, ...(detail ? { detail } : {}) };
}

// 每列表面高度（最高实心格 y+1）；无实心格返回 null。
function columnSurface(view, bounds, x, z) {
  for (let y = bounds.maxY; y >= bounds.minY; y -= 1) {
    if (classifyObservedBlock(view.blockAt({ x, y, z })) === 'solid') return y + 1;
  }
  return null;
}

// 整区勘察。walkingY 为脚底基准面（地面在 walkingY-1）。
function surveyArea(view, bounds, walkingY) {
  const cut = [];
  const fill = [];
  const waterCells = [];
  const waterRuns = [];
  const surfaces = [];

  for (let z = bounds.minZ; z <= bounds.maxZ; z += 1) {
    for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
      let run = null;
      let supportFound = false;
      let surface = null;
      for (let y = bounds.maxY; y >= bounds.minY; y -= 1) {
        const block = view.blockAt({ x, y, z });
        const state = classifyObservedBlock(block);
        if (state === 'unobserved') {
          return fail('WORLD_NOT_OBSERVED', `terrain cell (${x}, ${y}, ${z}) is not loaded yet`, { at: { x, y, z } });
        }
        const plantWater = state === 'passable' && isWaterPlantBlock(block);
        if (state === 'fluid' || plantWater) {
          if (isLavaBlock(block)) {
            return fail('LAVA_HAZARD', `terrain cell (${x}, ${y}, ${z}) contains lava`, { at: { x, y, z } });
          }
          if (!plantWater && !isWaterBlock(block)) {
            return fail('UNBREAKABLE_BLOCK', `unknown fluid at (${x}, ${y}, ${z})`, { at: { x, y, z } });
          }
          const source = plantWater || isWaterSource(block);
          waterCells.push({ x, y, z, ...(source ? { source: true } : {}) });
          if (!run) run = { x, z, top: y, bottom: y, depth: 0, belowW: 0, aboveW: 0 };
          run.bottom = y;
          run.depth += 1;
          if (y < walkingY) run.belowW += 1;
          else run.aboveW += 1;
          continue;
        }
        if (run) {
          waterRuns.push(run);
          run = null;
        }
        if (state === 'protectedFixture') {
          return fail('PROTECTED_FIXTURE', `protected fixture at (${x}, ${y}, ${z})`, { at: { x, y, z } });
        }
        if (state === 'unbreakable') {
          return fail('UNBREAKABLE_BLOCK', `unbreakable block at (${x}, ${y}, ${z})`, { at: { x, y, z } });
        }
        if (state === 'falling') {
          // 挖高区里的悬空沙砾/沙子会塌落，判为不安全；行走面以下已落定的沙砾只当支撑。
          if (y >= walkingY) {
            return fail('FALLING_BLOCKS_UNSTABLE', `falling block at (${x}, ${y}, ${z}) cannot be handled safely`, { at: { x, y, z } });
          }
          if (!supportFound) supportFound = true;
          if (surface === null) surface = y + 1;
          continue;
        }
        if (y >= walkingY) {
          if (state === 'solid') {
            const cell = { x, y, z };
            if (block && block.waterlogged === true) cell.waterlogged = true;
            cut.push(cell);
            if (surface === null) surface = y + 1;
          }
          continue;
        }
        // y < walkingY：待填区
        if (state === 'solid') {
          if (!supportFound) supportFound = true;
          if (surface === null) surface = y + 1;
        } else if (state === 'passable' && !supportFound) {
          fill.push({ x, y, z });
        }
      }
      if (run) waterRuns.push(run);
      if (!supportFound) {
        return fail('UNSAFE_GEOMETRY', `column (${x}, ${z}) has no observed solid support`, { column: { x, z } });
      }
      if (surface === null) {
        return fail('UNSAFE_GEOMETRY', `column (${x}, ${z}) has no observed solid ground`, { column: { x, z } });
      }
      surfaces.push(surface);
    }
  }

  // 水底到授权区底边：可能无底，不能填。
  for (const r of waterRuns) {
    if (r.bottom - 1 < bounds.minY) {
      return fail('WATER_HAZARD', `water column (${r.x}, ${r.z}) reaches the bottom of the authorized region`, { column: { x: r.x, z: r.z } });
    }
  }

  return { ok: true, cut, fill, waterCells, waterRuns, surfaces };
}

// 按层（y 从高到低）蛇形排序待挖格：同层相邻，减少来回移动。
function orderCutByLayer(cells) {
  const byLayer = new Map();
  for (const cell of cells) {
    if (!byLayer.has(cell.y)) byLayer.set(cell.y, []);
    byLayer.get(cell.y).push(cell);
  }
  const layers = [...byLayer.keys()].sort((a, b) => b - a);
  const ordered = [];
  for (const y of layers) {
    const layer = byLayer.get(y).slice().sort((a, b) => (a.z - b.z) || (a.x - b.x));
    const rows = new Map();
    for (const cell of layer) {
      if (!rows.has(cell.z)) rows.set(cell.z, []);
      rows.get(cell.z).push(cell);
    }
    const zs = [...rows.keys()].sort((a, b) => a - b);
    let reverse = false;
    for (const z of zs) {
      const row = rows.get(z).slice().sort((a, b) => (reverse ? b.x - a.x : a.x - b.x));
      ordered.push(...row);
      reverse = !reverse;
    }
  }
  return ordered;
}

function waterStats(survey, bounds) {
  let deep = 0;
  let handWater = 0;
  let waterBelowW = 0;
  let waterAboveW = 0;
  let maxDepth = 0;
  let boundaryWater = false;
  const columns = new Set();
  for (const run of survey.waterRuns) {
    // 手填/砂砾只针对基准面以下的水；基准面以上的水（挖开含水方块放出的地表水）堵源处理，不计材料。
    const below = run.belowW || 0;
    deep += Math.max(0, below - 4);
    handWater += Math.min(below, 4);
    waterBelowW += run.belowW;
    waterAboveW += run.aboveW;
    if (below > maxDepth) maxDepth = below;
    columns.add(`${run.x},${run.z}`);
  }
  for (const cell of survey.waterCells) {
    if (cell.x === bounds.minX || cell.x === bounds.maxX || cell.z === bounds.minZ || cell.z === bounds.maxZ) {
      boundaryWater = true;
      break;
    }
  }
  return {
    total: survey.waterCells.length,
    runs: survey.waterRuns.length,
    columns: columns.size,
    deep,
    hand: handWater,
    below_w: waterBelowW,
    above_w: waterAboveW,
    max_depth: maxDepth,
    boundary: boundaryWater,
  };
}

module.exports = {
  WATER_NAMES,
  LAVA_NAMES,
  WATER_PLANT_NAMES,
  bare,
  isWaterBlock,
  isWaterPlantBlock,
  isLavaBlock,
  isWaterSource,
  columnSurface,
  surveyArea,
  orderCutByLayer,
  waterStats,
};
