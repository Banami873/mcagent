'use strict';

// 高层任务 terrain.flatten：按基准面把登记区域整平。
// 分阶段：P0 勘察与报价（只读）→ P1 按层挖高 → P2 排水（层挖优先于排水）→ P3 二次挖 + 填低 → P4 复核。
// 勘察/规划是纯函数（src/terrain/survey.js）；写操作全部走 ctx.act 原子能力；
// 备货不在这里做：任务只给出各方案报价（src/tasks/provision.js），由 LLM 决定方案并备料。

const { TaskError } = require('../errors');
const { normalizeScope } = require('../../capabilities');
const { createFrozenTerrainPlan } = require('../../terrain/schema');
const { verifyFlattenArea } = require('../../terrain/verification');
const { FILL_PREFERENCE } = require('../../terrain/flatten');
const {
  surveyArea,
  orderCutByLayer,
  waterStats,
  columnSurface,
  bare,
} = require('../../terrain/survey');
const { quoteOptions, missingOf, inventoryMap, formatQuote, createMaterialRequest } = require('../provision');
const {
  INVENTORY_SLOTS,
  usedInventorySlots,
  observedPosition,
  inventoryCount,
  inspectBox,
  isAbortCode,
  sleepAbortable,
  blockKey,
  approachTarget,
} = require('./common');

const MAX_REGION_SPAN = 32;
const MAX_ITERATIONS = 4096;
const BLOCK_ID_RE = /^(?:minecraft:)?[a-z0-9_]+$/;
const FLUID_NAMES = new Set(['water', 'flowing_water', 'lava', 'flowing_lava']);
// 水生植物方块（含水）：在网格里按水格处理。
const WATER_PLANT_NAMES = new Set(['seagrass', 'tall_seagrass', 'kelp', 'kelp_plant']);

// 树木方块（原木/木头/菌柄/树叶）：观察后先砍掉，避免树冠高处按常规挖高流程够不到。
function isTreeBlockName(name) {
  const bare = String(name || '').replace(/^minecraft:/, '');
  return bare.endsWith('_log') || bare.endsWith('_wood') || bare.endsWith('_stem') || bare.endsWith('_hyphae') || bare.endsWith('_leaves');
}
function isLogName(name) {
  const bare = String(name || '').replace(/^minecraft:/, '');
  return bare.endsWith('_log') || bare.endsWith('_wood') || bare.endsWith('_stem') || bare.endsWith('_hyphae');
}
const GRAVEL_CANDIDATES = ['gravel', 'sand', 'red_sand'];
const ORDINARY_CANDIDATES = FILL_PREFERENCE;
const OPTION_IDS = ['auto', 'gravel', 'sponge', 'hand'];
const OPTION_PRIORITY = ['gravel', 'sponge', 'hand'];
const EYE_HEIGHT = 1.62;
const REACH = 5.3;
const DIG_REACH = 4.2;
// 举眼触及（和 dig 能力的眼距上限一致）：树冠等高处从地面举眼可挖。
const DIG_EYE_REACH = 4.5;
const REFRESH_EVERY = 24;
const COLLECT_BATCH = 8;
const OXYGEN_MIN = 80;
const NEIGHBOR_FACES = [
  ['down', 0, -1, 0],
  ['north', 0, 0, -1],
  ['south', 0, 0, 1],
  ['west', -1, 0, 0],
  ['east', 1, 0, 0],
  ['up', 0, 1, 0],
];
const AIR = { name: 'air', boundingBox: 'empty', diggable: false };

function errorReason(code) {
  const text = String(code || '').toLowerCase();
  return text || 'unknown';
}

function validateFlatten(params) {
  if (params.fill !== undefined && !BLOCK_ID_RE.test(params.fill)) {
    throw new TaskError('invalid_params', 'fill 必须是方块 ID（如 dirt）', { param: 'fill', value: params.fill });
  }
  if (params.fill !== undefined && FLUID_NAMES.has(bare(params.fill))) {
    throw new TaskError('invalid_params', 'fill 不能是流体方块', { param: 'fill', value: params.fill });
  }
  if (params.height !== undefined && !Number.isInteger(params.height)) {
    throw new TaskError('invalid_params', 'height 必须是整数', { param: 'height', value: params.height });
  }
  if (params.option !== undefined && !OPTION_IDS.includes(params.option)) {
    throw new TaskError('invalid_params', `option 必须是 ${OPTION_IDS.join('/')}`, { param: 'option', value: params.option });
  }
  if (params.dry_run !== undefined && typeof params.dry_run !== 'boolean') {
    throw new TaskError('invalid_params', 'dry_run 必须为布尔值', { param: 'dry_run', value: params.dry_run });
  }
}

// 可变方块表：以 inspect 结果初始化，动作成功后局部更新，定期整区重查。
function createGrid(bounds) {
  const cells = new Map();
  const unobserved = new Set();
  const inBox = (key, b) => {
    if (!b) return false;
    const [x, y, z] = key.split(',').map(Number);
    return x >= b.min.x && x <= b.max.x && y >= b.min.y && y <= b.max.y && z >= b.min.z && z <= b.max.z;
  };
  return {
    bounds,
    applyInspection(inspected) {
      if (!inspected) return;
      const b = inspected.bounds;
      for (const key of [...cells.keys()]) if (inBox(key, b)) cells.delete(key);
      for (const key of [...unobserved]) if (inBox(key, b)) unobserved.delete(key);
      for (const cell of inspected.cells || []) {
        if (!cell) continue;
        const view = {
          name: String(cell.name || 'air'),
          boundingBox: typeof cell.boundingBox === 'string' ? cell.boundingBox : 'block',
        };
        if (cell.diggable === false) view.diggable = false;
        if (cell.waterlogged === true) view.waterlogged = true;
        if (cell.water_source === true) view.water_source = true;
        cells.set(blockKey(cell), view);
        unobserved.delete(blockKey(cell));
      }
      for (const cell of inspected.unobserved || []) if (cell) unobserved.add(blockKey(cell));
    },
    set(pos, name) {
      cells.set(blockKey(pos), { name, boundingBox: name === 'air' ? 'empty' : 'block' });
      unobserved.delete(blockKey(pos));
    },
    blockAt(pos) {
      const key = blockKey(pos);
      if (unobserved.has(key)) return null;
      return cells.get(key) || AIR;
    },
  };
}

// 单格四态：solid / passable / water / lava / unobserved。
function cellInfo(grid, x, y, z) {
  const block = grid.blockAt({ x, y, z });
  if (!block) return 'unobserved';
  const name = bare(block.name);
  if (name === 'water' || name === 'flowing_water' || WATER_PLANT_NAMES.has(name)) return 'water';
  if (name === 'lava' || name === 'flowing_lava') return 'lava';
  if (name === 'air' || name === 'cave_air' || name === 'void_air') return 'passable';
  if (block.boundingBox === 'empty') return 'passable';
  return 'solid';
}

function eyeDistance(eye, pos) {
  return Math.hypot(eye.x - (pos.x + 0.5), eye.y - (pos.y + 0.5), eye.z - (pos.z + 0.5));
}

function footDistance(pos, blockPos) {
  return Math.hypot(pos.x - (blockPos.x + 0.5), pos.y - (blockPos.y + 0.5), pos.z - (blockPos.z + 0.5));
}

function eyeOf(pos) {
  return pos ? { x: pos.x, y: pos.y + EYE_HEIGHT, z: pos.z } : null;
}

// 站在待挖方块上（它是脚底支撑）时不能原地挖，否则会掉进下面的水洞/坑里。
function standingOn(selfPos, pos) {
  return Boolean(selfPos)
    && Math.floor(selfPos.x) === pos.x
    && Math.floor(selfPos.z) === pos.z
    && Math.floor(selfPos.y) - 1 === pos.y;
}

// 当前站位能否挖到目标格：脚底或眼睛到方块中心任一在挖掘距离内（树冠等高处举眼可挖）。
function canDigFrom(selfPos, pos) {
  if (!selfPos) return false;
  return footDistance(selfPos, pos) <= DIG_REACH
    || eyeDistance(eyeOf(selfPos), pos) <= DIG_EYE_REACH;
}

// 从按层序排好的待挖列表里挑当前站位就能挖的第一格（跳过脚下支撑）；都够不到时退回列表第一个。
function chooseReachableCut(cells, selfPos) {
  if (!Array.isArray(cells) || cells.length === 0) return null;
  if (selfPos) {
    for (const cell of cells) {
      if (standingOn(selfPos, cell)) continue;
      if (canDigFrom(selfPos, cell)) return cell;
    }
  }
  return cells[0];
}

// 走到作业位的超时：按距离放宽（沼泽涉水很慢），下限 15 秒、上限 60 秒。
function moveTimeoutFor(selfPos, target) {
  if (!selfPos) return 30000;
  const d = Math.hypot(selfPos.x - target.x, selfPos.y - target.y, selfPos.z - target.z);
  return Math.min(60000, Math.max(15000, Math.round(d * 1800)));
}

// 挖格站位：在目标周围 2 格内找能触及目标的干燥站位（脚底实心、脚/头可通行）。
// 优先级：与目标同层 > 低于目标（站在地面往上挖，不为了挖高处去爬方块堆）> 高于目标；
// 同档取离角色最近的。站在目标格本身上绝不能作为站位。
function findDigPose(grid, bounds, target, selfPos, radius = 2) {
  const candidates = [];
  for (let dx = -radius; dx <= radius; dx += 1) {
    for (let dz = -radius; dz <= radius; dz += 1) {
      if (dx === 0 && dz === 0) continue;
      const px = target.x + dx;
      const pz = target.z + dz;
      if (px < bounds.minX || px > bounds.maxX || pz < bounds.minZ || pz > bounds.maxZ) continue;
      for (const feetY of [target.y, target.y - 1, target.y - 2, target.y + 1]) {
        const floor = cellInfo(grid, px, feetY - 1, pz);
        const feet = cellInfo(grid, px, feetY, pz);
        const head = cellInfo(grid, px, feetY + 1, pz);
        if (floor !== 'solid' || feet !== 'passable' || head !== 'passable') continue;
        if (px === target.x && pz === target.z && feetY - 1 === target.y) continue; // 不能站在目标格上
        const reach = Math.hypot(px - target.x, feetY - (target.y + 0.5), pz - target.z);
        if (reach > DIG_REACH - 0.3) continue;
        const tier = feetY === target.y ? 0 : (feetY < target.y ? 1 : 2);
        const levelPenalty = Math.abs(feetY - target.y);
        const dist = selfPos ? Math.hypot(px + 0.5 - selfPos.x, feetY - selfPos.y, pz + 0.5 - selfPos.z) : 0;
        candidates.push({ x: px, y: feetY, z: pz, tier, levelPenalty, dist });
      }
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (a.tier - b.tier) || (a.levelPenalty - b.levelPenalty) || (a.dist - b.dist));
  const best = candidates[0];
  return { x: best.x, y: best.y, z: best.z };
}

// 站位兜底：邻接列找不到站位时（例如站在待挖方块上、四周是水），在目标周围 2 格内找脚底可达的干燥站位。
function findReachPose(grid, bounds, target, selfPos, radius = 2) {
  const candidates = [];
  for (let dx = -radius; dx <= radius; dx += 1) {
    for (let dz = -radius; dz <= radius; dz += 1) {
      if (dx === 0 && dz === 0) continue;
      const px = target.x + dx;
      const pz = target.z + dz;
      if (px < bounds.minX || px > bounds.maxX || pz < bounds.minZ || pz > bounds.maxZ) continue;
      for (const feetY of [target.y, target.y + 1]) {
        if (px === target.x && pz === target.z && feetY - 1 === target.y) continue; // 不能站在目标格上
        const floor = cellInfo(grid, px, feetY - 1, pz);
        const feet = cellInfo(grid, px, feetY, pz);
        const head = cellInfo(grid, px, feetY + 1, pz);
        if (floor !== 'solid' || feet !== 'passable' || head !== 'passable') continue;
        const reach = Math.hypot(px - target.x, feetY - (target.y + 0.5), pz - target.z);
        if (reach > DIG_REACH - 0.3) continue;
        const dist = selfPos ? Math.hypot(px + 0.5 - selfPos.x, feetY - selfPos.y, pz + 0.5 - selfPos.z) : 0;
        candidates.push({ x: px, y: feetY, z: pz, sameLevel: feetY === target.y, dist });
      }
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (Number(b.sameLevel) - Number(a.sameLevel)) || (a.dist - b.dist));
  const best = candidates[0];
  return { x: best.x, y: best.y, z: best.z };
}

// 放置站位：首选行走面（脚底 walkingY）上的干燥格，其次目标同层/上一层的相邻干燥格。
function findPlacePose(grid, bounds, target, selfPos, walkingY) {
  const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const collect = (levels) => {
    const out = [];
    for (const [dx, dz] of dirs) {
      const px = target.x + dx;
      const pz = target.z + dz;
      if (px < bounds.minX || px > bounds.maxX || pz < bounds.minZ || pz > bounds.maxZ) continue;
      for (const feetY of levels) {
        const floor = cellInfo(grid, px, feetY - 1, pz);
        const feet = cellInfo(grid, px, feetY, pz);
        const head = cellInfo(grid, px, feetY + 1, pz);
        if (floor !== 'solid' || feet !== 'passable' || head !== 'passable') continue;
        const dist = selfPos ? Math.hypot(px + 0.5 - selfPos.x, feetY - selfPos.y, pz + 0.5 - selfPos.z) : 0;
        out.push({ x: px, y: feetY, z: pz, dist });
      }
    }
    return out;
  };
  let candidates = collect([walkingY]);
  if (candidates.length === 0) candidates = collect([target.y, target.y + 1]);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.dist - b.dist);
  const best = candidates[0];
  return { x: best.x, y: best.y, z: best.z };
}

// 目标格四周可作依托的实心面（顺序：下、四侧、上）。
function solidNeighborFaces(grid, target) {
  const faces = [];
  for (const [face, dx, dy, dz] of NEIGHBOR_FACES) {
    const support = { x: target.x + dx, y: target.y + dy, z: target.z + dz };
    if (cellInfo(grid, support.x, support.y, support.z) === 'solid') faces.push({ face, support });
  }
  return faces;
}

function sortFacesByEye(faces, eye) {
  if (!eye) return faces.slice();
  return faces.slice().sort((a, b) => eyeDistance(eye, a.support) - eyeDistance(eye, b.support));
}

function pickItem(inventory, accepts, preferred) {
  if (preferred) return preferred;
  let best = null;
  let bestCount = 0;
  for (const name of accepts) {
    const count = inventoryCount(inventory, name);
    if (count > bestCount) {
      best = name;
      bestCount = count;
    }
  }
  return best || accepts[0];
}

function isBoundaryColumn(x, z, bounds) {
  return x === bounds.minX || x === bounds.maxX || z === bounds.minZ || z === bounds.maxZ;
}

// 围堤圈：区域边界列在 [base, top] 的格子（已有实心保留，水/空补普通方块），挡住区域外高于基准面的水。
function dikeRingCells(bounds, base, top) {
  const cells = [];
  for (let z = bounds.minZ; z <= bounds.maxZ; z += 1) {
    for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
      if (!isBoundaryColumn(x, z, bounds)) continue;
      for (let y = base; y <= top; y += 1) cells.push({ x, y, z });
    }
  }
  return cells;
}

// 目标格是否正被角色自己占着（脚或头所在格）。
function occupies(selfPos, cell) {
  if (!selfPos) return false;
  return Math.floor(selfPos.x) === cell.x
    && Math.floor(selfPos.z) === cell.z
    && (cell.y === Math.floor(selfPos.y) || cell.y === Math.floor(selfPos.y) + 1);
}

// 方案报价：gravel（砂砾/沙子 + 普通方块，优先）→ sponge（海绵 + 围堰/回填）→ hand（纯手填，水深均 ≤ 4）。
// extras.dikeNeed：外围围堤需放的普通方块数（永久留在边界列）；extras.plugNeed：目标面以上内部水源要临时堵住的方块数（抽干后挖回）。
function buildOptions(survey, stats, ordinaryAccepts, gravelAccepts = GRAVEL_CANDIDATES, extras = {}) {
  const fillCount = survey.fill.length;
  const dikeNeed = Math.max(0, Math.ceil(Number(extras.dikeNeed) || 0));
  const plugNeed = Math.max(0, Math.ceil(Number(extras.plugNeed) || 0));
  const handNeed = stats.hand + fillCount + dikeNeed + plugNeed;
  const gravelNeed = stats.deep;
  const spongeNeed = stats.total > 0 ? Math.max(1, Math.ceil(stats.total / 45)) : 0;
  const spongeOrdinaryNeed = fillCount + stats.below_w + dikeNeed;
  const ordinaryNeed = (count) => (count > 0
    ? [{ item: ordinaryAccepts[0], accepts: ordinaryAccepts, count }]
    : []);
  return [
    {
      id: 'gravel',
      label: '砂砾/沙子填深水 + 普通方块手填（优先）',
      needs: [
        ...(gravelNeed > 0 ? [{ item: gravelAccepts[0], accepts: gravelAccepts, count: gravelNeed }] : []),
        ...ordinaryNeed(handNeed),
      ],
    },
    {
      id: 'sponge',
      label: '海绵吸水 + 围堰/回填',
      needs: [
        ...(spongeNeed > 0 ? [{ item: 'sponge', accepts: ['sponge'], count: spongeNeed }] : []),
        ...ordinaryNeed(spongeOrdinaryNeed),
      ],
      note: '海绵数量为估算（每块最多吸 65 格，按 45 格估）；湿海绵可用共享 smelt 能力烘干',
    },
    {
      id: 'hand',
      label: '普通方块手填（水深均不超过 4）',
      applicable: stats.max_depth <= 4,
      ...(stats.max_depth > 4 ? { note: `存在深度 ${stats.max_depth} 的水，手够不到底` } : {}),
      needs: ordinaryNeed(handNeed),
    },
  ];
}

function registerTerrainFlatten(registry) {
  return registry.define({
    name: 'terrain.flatten',
    version: 2,
    title: '整平区域（按层挖高、排水、填低并复核）',
    params: {
      region: 'region_id',
      height: 'int?',
      fill: 'block_id?',
      option: 'enum:auto|gravel|sponge|hand?',
      dry_run: 'bool?',
    },
    validate: validateFlatten,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 600000,
    requires: ['move', 'inspect', 'dig', 'place', 'select_tool', 'collect', 'equip', 'inventory'],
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
      const width = bounds.maxX - bounds.minX + 1;
      const length = bounds.maxZ - bounds.minZ + 1;
      if (width > MAX_REGION_SPAN || length > MAX_REGION_SPAN) {
        return {
          status: 'blocked',
          reason: 'region_too_large',
          data: { region: region.id, width, length, max: MAX_REGION_SPAN },
        };
      }

      const state = ctx.shared;
      if (!state.placed) state.placed = { gravel: 0, hand: 0, sponge: 0 };
      if (!Array.isArray(state.pendingDrops)) state.pendingDrops = [];
      if (!state.phase) state.phase = 'survey';
      if (!Number.isInteger(state.cut)) state.cut = 0;
      if (!Number.isInteger(state.filled)) state.filled = 0;
      if (!Number.isInteger(state.drained)) state.drained = 0;
      if (!Number.isInteger(state.wet_sponge)) state.wet_sponge = 0;
      if (!Number.isInteger(state.dikePlaced)) state.dikePlaced = 0;
      if (!Number.isInteger(state.treesCut)) state.treesCut = 0;
      if (!Array.isArray(state.plugs)) state.plugs = [];
      if (!Number.isInteger(state.flowWaits)) state.flowWaits = 0;
      if (!Number.isInteger(state.actionsSinceRefresh)) state.actionsSinceRefresh = 0;
      // 每次进入 run() 都先整区重新观察：grid 是本次尝试新建的空表，而 ctx.shared 跨尝试保留
      // （抢占暂停后恢复/重启步时 phase 与计数沿用），不重新 inspect 会把整个世界当成空气。
      state.stale = true;

      const box = { min: { x: bounds.minX, y: bounds.minY, z: bounds.minZ }, max: { x: bounds.maxX, y: bounds.maxY, z: bounds.maxZ } };
      const grid = createGrid(bounds);

      const dataOf = () => ({
        region: region.id,
        walking_y: Number.isInteger(state.walkingY) ? state.walkingY : null,
        option: state.option || null,
        phase: state.phase,
        cut: state.cut,
        filled: state.filled,
        drained: state.drained,
        placed: { ...state.placed },
        wet_sponge: state.wet_sponge,
        ...(state.dike ? { dike: { top: state.dike.top, placed: state.dikePlaced || 0 } } : {}),
      });
      const withData = (failed, extra) => ({
        ...failed,
        data: { ...dataOf(), ...(extra || {}), ...(failed.data || {}) },
      });
      // 缺料请求：所有 missing_materials 结果都带 material_request（items + summary + 可选报价），
      // 供外部采集脚本（GET /tasks/needs）或聊天播报（summary）消费，不再出现“只报 blocked 不说缺什么”。
      const missingItemsOf = (opt) => (opt && Array.isArray(opt.needs)
        ? opt.needs
          .filter((n) => n.shortfall > 0)
          .map(({ item, accepts, need, have, shortfall }) => ({
            item,
            ...(accepts ? { accepts } : {}),
            need,
            have,
            shortfall,
          }))
        : []);
      const needReq = (missing, extra = {}) => createMaterialRequest({
        task: 'terrain.flatten',
        region: region.id,
        option: extra.option !== undefined ? extra.option : state.option,
        missing,
        ...(extra.options
          ? {
              options: extra.options,
              recommended: extra.recommended,
              closest: extra.closest,
              quote_text: extra.quote_text,
            }
          : {}),
        ...(extra.detail ? { detail: extra.detail } : {}),
      });

      const refresh = async () => {
        const res = await inspectBox(ctx, box, { attempts: 5, intervalMs: 250 });
        if (!res.ok) return res.result;
        grid.applyInspection(res.inspected);
        state.actionsSinceRefresh = 0;
        state.stale = false;
        return null;
      };
      const refreshColumn = async (x, z) => {
        const res = await inspectBox(ctx, { min: { x, y: bounds.minY, z }, max: { x, y: bounds.maxY, z } }, { attempts: 3, intervalMs: 150 });
        if (!res.ok) return res.result;
        grid.applyInspection(res.inspected);
        return null;
      };
      const refreshCube = async (center, radius) => {
        const cube = {
          min: { x: Math.max(bounds.minX, center.x - radius), y: Math.max(bounds.minY, center.y - radius), z: Math.max(bounds.minZ, center.z - radius) },
          max: { x: Math.min(bounds.maxX, center.x + radius), y: Math.min(bounds.maxY, center.y + radius), z: Math.min(bounds.maxZ, center.z + radius) },
        };
        const res = await inspectBox(ctx, cube, { attempts: 3, intervalMs: 150 });
        if (!res.ok) return res.result;
        grid.applyInspection(res.inspected);
        return null;
      };

      // 围堤相关判定：边界列 [base, top] 是围堤格（保留实心、不挖）；目标面以上内部水源需要临时堵块。
      const isDikePos = (pos) => Boolean(state.dike)
        && isBoundaryColumn(pos.x, pos.z, bounds)
        && pos.y >= state.dike.base
        && pos.y <= state.dike.top;
      const cutOf = (survey) => (state.dike ? survey.cut.filter((c) => !isDikePos(c)) : survey.cut);
      const ringNeedOf = () => {
        if (!state.dike) return { need: 0, cells: [] };
        const cells = dikeRingCells(bounds, state.dike.base, state.dike.top);
        const pending = cells.filter((c) => cellInfo(grid, c.x, c.y, c.z) !== 'solid');
        return { need: pending.length, cells };
      };
      const plugNeedOf = (survey, W) => survey.waterCells
        .filter((c) => c.y >= W && c.source && !isBoundaryColumn(c.x, c.z, bounds)).length;
      // 围堤放置站位：目标周围 2 格内能站（脚底实心、脚可踩水、头可通行）且举眼够得着目标的落脚点。
      const placeStandSpot = (target, selfPos, W) => {
        let best = null;
        for (let dx = -2; dx <= 2; dx += 1) {
          for (let dz = -2; dz <= 2; dz += 1) {
            if (dx === 0 && dz === 0) continue;
            const px = target.x + dx;
            const pz = target.z + dz;
            if (px < bounds.minX || px > bounds.maxX || pz < bounds.minZ || pz > bounds.maxZ) continue;
            for (const feetY of [W, W + 1]) {
              if (selfPos && Math.floor(selfPos.x) === px && Math.floor(selfPos.z) === pz && Math.floor(selfPos.y) === feetY) continue;
              if (cellInfo(grid, px, feetY - 1, pz) !== 'solid') continue;
              const feet = cellInfo(grid, px, feetY, pz);
              if (feet !== 'passable' && feet !== 'water') continue;
              if (cellInfo(grid, px, feetY + 1, pz) !== 'passable') continue;
              if (px === target.x && pz === target.z && (target.y === feetY || target.y === feetY + 1)) continue;
              const spotEye = { x: px + 0.5, y: feetY + EYE_HEIGHT, z: pz + 0.5 };
              if (eyeDistance(spotEye, target) > REACH - 0.6) continue;
              const dist = selfPos ? Math.hypot(px + 0.5 - selfPos.x, feetY - selfPos.y, pz + 0.5 - selfPos.z) : 0;
              if (!best || dist < best.dist) best = { x: px, y: feetY, z: pz, dist };
            }
          }
        }
        return best ? { x: best.x, y: best.y, z: best.z } : null;
      };
      // 砍树站位：目标周围 2 格内能站且举眼够得着目标的落脚点（地面方块顶、浅水底、堤块顶）。
      const treeStandSpot = (target, selfPos, W) => {
        let best = null;
        for (let dx = -2; dx <= 2; dx += 1) {
          for (let dz = -2; dz <= 2; dz += 1) {
            if (dx === 0 && dz === 0) continue;
            const px = target.x + dx;
            const pz = target.z + dz;
            if (px < bounds.minX || px > bounds.maxX || pz < bounds.minZ || pz > bounds.maxZ) continue;
            for (const feetY of [W, W + 1]) {
              // 已经站着的格不作为“要走过去”的站位，避免原地来回重试
              if (selfPos && Math.floor(selfPos.x) === px && Math.floor(selfPos.z) === pz && Math.floor(selfPos.y) === feetY) continue;
              const floor = cellInfo(grid, px, feetY - 1, pz);
              const feet = cellInfo(grid, px, feetY, pz);
              const head = cellInfo(grid, px, feetY + 1, pz);
              if (floor !== 'solid') continue;
              if (feet !== 'passable' && feet !== 'water') continue;
              if (head !== 'passable') continue;
              if (px === target.x && pz === target.z && (target.y === feetY || target.y === feetY + 1)) continue;
              const spotEye = { x: px + 0.5, y: feetY + EYE_HEIGHT, z: pz + 0.5 };
              if (eyeDistance(spotEye, target) > DIG_EYE_REACH) continue;
              const dist = selfPos ? Math.hypot(px + 0.5 - selfPos.x, feetY - selfPos.y, pz + 0.5 - selfPos.z) : 0;
              if (!best || dist < best.dist) best = { x: px, y: feetY, z: pz, dist };
            }
          }
        }
        return best ? { x: best.x, y: best.y, z: best.z } : null;
      };

      const stockDelta = (inventory) => {
        const after = inventoryMap(inventory);
        const before = state.stockBefore || {};
        const names = new Set([...Object.keys(before), ...after.keys()]);
        const out = {};
        for (const name of names) {
          const b = before[name] || 0;
          const a = after.get(name) || 0;
          if (a !== b) out[name] = a - b;
        }
        return out;
      };

      const collectBatch = async () => {
        const drops = state.pendingDrops.splice(0);
        if (drops.length === 0) return;
        const cx = Math.round(drops.reduce((sum, d) => sum + d.x, 0) / drops.length);
        const cy = Math.round(drops.reduce((sum, d) => sum + d.y, 0) / drops.length);
        const cz = Math.round(drops.reduce((sum, d) => sum + d.z, 0) / drops.length);
        try {
          await ctx.act('collect', { x: cx, y: cy, z: cz, radius: 5, count: 24, timeout_ms: 4000 });
        } catch (err) {
          // 普通掉落物捡不到不阻塞任务；只有取消/抢占才向上抛（timeout 也算捡不到）。
          if (err && (err.code === 'cancelled' || err.code === 'preempted')) throw err;
          state.collect_errors = (state.collect_errors || 0) + 1;
        }
      };

      const equipItem = async (item) => {
        try {
          const eq = await ctx.act('equip', { item, destination: 'hand' });
          const held = eq && eq.state && eq.state.equipped && eq.state.equipped.name ? eq.state.equipped.name : item;
          state.held = bare(held);
          if (state.held !== bare(item)) {
            return withData({ status: 'blocked', reason: 'wrong_item', data: { item, held: state.held } });
          }
          return null;
        } catch (err) {
          if (err && isAbortCode(err.code)) throw err;
          if (err && err.code === 'item_not_found') {
            const missing = [{ item, need: 1, have: 0, shortfall: 1 }];
            return withData({
              status: 'blocked',
              reason: 'missing_materials',
              data: { option: state.option, item, missing, material_request: needReq(missing, { detail: `equip ${item}` }) },
            });
          }
          if (err && ['out_of_scope', 'protected_block', 'block_not_allowed', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
            return withData({ status: 'blocked', reason: err.code, data: { item } });
          }
          throw err;
        }
      };

      // 挖一格：够不到就先走到作业位；每格核对成功后更新快照与计数。
      const digTarget = async (target, obs, guard, opts = {}) => {
        const pos = { x: target.x, y: target.y, z: target.z };
        const key = blockKey(pos);
        const countCut = opts.countCut !== false;
        const current = cellInfo(grid, pos.x, pos.y, pos.z);
        if (current === 'passable') {
          return { done: true, skipped: true };
        }
        const selfPos = observedPosition(obs);
        // 正站在待挖方块上（它是脚底支撑）时绝不能原地挖，否则会掉进下面的水洞/坑里；先让开。
        const standingOn = Boolean(selfPos)
          && Math.floor(selfPos.x) === pos.x
          && Math.floor(selfPos.z) === pos.z
          && Math.floor(selfPos.y) - 1 === pos.y;
        // 触及：脚底或眼睛到方块中心任一在挖掘距离内（树冠等高处举眼可挖）。
        const inReach = Boolean(selfPos)
          && (footDistance(selfPos, pos) <= DIG_REACH || eyeDistance(eyeOf(selfPos), pos) <= DIG_EYE_REACH);
        if (!selfPos || standingOn || !inReach) {
          const pose = findDigPose(grid, bounds, pos, selfPos)
            || (selfPos ? findReachPose(grid, bounds, pos, selfPos) : null);
          if (!pose) {
            return { blocked: withData({ status: 'blocked', reason: 'no_work_pose', data: { at: pos } }) };
          }
          const poseTarget = { x: pose.x + 0.5, y: pose.y, z: pose.z + 0.5 };
          const moved = await approachTarget(ctx, poseTarget, {
            range: 0, timeoutMs: moveTimeoutFor(selfPos, poseTarget), reachDistance: 1.5, extra: dataOf(), avoidWater: true,
          });
          if (moved) {
            return {
              blocked: withData(moved, {
                at: pos,
                pose,
                self: selfPos ? { x: selfPos.x, y: selfPos.y, z: selfPos.z } : null,
                ...(moved.data && moved.data.detail ? { detail: moved.data.detail } : {}),
              }),
            };
          }
          return { moved: true };
        }
        const name = bare((grid.blockAt(pos) || {}).name || '');
        ctx.progress({ step: 'intent', action: 'dig', at: pos, block: name || null, cut: state.cut, phase: state.phase });
        try {
          await ctx.act('select_tool', pos);
          await ctx.act('dig', pos);
        } catch (err) {
          if (err && isAbortCode(err.code)) throw err;
          const code = err && err.code;
          if (code === 'block_missing') {
            state.stale = true;
            guard.checkpoint(`gone:${key}:${state.cut}`);
            return { done: true, skipped: true };
          }
          if (code === 'out_of_range') {
            state.stale = true;
            guard.checkpoint(`oor:${key}:${state.cut}`);
            return { done: true, skipped: true };
          }
          if (code === 'no_tool') {
            return {
              blocked: withData({
                status: 'blocked',
                reason: 'no_tool',
                data: { ...dataOf(), at: pos, block: name, required: (err.detail && err.detail.required) || null },
              }),
            };
          }
          if (['out_of_scope', 'protected_block', 'block_not_allowed', 'capability_unavailable'].includes(code)) {
            return { blocked: withData({ status: 'blocked', reason: code, data: { at: pos } }) };
          }
          throw err;
        }
        grid.set(pos, 'air');
        state.held = null;
        if (target.waterlogged) state.stale = true; // 挖开含水方块会放水，下一轮先整区重查
        // 挖开紧邻水的方块可能让水流入坑里（沼泽/水边），下一轮先整区重查再决定继续挖还是排水。
        if (!state.stale) {
          for (const [, dx, dy, dz] of NEIGHBOR_FACES) {
            if (cellInfo(grid, pos.x + dx, pos.y + dy, pos.z + dz) === 'water') {
              state.stale = true;
              break;
            }
          }
        }
        if (countCut) state.cut += 1;
        state.actionsSinceRefresh += 1;
        state.pendingDrops.push(pos);
        ctx.progress({ step: 'cut', at: pos, block: name || null, cut: state.cut, phase: state.phase });
        guard.checkpoint(`cut:${key}:${state.cut}:${state.filled}:${state.drained}`);
        return { done: true };
      };

      // 单格放方块（排水/围堰/填低共用）：先够着放，够不着就走到放置站位。
      const placeCell = async (cell, faces, item, obs, guard, opts = {}) => {
        const selfPos = observedPosition(obs);
        const eye = eyeOf(selfPos);
        const ordered = sortFacesByEye(faces, eye);
        const best = ordered[0];
        if (!eye || eyeDistance(eye, best.support) > REACH) {
          const pose = findPlacePose(grid, bounds, cell, selfPos, state.walkingY);
          if (!pose) return { blocked: withData({ status: 'blocked', reason: 'no_work_pose', data: { at: cell } }) };
          const poseTarget = { x: pose.x + 0.5, y: pose.y, z: pose.z + 0.5 };
          const moved = await approachTarget(ctx, poseTarget, {
            range: 0, timeoutMs: moveTimeoutFor(selfPos, poseTarget), reachDistance: 1.5, extra: dataOf(), avoidWater: true,
          });
          if (moved) return { blocked: withData(moved, { at: cell, spot: poseTarget, self: selfPos ? { x: selfPos.x, y: selfPos.y, z: selfPos.z } : null }) };
          guard.checkpoint(`pose:${blockKey(cell)}:${state.drained}:${state.filled}:${state.placed.gravel}:${state.placed.hand}:${state.placed.sponge}`);
          return { moved: true };
        }
        if (state.held !== item) {
          const eq = await equipItem(item);
          if (eq) return { blocked: eq };
        }
        ctx.progress({
          step: 'intent', action: 'place', at: cell, block: item,
          mode: opts.mode || 'hand', drained: state.drained, filled: state.filled,
        });
        try {
          const res = await ctx.act('place', {
            x: cell.x, y: cell.y, z: cell.z,
            against: ordered.map((f) => f.face),
            allow_fluid: true,
            item,
          });
          return { placed: res };
        } catch (err) {
          if (err && isAbortCode(err.code)) throw err;
          const code = err && err.code;
          if (code === 'target_occupied' || code === 'block_missing') {
            state.stale = true;
            guard.checkpoint(`stale:${code}:${state.drained}:${state.filled}`);
            return { done: true, skipped: true };
          }
          if (code === 'wrong_item' || code === 'no_held_item') {
            state.held = null;
            guard.checkpoint(`rehold:${state.drained}:${state.filled}:${state.cut}`);
            return { done: true, skipped: true };
          }
          if (code === 'invalid_support' || code === 'out_of_range') {
            state.stale = true;
            guard.checkpoint(`retry:${code}:${blockKey(cell)}:${state.drained}:${state.filled}`);
            return { done: true, skipped: true };
          }
          if (code === 'item_not_found') {
            state.held = null;
            const missing = [{ item: item || 'dirt', need: 1, have: 0, shortfall: 1 }];
            return {
              blocked: withData({
                status: 'blocked',
                reason: 'missing_materials',
                data: { option: state.option, item, missing, material_request: needReq(missing, { detail: `place ${item || 'block'}` }) },
              }),
            };
          }
          if (['out_of_scope', 'protected_block', 'block_not_allowed', 'capability_unavailable', 'verification_failed'].includes(code)) {
            return {
              blocked: withData({
                status: 'blocked',
                reason: code,
                data: { at: cell, ...(err && err.detail ? { detail: err.detail } : {}) },
              }),
            };
          }
          throw err;
        }
      };

      // 用普通方块/重力方块把水填实（围堰与填水同一流程）。
      // 重力方块：放在水柱最上层，落到底部；普通方块：浅水从底往上，深水/围堰从上往下（靠侧壁或上方方块）。
      // 基准面以上的水（挖开含水方块放出的地表水）不逐格填，只堵住水源格，流水会自行退去。
      const drainBlocks = async (survey, stats, obs, guard) => {
        const W = state.walkingY;
        const selfPos = observedPosition(obs);
        const eye = eyeOf(selfPos);
        const aboveCells = survey.waterCells.filter((c) => c.y >= W);
        if (aboveCells.length > 0) {
          const sources = aboveCells.filter((c) => c.source);
          // 开放水域（多个水源且贴到区域边界）：堵不住，外面会一直流进来。
          if (sources.length > 1 && sources.some((c) => isBoundaryColumn(c.x, c.z, bounds))) {
            return withData({
              status: 'blocked',
              reason: 'water_above_plane',
              data: {
                option: state.option,
                water: stats,
                detail: 'open water at or above the walking plane touches the region boundary; raise height so water lies below the plane',
              },
            });
          }
          if (sources.length > 0) {
            let unreachable = null;
            for (const source of sources) {
              const target = { x: source.x, y: source.y, z: source.z };
              if (occupies(selfPos, target)) {
                // 自己正站在水源格里（例如捡掉落物走进来）：先挪到旁边干燥站位，下一轮再堵。
                const pose = findPlacePose(grid, bounds, target, selfPos, W);
                const standingHere = Boolean(selfPos) && pose
                  && Math.floor(selfPos.x) === pose.x
                  && Math.floor(selfPos.z) === pose.z
                  && Math.floor(selfPos.y) === pose.y;
                if (pose && !standingHere) {
                  const awayTarget = { x: pose.x + 0.5, y: pose.y, z: pose.z + 0.5 };
                  const moved = await approachTarget(ctx, awayTarget, {
                    range: 0, timeoutMs: moveTimeoutFor(selfPos, awayTarget), reachDistance: 1.5, extra: dataOf(), avoidWater: true,
                  });
                  if (moved) return moved;
                  return undefined;
                }
                continue;
              }
              const faces = solidNeighborFaces(grid, target);
              if (faces.length === 0) continue;
              const item = pickItem(obs.inventory, state.ordinaryAccepts, state.fixedFill);
              if (!item || inventoryCount(obs.inventory, item) <= 0) {
                const have = item ? inventoryCount(obs.inventory, item) : 0;
                const need = Math.max(1, survey.waterCells.filter((c) => c.y < W).length);
                const missing = [{ item: item || 'dirt', need, have, shortfall: Math.max(1, need - have) }];
                return withData({
                  status: 'blocked',
                  reason: 'missing_materials',
                  data: {
                    option: state.option,
                    water: stats,
                    missing,
                    material_request: needReq(missing, { detail: 'hand-fill remaining water cells' }),
                  },
                });
              }
              const ordered = sortFacesByEye(faces, eye);
              let reachable = Boolean(eye) && eyeDistance(eye, ordered[0].support) <= REACH;
              if (!reachable) {
                const pose = findPlacePose(grid, bounds, target, selfPos, W);
                if (pose) {
                  const poseEye = { x: pose.x + 0.5, y: pose.y + EYE_HEIGHT, z: pose.z + 0.5 };
                  reachable = eyeDistance(poseEye, sortFacesByEye(faces, poseEye)[0].support) <= REACH;
                }
              }
              if (!reachable) {
                unreachable = target;
                continue;
              }
              const outcome = await placeCell(target, faces, item, obs, guard, { mode: 'plug' });
              if (outcome.blocked) return outcome.blocked;
              if (outcome.moved || outcome.skipped) return undefined;
              grid.set(target, item);
              state.plugs.push(target);
              state.placed.hand += 1;
              state.drained += 1;
              state.actionsSinceRefresh += 1;
              state.flowWaits = 0;
              ctx.progress({
                step: 'drained', at: target, block: item, mode: 'plug', drained: state.drained,
              });
              guard.checkpoint(`plug:${blockKey(target)}:${state.drained}:${state.placed.hand}`);
              // 等流水退去后整区重查，再决定挖回堵块/排下面的水。
              await sleepAbortable(ctx, 400);
              const failed = await refresh();
              if (failed) return withData(failed);
              return undefined;
            }
            if (unreachable) {
              return withData({
                status: 'blocked',
                reason: 'no_work_pose',
                data: { at: unreachable, detail: 'water source above walking plane is unreachable' },
              });
            }
          }
          // 没有水源格（都是流水）：等它退去；若同时还有基准面以下的水，先排下面的。
          if (state.flowWaits < 5) {
            state.flowWaits += 1;
            await sleepAbortable(ctx, 400);
            const failed = await refresh();
            if (failed) return withData(failed);
            return undefined;
          }
        } else {
          state.flowWaits = 0;
        }
        const runs = survey.waterRuns
          .filter((r) => (r.belowW || 0) > 0)
          .sort((a, b) => (b.depth - a.depth) || (a.x - b.x) || (a.z - b.z));
        for (const run of runs) {
          const belowDepth = run.belowW;
          const topBelow = run.top - run.aboveW;
          const useGravity = state.option === 'gravel' && belowDepth > 4;
          const targets = [];
          if (useGravity) {
            targets.push({ target: { x: run.x, y: topBelow, z: run.z }, useGravity: true });
          } else {
            if (belowDepth <= 4) targets.push({ target: { x: run.x, y: run.bottom, z: run.z }, useGravity: false });
            targets.push({ target: { x: run.x, y: topBelow, z: run.z }, useGravity: false });
          }
          for (const candidate of targets) {
            const { target, useGravity: gravity } = candidate;
            if (occupies(selfPos, target)) continue;
            const faces = solidNeighborFaces(grid, target);
            if (faces.length === 0) continue;
            const item = gravity
              ? pickItem(obs.inventory, state.gravelAccepts || GRAVEL_CANDIDATES, state.fixedGravel)
              : pickItem(obs.inventory, state.ordinaryAccepts, state.fixedFill);
            if (!item || inventoryCount(obs.inventory, item) <= 0) {
              const have = item ? inventoryCount(obs.inventory, item) : 0;
              const need = Math.max(1, gravity ? (stats.deep || 0) : (stats.hand || 0));
              const missing = [{ item: item || (gravity ? 'gravel' : 'dirt'), need, have, shortfall: Math.max(1, need - have) }];
              return withData({
                status: 'blocked',
                reason: 'missing_materials',
                data: {
                  option: state.option,
                  water: stats,
                  missing,
                  material_request: needReq(missing, { detail: gravity ? 'gravel-fill deep water cells' : 'hand-fill remaining water cells' }),
                },
              });
            }
            const ordered = sortFacesByEye(faces, eye);
            let reachable = Boolean(eye) && eyeDistance(eye, ordered[0].support) <= REACH;
            let pose = null;
            if (!reachable) {
              pose = findPlacePose(grid, bounds, target, selfPos, state.walkingY);
              if (pose) {
                const poseEye = { x: pose.x + 0.5, y: pose.y + EYE_HEIGHT, z: pose.z + 0.5 };
                const poseFaces = sortFacesByEye(faces, poseEye);
                reachable = eyeDistance(poseEye, poseFaces[0].support) <= REACH;
              }
            }
            if (!reachable) continue;
            const outcome = await placeCell(target, faces, item, obs, guard, { mode: gravity ? 'gravity' : 'hand' });
            if (outcome.blocked) return outcome.blocked;
            if (outcome.moved || outcome.skipped) return undefined;
            if (gravity) {
              // 重力方块入水后要等服务端下沉与客户端世界同步；每次等待后重查该列，直到水柱底被填实（最多 4 次）。
              let settled = false;
              for (let attempt = 0; attempt < 4; attempt += 1) {
                await sleepAbortable(ctx, 200);
                const failed = await refreshColumn(run.x, run.z);
                if (failed) return withData(failed);
                if (cellInfo(grid, run.x, run.bottom, run.z) === 'solid') {
                  settled = true;
                  break;
                }
              }
              if (!settled) state.stale = true;
              state.placed.gravel += 1;
            } else {
              grid.set(target, item);
              state.placed.hand += 1;
            }
            state.drained += 1;
            state.actionsSinceRefresh += 1;
            ctx.progress({
              step: 'drained', at: target, block: item,
              mode: gravity ? 'gravity' : 'hand', drained: state.drained,
            });
            guard.checkpoint(`drain:${blockKey(target)}:${state.drained}:${state.placed.gravel}:${state.placed.hand}`);
            return undefined;
          }
        }
        if (aboveCells.length > 0) {
          return withData({
            status: 'blocked',
            reason: 'water_inflow',
            data: {
              option: state.option,
              water: stats,
              detail: 'water above the walking plane has no source inside the region (inflow from outside)',
            },
          });
        }
        return withData({
          status: 'blocked',
          reason: 'no_support_for_fill',
          data: { option: state.option, water: stats, remaining_runs: runs.length },
        });
      };

      // 海绵必须捡回：挖回后立刻拾取并核对背包数量，最多重试 3 次；仍没捡到就 blocked，绝不留在地上。
      const collectSponge = async (itemName, target) => {
        const beforeRes = await ctx.act('inventory');
        const beforeCount = inventoryCount(beforeRes && beforeRes.state, itemName);
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            await ctx.act('collect', { x: target.x, y: target.y, z: target.z, radius: 5, count: 8, timeout_ms: 8000 });
          } catch (err) {
            // 海绵捡取超时/失败要重试（下面核对背包）；只有取消/抢占才向上抛。
            if (err && (err.code === 'cancelled' || err.code === 'preempted')) throw err;
            state.collect_errors = (state.collect_errors || 0) + 1;
          }
          const afterRes = await ctx.act('inventory');
          const afterInv = afterRes && afterRes.state;
          if (inventoryCount(afterInv, itemName) > beforeCount) {
            state.pendingDrops = state.pendingDrops.filter((d) => !(d.x === target.x && d.y === target.y && d.z === target.z));
            return null;
          }
          await sleepAbortable(ctx, 200);
        }
        return withData({
          status: 'blocked',
          reason: 'sponge_not_collected',
          data: { ...dataOf(), at: target, item: itemName },
        });
      };

      // 把放置过的海绵挖回来（吸收成功的变湿海绵；没吸到水的还是干海绵）。
      const digBackSponge = async (obs, guard) => {
        const target = state.spongeToDig;
        const name = bare((grid.blockAt(target) || {}).name || '');
        if (name === 'air') {
          state.spongeToDig = null;
          return undefined;
        }
        const back = await digTarget(target, obs, guard, { countCut: false });
        if (back.blocked) return back.blocked;
        if (back.moved) return undefined;
        state.spongeToDig = null;
        if (name === 'wet_sponge') {
          state.wet_sponge += 1;
          state.drained += Math.max(1, state.spongeAbsorbed || 0);
          ctx.progress({
            step: 'drained', at: target, block: 'wet_sponge', mode: 'sponge',
            absorbed: state.spongeAbsorbed || 0, drained: state.drained,
          });
          guard.checkpoint(`sponge_dig:${blockKey(target)}:${state.drained}:${state.wet_sponge}:${state.placed.sponge}`);
        } else {
          state.placed.sponge = Math.max(0, state.placed.sponge - 1);
          guard.checkpoint(`sponge_back:${blockKey(target)}:${state.placed.sponge}:${state.drained}`);
        }
        state.spongeAbsorbed = 0;
        const missing = await collectSponge(name === 'wet_sponge' ? 'wet_sponge' : 'sponge', target);
        if (missing) return missing;
        return undefined;
      };

      const drainSponge = async (survey, stats, obs, guard) => {
        if (state.spongeToDig) return digBackSponge(obs, guard);
        // 开放水域（水贴到授权区边界）：先用普通方块把边界列的水封住（围堰 = 填水同一流程）。
        if (stats.boundary) {
          const boundarySurvey = {
            ...survey,
            waterRuns: survey.waterRuns.filter((r) => isBoundaryColumn(r.x, r.z, bounds)),
            waterCells: survey.waterCells.filter((c) => isBoundaryColumn(c.x, c.z, bounds)),
          };
          if (boundarySurvey.waterRuns.length > 0) {
            return drainBlocks(boundarySurvey, waterStats(boundarySurvey, bounds), obs, guard);
          }
        }
        const selfPos = observedPosition(obs);
        const eye = eyeOf(selfPos);
        if (state.held !== 'sponge' && inventoryCount(obs.inventory, 'sponge') <= 0) {
          const needSponge = Math.max(1, Math.ceil(stats.total / 45));
          const missing = [{ item: 'sponge', need: needSponge, have: 0, shortfall: needSponge }];
          return withData({
            status: 'blocked',
            reason: 'missing_materials',
            data: { option: 'sponge', water: stats, missing, material_request: needReq(missing, { detail: 'sponge drain' }) },
          });
        }
        const runs = survey.waterRuns.slice().sort((a, b) => (b.depth - a.depth) || (a.x - b.x) || (a.z - b.z));
        let chosen = null;
        for (const run of runs) {
          const target = { x: run.x, y: run.top, z: run.z };
          if (occupies(selfPos, target)) continue;
          const faces = solidNeighborFaces(grid, target);
          if (faces.length === 0) continue;
          const ordered = sortFacesByEye(faces, eye);
          let reachable = Boolean(eye) && eyeDistance(eye, ordered[0].support) <= REACH;
          if (!reachable) {
            const pose = findPlacePose(grid, bounds, target, selfPos, state.walkingY);
            if (pose) {
              const poseEye = { x: pose.x + 0.5, y: pose.y + EYE_HEIGHT, z: pose.z + 0.5 };
              reachable = eyeDistance(poseEye, sortFacesByEye(faces, poseEye)[0].support) <= REACH;
            }
          }
          if (!reachable) continue;
          chosen = { run, target, faces };
          break;
        }
        if (!chosen) {
          return withData({ status: 'blocked', reason: 'no_support_for_fill', data: { option: 'sponge', water: stats, remaining_runs: runs.length } });
        }
        const { target, faces } = chosen;
        const before = survey.waterCells
          .filter((c) => Math.max(Math.abs(c.x - target.x), Math.abs(c.y - target.y), Math.abs(c.z - target.z)) <= 6)
          .length;
        const outcome = await placeCell(target, faces, 'sponge', obs, guard, { mode: 'sponge' });
        if (outcome.blocked) return outcome.blocked;
        if (outcome.moved || outcome.skipped) return undefined;
        state.placed.sponge += 1;
        state.actionsSinceRefresh += 1;
        await sleepAbortable(ctx, 150);
        const failed = await refreshCube(target, 6);
        if (failed) return withData(failed);
        let remaining = 0;
        for (let x = target.x - 6; x <= target.x + 6; x += 1) {
          for (let z = target.z - 6; z <= target.z + 6; z += 1) {
            for (let y = target.y - 6; y <= target.y + 6; y += 1) {
              if (x < bounds.minX || x > bounds.maxX || z < bounds.minZ || z > bounds.maxZ || y < bounds.minY || y > bounds.maxY) continue;
              if (cellInfo(grid, x, y, z) === 'water') remaining += 1;
            }
          }
        }
        state.spongeAbsorbed = Math.max(0, before - remaining);
        state.spongeToDig = target;
        guard.checkpoint(`sponge_place:${blockKey(target)}:${state.placed.sponge}:${state.spongeAbsorbed}:${state.drained}`);
        return undefined;
      };

      // 挖回堵水用的临时方块（不计入 cut，并立刻捡回材料）。
      const digPlug = async (obs, guard) => {
        const target = state.plugs[0];
        const current = cellInfo(grid, target.x, target.y, target.z);
        if (current === 'passable') {
          state.plugs.shift();
          return undefined;
        }
        const res = await digTarget(target, obs, guard, { countCut: false });
        if (res.blocked) return res.blocked;
        if (res.moved) return undefined;
        if (res.done) {
          state.plugs.shift();
          await collectBatch();
          guard.checkpoint(`unplug:${blockKey(target)}:${state.drained}:${state.placed.hand}:${state.plugs.length}`);
        }
        return undefined;
      };

      // 围堤模式的复核：内部列按常规整平（脚底实心、W..W+2 可通行）；
      // 边界列是保留的堤身：W..dikeTop 实心、dikeTop+1..dikeTop+2 可通行。
      const verifyDikeArea = (W) => {
        const dike = state.dike;
        const mismatches = [];
        let inspected = 0;
        let verified = 0;
        for (let z = bounds.minZ; z <= bounds.maxZ; z += 1) {
          for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
            inspected += 1;
            const ring = isBoundaryColumn(x, z, bounds);
            const top = ring ? dike.top : W - 1;
            let ok = cellInfo(grid, x, W - 1, z) === 'solid';
            for (let y = W; y <= top && ok; y += 1) {
              if (cellInfo(grid, x, y, z) !== 'solid') ok = false;
            }
            for (let y = Math.max(W, top + 1); y <= (ring ? top + 2 : W + 2) && ok; y += 1) {
              if (cellInfo(grid, x, y, z) !== 'passable') ok = false;
            }
            if (ok) verified += 1;
            else if (mismatches.length < 64) mismatches.push({ position: { x, y: W, z }, column: { x, z }, ring });
          }
        }
        return {
          ok: mismatches.length === 0,
          data: { bounds, walkingY: W, inspected, verified, mismatches },
        };
      };

      const phaseDrain = async (survey, stats, obs, guard) => {
        const ordinaryAccepts = state.ordinaryAccepts || ORDINARY_CANDIDATES;
        const W = state.walkingY;
        const extras = { dikeNeed: ringNeedOf().need, plugNeed: plugNeedOf(survey, W) };
        const quoted = quoteOptions(
          buildOptions(survey, stats, ordinaryAccepts, state.gravelAccepts || GRAVEL_CANDIDATES, extras),
          obs.inventory,
        );
        const option = quoted.options.find((o) => o.id === state.option);
        if (option && option.applicable === false) {
          return withData({
            status: 'blocked',
            reason: 'option_not_applicable',
            data: { option: state.option, note: option.note, water: stats, options: quoted.options, quote_text: formatQuote(quoted) },
          });
        }
        if (!option || option.satisfied !== true) {
          const focus = option || quoted.options.find((o) => o.id === quoted.closest) || quoted.options[0];
          return withData({
            status: 'blocked',
            reason: 'missing_materials',
            data: {
              option: state.option,
              water: stats,
              missing: missingOf(focus),
              options: quoted.options,
              recommended: quoted.recommended,
              closest: quoted.closest,
              quote_text: formatQuote(quoted),
              material_request: needReq(missingItemsOf(focus), {
                option: state.option,
                options: quoted.options,
                recommended: quoted.recommended,
                closest: quoted.closest,
                quote_text: formatQuote(quoted),
              }),
            },
          });
        }
        if (state.option === 'sponge') return drainSponge(survey, stats, obs, guard);
        return drainBlocks(survey, stats, obs, guard);
      };

      return ctx.loop({
        maxIterations: MAX_ITERATIONS,
        noProgressLimit: 8,
        maxConsecutiveFailures: 3,
      }, async ({ guard }) => {
        const obs = await ctx.observe();
        if (obs && obs.status && obs.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: dataOf() };
        }
        const oxygen = obs && obs.status && obs.status.self ? obs.status.self.oxygen : null;
        if (typeof oxygen === 'number' && oxygen < OXYGEN_MIN) {
          return { status: 'blocked', reason: 'drowning_risk', data: { ...dataOf(), oxygen } };
        }
        if (usedInventorySlots(obs.inventory) >= INVENTORY_SLOTS) {
          return { status: 'blocked', reason: 'inventory_full', data: dataOf() };
        }
        if (state.stale || state.actionsSinceRefresh >= REFRESH_EVERY) {
          const failed = await refresh();
          if (failed) return withData(failed);
        }

        // ---------- P0 勘察与报价 ----------
        if (!state.ready) {
          if (!Number.isInteger(state.walkingY)) {
            if (params.height !== undefined) {
              state.walkingY = params.height;
            } else {
              let lowest = null;
              for (let z = bounds.minZ; z <= bounds.maxZ; z += 1) {
                for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
                  const surface = columnSurface(grid, bounds, x, z);
                  if (surface === null) {
                    return withData({
                      status: 'blocked',
                      reason: 'unsafe_geometry',
                      data: { detail: `column (${x}, ${z}) has no observed solid ground` },
                    });
                  }
                  if (lowest === null || surface < lowest) lowest = surface;
                }
              }
              state.walkingY = lowest;
            }
            const W = state.walkingY;
            if (
              !Number.isInteger(W)
              || W < bounds.minY
              || W > bounds.maxY
              || W - 1 < bounds.minY
              || W + 2 > bounds.maxY
            ) {
              return withData({
                status: 'blocked',
                reason: 'unsafe_geometry',
                data: { detail: 'walking plane is outside the authorized bounds or lacks support/headroom', bounds },
              });
            }
          }
          const W = state.walkingY;
          if (!state.planHash) {
            try {
              const plan = createFrozenTerrainPlan({
                world: 'server',
                dimension: 'overworld',
                anchor: {
                  x: Math.floor((bounds.minX + bounds.maxX) / 2),
                  y: W,
                  z: Math.floor((bounds.minZ + bounds.maxZ) / 2),
                  dimension: 'overworld',
                },
                bounds,
                specification: { kind: 'flatten', anchor: 'current', width, length },
              });
              state.planHash = plan.geometryHash;
            } catch (err) {
              return withData({
                status: 'blocked',
                reason: 'unsafe_geometry',
                data: { detail: err && err.message ? err.message : 'invalid flatten plan' },
              });
            }
          }
          const survey = surveyArea(grid, bounds, W);
          if (!survey.ok) {
            return withData({
              status: 'blocked',
              reason: errorReason(survey.errorCode),
              data: { error_code: survey.errorCode, detail: survey.message },
            });
          }
          const stats = waterStats(survey, bounds);
          // 勘察时就有水在目标面以上：
          // - 水贴到区域边界（外围有水）→ 自动围堤：边界列在 [W, top] 保留/补齐实心方块挡住外部水，围堤永久保留；
          // - 只在内部（封闭水源）→ 交给排水阶段逐格堵源，抽干后挖回，不留墙。
          const aboveAtStart = survey.waterCells.filter((c) => c.y >= W);
          if (aboveAtStart.length > 0) {
            const boundaryAbove = aboveAtStart.filter((c) => isBoundaryColumn(c.x, c.z, bounds));
            if (boundaryAbove.length > 0) {
              const top = boundaryAbove.reduce((max, c) => Math.max(max, c.y), W);
              if (top + 2 > bounds.maxY) {
                return withData({
                  status: 'blocked',
                  reason: 'unsafe_geometry',
                  data: { detail: `dike top y=${top} needs headroom up to y=${top + 2} inside the authorized bounds` },
                });
              }
              state.dike = { base: W, top };
            }
          }
          const fixedFill = params.fill !== undefined ? bare(params.fill) : null;
          const allowedName = (name) => (!scope.allowedBlocks || scope.allowedBlocks.has(name))
            && !(scope.protectedBlocks && scope.protectedBlocks.has(name));
          if (fixedFill && !allowedName(fixedFill)) {
            return {
              status: 'blocked',
              reason: scope.allowedBlocks && !scope.allowedBlocks.has(fixedFill) ? 'block_not_allowed' : 'protected_block',
              data: { ...dataOf(), item: fixedFill },
            };
          }
          const ordinaryBase = fixedFill ? [fixedFill] : ORDINARY_CANDIDATES.slice();
          const ordinaryAccepts = ordinaryBase.filter(allowedName);
          const gravelAccepts = GRAVEL_CANDIDATES.filter(allowedName);
          if (ordinaryAccepts.length === 0 && (stats.total > 0 || survey.fill.length > 0)) {
            return {
              status: 'blocked',
              reason: 'block_not_allowed',
              data: { ...dataOf(), item: ordinaryBase[0], candidates: ordinaryBase },
            };
          }
          const dikeNeed = state.dike ? ringNeedOf().need : 0;
          const plugNeed = plugNeedOf(survey, W);
          const cutCells = cutOf(survey);
          const treeCells = cutCells.filter((c) => isTreeBlockName((grid.blockAt(c) || {}).name));
          const quoted = quoteOptions(
            buildOptions(
              survey,
              stats,
              ordinaryAccepts.length > 0 ? ordinaryAccepts : ordinaryBase,
              gravelAccepts.length > 0 ? gravelAccepts : GRAVEL_CANDIDATES,
              { dikeNeed, plugNeed },
            ),
            obs.inventory,
          );
          state.stats = stats;
          state.fixedFill = fixedFill;
          state.ordinaryAccepts = ordinaryAccepts.length > 0 ? ordinaryAccepts : ordinaryBase;
          state.gravelAccepts = gravelAccepts.length > 0 ? gravelAccepts : GRAVEL_CANDIDATES;
          state.quoted = quoted;
          state.cutCells = cutCells.length;
          state.fillCells = survey.fill.length;

          if (params.dry_run === true) {
            return {
              status: 'succeeded',
              data: {
                region: region.id,
                dry_run: true,
                walking_y: W,
                bounds,
                cut_cells: cutCells.length,
                fill_cells: survey.fill.length,
                water: stats,
                dike: state.dike ? { top: state.dike.top, cells: dikeNeed, blocks_needed: dikeNeed, plug_cells: plugNeed } : null,
                trees: treeCells.length,
                options: quoted.options,
                recommended: quoted.recommended,
                closest: quoted.closest,
                quote_text: formatQuote(quoted),
                geometry_hash: state.planHash,
              },
            };
          }

          const requested = params.option || 'auto';
          let chosen = null;
          if (requested === 'auto') {
            for (const id of OPTION_PRIORITY) {
              const opt = quoted.options.find((o) => o.id === id);
              if (opt && opt.satisfied) {
                chosen = opt;
                break;
              }
            }
            if (!chosen) {
              const focus = quoted.options.find((o) => o.id === quoted.closest) || quoted.options[0];
              return {
                status: 'blocked',
                reason: 'missing_materials',
                data: {
                  ...dataOf(),
                  water: stats,
                  cut_cells: cutCells.length,
                  fill_cells: survey.fill.length,
                  missing: missingOf(focus),
                  options: quoted.options,
                  recommended: quoted.recommended,
                  closest: quoted.closest,
                  quote_text: formatQuote(quoted),
                  material_request: needReq(missingItemsOf(focus), {
                    option: null,
                    options: quoted.options,
                    recommended: quoted.recommended,
                    closest: quoted.closest,
                    quote_text: formatQuote(quoted),
                  }),
                },
              };
            }
          } else {
            const opt = quoted.options.find((o) => o.id === requested);
            if (!opt) {
              return {
                status: 'blocked',
                reason: 'invalid_option',
                data: { ...dataOf(), options: quoted.options, quote_text: formatQuote(quoted) },
              };
            }
            if (opt.applicable === false) {
              return {
                status: 'blocked',
                reason: 'option_not_applicable',
                data: { ...dataOf(), option: requested, note: opt.note, options: quoted.options, quote_text: formatQuote(quoted) },
              };
            }
            if (!opt.satisfied) {
              return {
                status: 'blocked',
                reason: 'missing_materials',
                data: {
                  ...dataOf(),
                  option: requested,
                  water: stats,
                  cut_cells: cutCells.length,
                  fill_cells: survey.fill.length,
                  missing: missingOf(opt),
                  options: quoted.options,
                  recommended: quoted.recommended,
                  closest: quoted.closest,
                  quote_text: formatQuote(quoted),
                  material_request: needReq(missingItemsOf(opt), {
                    option: requested,
                    options: quoted.options,
                    recommended: quoted.recommended,
                    closest: quoted.closest,
                    quote_text: formatQuote(quoted),
                  }),
                },
              };
            }
            chosen = opt;
          }
          state.option = chosen.id;
          state.stockBefore = Object.fromEntries(inventoryMap(obs.inventory));
          if (chosen.id === 'sponge' && !allowedName('sponge')) {
            return {
              status: 'blocked',
              reason: scope.allowedBlocks && !scope.allowedBlocks.has('sponge') ? 'block_not_allowed' : 'protected_block',
              data: { ...dataOf(), item: 'sponge' },
            };
          }
          state.ready = true;
          state.phase = treeCells.length > 0 ? 'trees' : (state.dike && ringNeedOf().need > 0 ? 'dike' : 'dig');
          guard.checkpoint(`survey:${W}:${state.cutCells}:${state.fillCells}:${stats.total}:${state.option}:${treeCells.length}`);
          return undefined;
        }

        // ---------- P0.2 砍树：观察后先把区域内的树（原木/树叶）砍掉，避免树冠高处按常规挖高流程够不到 ----------
        if (state.phase === 'trees') {
          const W = state.walkingY;
          const survey = surveyArea(grid, bounds, W);
          if (!survey.ok) {
            return withData({
              status: 'blocked',
              reason: errorReason(survey.errorCode),
              data: { error_code: survey.errorCode, detail: survey.message },
            });
          }
          const targets = cutOf(survey).filter((c) => isTreeBlockName((grid.blockAt(c) || {}).name));
          if (targets.length === 0) {
            if (state.pendingDrops.length > 0) {
              await collectBatch();
              guard.checkpoint(`collect:${state.cut}:${state.treesCut}:trees`);
              return undefined;
            }
            state.phase = state.dike && ringNeedOf().need > 0 ? 'dike' : 'dig';
            guard.checkpoint(`phase:trees-done:${state.treesCut}:${state.cut}`);
            return undefined;
          }
          const selfPos = observedPosition(obs);
          const sorted = targets.slice().sort((a, b) => {
            const la = isLogName((grid.blockAt(a) || {}).name) ? 0 : 1;
            const lb = isLogName((grid.blockAt(b) || {}).name) ? 0 : 1;
            return (la - lb) || (a.y - b.y) || (a.x - b.x) || (a.z - b.z);
          });
          const usable = sorted.filter((c) => !occupies(selfPos, c));
          const candidates = usable.length > 0 ? usable : sorted;
          const chosen = chooseReachableCut(candidates, selfPos);
          const reachable = Boolean(chosen) && !standingOn(selfPos, chosen) && canDigFrom(selfPos, chosen);
          if (!reachable) {
            // 当前站位够不到：找最近的可行站位（树旁地面/浅水/堤块顶），走过去再砍。
            const needMove = candidates;
            let moveTo = null;
            for (const cell of needMove) {
              const spot = treeStandSpot(cell, selfPos, W);
              if (!spot) continue;
              const dist = selfPos ? Math.hypot(spot.x + 0.5 - selfPos.x, spot.y - selfPos.y, spot.z + 0.5 - selfPos.z) : 0;
              if (!moveTo || dist < moveTo.dist) moveTo = { cell, spot, dist };
            }
            if (moveTo) {
              const spotTarget = { x: moveTo.spot.x + 0.5, y: moveTo.spot.y, z: moveTo.spot.z + 0.5 };
              const moved = await approachTarget(ctx, spotTarget, {
                range: 0, timeoutMs: moveTimeoutFor(selfPos, spotTarget), reachDistance: 1.5, extra: dataOf(), avoidWater: true,
              });
              if (moved) return withData(moved, { at: moveTo.cell, spot: moveTo.spot, self: selfPos ? { x: selfPos.x, y: selfPos.y, z: selfPos.z } : null });
              guard.checkpoint(`tree_walk:${blockKey(moveTo.cell)}:${moveTo.spot.x},${moveTo.spot.y},${moveTo.spot.z}:${state.treesCut}:${state.cut}`);
              return undefined;
            }
            return withData({
              status: 'blocked',
              reason: 'no_work_pose',
              data: {
                at: sorted[0],
                detail: 'tree block is out of reach and has no reachable stand spot',
                self: selfPos ? { x: selfPos.x, y: selfPos.y, z: selfPos.z } : null,
              },
            });
          }
          const res = await digTarget(chosen, obs, guard);
          if (res.blocked) return res.blocked;
          if (res.done && !res.skipped) {
            state.treesCut += 1;
            if (state.pendingDrops.length >= COLLECT_BATCH) await collectBatch();
          }
          return undefined;
        }

        // ---------- P0.5 围堤：外围有水时沿区域边界列筑墙，挡住外部高水位 ----------
        if (state.phase === 'dike') {
          const W = state.walkingY;
          const dike = state.dike;
          if (!dike) {
            state.phase = 'dig';
            return undefined;
          }
          const ring = dikeRingCells(bounds, dike.base, dike.top);
          const pending = ring.filter((c) => cellInfo(grid, c.x, c.y, c.z) !== 'solid');
          if (pending.length === 0) {
            state.stale = true; // 下一轮整区重查，确认围堤闭合后再开挖
            state.phase = 'dig';
            guard.checkpoint(`dike_done:${state.dikePlaced}:${W}`);
            return undefined;
          }
          const selfPos = observedPosition(obs);
          const eye = eyeOf(selfPos);
          const item = pickItem(obs.inventory, state.ordinaryAccepts || ORDINARY_CANDIDATES, state.fixedFill);
          if (!item || inventoryCount(obs.inventory, item) <= 0) {
            const have = item ? inventoryCount(obs.inventory, item) : 0;
            const need = Math.max(1, pending.length);
            const missing = [{ item: item || 'dirt', need, have, shortfall: Math.max(1, need - have) }];
            return withData({
              status: 'blocked',
              reason: 'missing_materials',
              data: {
                option: state.option,
                missing,
                detail: 'dike ring needs ordinary blocks',
                material_request: needReq(missing, { detail: 'dike ring needs ordinary blocks' }),
              },
            });
          }
          const standOn = pending.find((c) => occupies(selfPos, c));
          if (standOn) {
            // 站在待筑堤的边界格上：先挪到附近能站的落脚点，下一轮再放。
            const spot = placeStandSpot(standOn, selfPos, W);
            if (!spot) {
              return withData({
                status: 'blocked',
                reason: 'no_work_pose',
                data: { at: standOn, detail: 'dike ring cell is occupied and has no stand spot to step aside' },
              });
            }
            const moved = await approachTarget(ctx, spot, {
              range: 0, timeoutMs: moveTimeoutFor(selfPos, spot), reachDistance: 1.5, extra: dataOf(), avoidWater: true,
            });
            if (moved) return withData(moved, { at: standOn, spot, self: selfPos ? { x: selfPos.x, y: selfPos.y, z: selfPos.z } : null });
            guard.checkpoint(`dike_step:${blockKey(standOn)}:${state.dikePlaced}`);
            return undefined;
          }
          let chosen = null;
          let nearest = null;
          for (const cell of pending) {
            const faces = solidNeighborFaces(grid, cell);
            if (faces.length === 0) continue;
            const ordered = sortFacesByEye(faces, eye);
            const reachable = Boolean(eye) && eyeDistance(eye, ordered[0].support) <= REACH;
            const dist = selfPos ? Math.hypot(cell.x + 0.5 - selfPos.x, cell.y - selfPos.y, cell.z + 0.5 - selfPos.z) : 0;
            if (reachable) {
              chosen = { cell, faces };
              break;
            }
            if (!nearest || dist < nearest.dist) nearest = { cell, faces, dist };
          }
          if (chosen) {
            const wasWater = cellInfo(grid, chosen.cell.x, chosen.cell.y, chosen.cell.z) === 'water';
            const outcome = await placeCell(chosen.cell, chosen.faces, item, obs, guard, { mode: 'dike' });
            if (outcome.blocked) return outcome.blocked;
            if (outcome.moved || outcome.skipped) return undefined;
            grid.set(chosen.cell, item);
            state.placed.hand += 1;
            if (wasWater) state.drained += 1;
            state.dikePlaced += 1;
            state.actionsSinceRefresh += 1;
            ctx.progress({
              step: 'dike', at: chosen.cell, block: item, mode: 'dike',
              placed: state.dikePlaced, remaining: pending.length - 1,
            });
            guard.checkpoint(`dike:${blockKey(chosen.cell)}:${state.dikePlaced}:${state.drained}`);
            return undefined;
          }
          if (nearest) {
            // 够不到：先走到围堤格附近能站的落脚点，下一轮再放。
            const spot = placeStandSpot(nearest.cell, selfPos, W);
            if (!spot) {
              return withData({
                status: 'blocked',
                reason: 'no_work_pose',
                data: {
                  at: nearest.cell,
                  detail: 'dike ring cell is out of reach and has no reachable stand spot',
                  self: selfPos ? { x: selfPos.x, y: selfPos.y, z: selfPos.z } : null,
                },
              });
            }
            const spotTarget = { x: spot.x + 0.5, y: spot.y, z: spot.z + 0.5 };
            const moved = await approachTarget(ctx, spotTarget, {
              range: 0, timeoutMs: moveTimeoutFor(selfPos, spotTarget), reachDistance: 1.5, extra: dataOf(), avoidWater: true,
            });
            if (moved) return withData(moved, { at: nearest.cell, spot, self: selfPos ? { x: selfPos.x, y: selfPos.y, z: selfPos.z } : null });
            guard.checkpoint(`dike_walk:${blockKey(nearest.cell)}:${spot.x},${spot.y},${spot.z}:${state.dikePlaced}`);
            return undefined;
          }
          return withData({
            status: 'blocked',
            reason: 'no_work_pose',
            data: { at: pending[0], detail: 'dike ring cell has no reachable placement support' },
          });
        }

        // ---------- P1 按层挖高 ----------
        if (state.phase === 'dig') {
          const W = state.walkingY;
          const survey = surveyArea(grid, bounds, W);
          if (!survey.ok) {
            return withData({
              status: 'blocked',
              reason: errorReason(survey.errorCode),
              data: { error_code: survey.errorCode, detail: survey.message },
            });
          }
          // 围堤还没闭合（刷新后发现缺口）：先补围堤再挖。
          if (state.dike && ringNeedOf().need > 0) {
            state.phase = 'dike';
            guard.checkpoint(`phase:dike:${state.dikePlaced}:${state.drained}`);
            return undefined;
          }
          // 目标面以上出现水（挖开含水方块放出的水，或挖坑后从外部流进来的水）：立刻停挖，转排水阶段处理。
          if (survey.waterCells.some((c) => c.y >= W)) {
            state.phase = 'drain';
            guard.checkpoint(`phase:drain-water:${state.cut}:${state.filled}:${state.drained}`);
            return undefined;
          }
          const cut = orderCutByLayer(cutOf(survey));
          if (cut.length === 0) {
            if (state.pendingDrops.length > 0) {
              await collectBatch();
              guard.checkpoint(`collect:${state.cut}:${state.collect_errors || 0}:dig`);
              return undefined;
            }
            state.phase = 'drain';
            guard.checkpoint(`phase:drain:${state.cut}:${state.filled}:${state.drained}`);
            return undefined;
          }
          const chosen = chooseReachableCut(cut, observedPosition(obs));
          const res = await digTarget(chosen, obs, guard);
          if (res.blocked) return res.blocked;
          if (res.done && !res.skipped && state.pendingDrops.length >= COLLECT_BATCH) {
            await collectBatch();
          }
          return undefined;
        }

        // ---------- P2 排水 ----------
        if (state.phase === 'drain') {
          const W = state.walkingY;
          const survey = surveyArea(grid, bounds, W);
          if (!survey.ok) {
            return withData({
              status: 'blocked',
              reason: errorReason(survey.errorCode),
              data: { error_code: survey.errorCode, detail: survey.message },
            });
          }
          if (state.spongeToDig) {
            const back = await digBackSponge(obs, guard);
            if (back) return back;
            return undefined;
          }
          if (survey.waterCells.length === 0) {
            if (state.plugs.length > 0) {
              const unplugged = await digPlug(obs, guard);
              if (unplugged) return unplugged;
              return undefined;
            }
            state.phase = 'fill';
            guard.checkpoint(`phase:fill:${state.cut}:${state.filled}:${state.drained}`);
            return undefined;
          }
          // 地表放出的水退去后，先把堵水块挖回来（补回材料），再排基准面以下的水。
          if (state.plugs.length > 0 && !survey.waterCells.some((c) => c.y >= W)) {
            const unplugged = await digPlug(obs, guard);
            if (unplugged) return unplugged;
            return undefined;
          }
          const stats = waterStats(survey, bounds);
          const outcome = await phaseDrain(survey, stats, obs, guard);
          if (outcome && outcome.status) return outcome;
          return undefined;
        }

        // ---------- P3 二次挖 + 填低 ----------
        if (state.phase === 'fill') {
          const W = state.walkingY;
          const survey = surveyArea(grid, bounds, W);
          if (!survey.ok) {
            return withData({
              status: 'blocked',
              reason: errorReason(survey.errorCode),
              data: { error_code: survey.errorCode, detail: survey.message },
            });
          }
          const above = orderCutByLayer(cutOf(survey));
          if (above.length > 0) {
            const chosen = chooseReachableCut(above, observedPosition(obs));
            const res = await digTarget(chosen, obs, guard);
            if (res.blocked) return res.blocked;
            if (res.done && !res.skipped && state.pendingDrops.length >= COLLECT_BATCH) {
              await collectBatch();
            }
            return undefined;
          }
          if (state.pendingDrops.length > 0) {
            await collectBatch();
            guard.checkpoint(`collect:${state.cut}:${state.filled}:fill`);
            return undefined;
          }
          if (survey.fill.length === 0) {
            state.phase = 'verify';
            guard.checkpoint(`phase:verify:${state.cut}:${state.filled}:${state.drained}`);
            return undefined;
          }
          const stats = waterStats(survey, bounds);
          const quoted = quoteOptions(buildOptions(survey, stats, state.ordinaryAccepts || ORDINARY_CANDIDATES, state.gravelAccepts || GRAVEL_CANDIDATES), obs.inventory);
          const option = quoted.options.find((o) => o.id === state.option);
          if (!option || option.satisfied !== true) {
            const focus = option || quoted.options.find((o) => o.id === quoted.closest) || quoted.options[0];
            return withData({
              status: 'blocked',
              reason: 'missing_materials',
              data: {
                option: state.option,
                missing: missingOf(focus),
                options: quoted.options,
                recommended: quoted.recommended,
                closest: quoted.closest,
                quote_text: formatQuote(quoted),
                material_request: needReq(missingItemsOf(focus), {
                  option: state.option,
                  options: quoted.options,
                  recommended: quoted.recommended,
                  closest: quoted.closest,
                  quote_text: formatQuote(quoted),
                }),
              },
            });
          }
          const selfPos = observedPosition(obs);
          const eye = eyeOf(selfPos);
          const sorted = survey.fill.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x) || (a.z - b.z));
          let chosen = null;
          const selfBlocked = [];
          for (const cell of sorted) {
            if (selfPos
              && Math.floor(selfPos.x) === cell.x
              && Math.floor(selfPos.z) === cell.z
              && (cell.y === Math.floor(selfPos.y) || cell.y === Math.floor(selfPos.y) + 1)) {
              selfBlocked.push(cell);
              continue;
            }
            const faces = solidNeighborFaces(grid, cell);
            if (faces.length === 0) continue;
            const item = pickItem(obs.inventory, state.ordinaryAccepts || ORDINARY_CANDIDATES, state.fixedFill);
            if (!item || inventoryCount(obs.inventory, item) <= 0) {
              const have = item ? inventoryCount(obs.inventory, item) : 0;
              const need = Math.max(1, sorted.length);
              const missing = [{ item: item || 'dirt', need, have, shortfall: Math.max(1, need - have) }];
              return withData({
                status: 'blocked',
                reason: 'missing_materials',
                data: { option: state.option, missing, material_request: needReq(missing, { detail: 'fill remaining low cells' }) },
              });
            }
            const ordered = sortFacesByEye(faces, eye);
            let reachable = Boolean(eye) && eyeDistance(eye, ordered[0].support) <= REACH;
            if (!reachable) {
              const pose = findPlacePose(grid, bounds, cell, selfPos, W);
              if (pose) {
                const poseEye = { x: pose.x + 0.5, y: pose.y + EYE_HEIGHT, z: pose.z + 0.5 };
                reachable = eyeDistance(poseEye, sortFacesByEye(faces, poseEye)[0].support) <= REACH;
              }
            }
            if (!reachable) continue;
            chosen = { cell, faces, item };
            break;
          }
          if (!chosen && selfBlocked.length > 0) {
            // 唯一能填的格被自己占着（脚/头）：先挪到旁边的干燥站位
            const cell = selfBlocked[0];
            const pose = findPlacePose(grid, bounds, cell, selfPos, W);
            const standingHere = selfPos
              && pose
              && Math.floor(selfPos.x) === pose.x
              && Math.floor(selfPos.z) === pose.z
              && Math.floor(selfPos.y) === pose.y;
            if (pose && !standingHere) {
              const asideTarget = { x: pose.x + 0.5, y: pose.y, z: pose.z + 0.5 };
              const moved = await approachTarget(ctx, asideTarget, {
                range: 0, timeoutMs: moveTimeoutFor(selfPos, asideTarget), reachDistance: 1.5, extra: dataOf(), avoidWater: true,
              });
              if (moved) return moved;
              guard.checkpoint(`step_aside:${blockKey(cell)}:${pose.x},${pose.y},${pose.z}:${state.filled}:${state.cut}`);
              return undefined;
            }
          }
          if (!chosen) {
            return withData({ status: 'blocked', reason: 'no_support_for_fill', data: { remaining: survey.fill.length } });
          }
          const outcome = await placeCell(chosen.cell, chosen.faces, chosen.item, obs, guard, { mode: 'fill' });
          if (outcome.blocked) return outcome.blocked;
          if (outcome.moved || outcome.skipped) return undefined;
          grid.set(chosen.cell, chosen.item);
          state.filled += 1;
          state.actionsSinceRefresh += 1;
          ctx.progress({
            step: 'filled', at: chosen.cell, block: chosen.item,
            filled: state.filled, remaining: survey.fill.length - 1,
          });
          guard.checkpoint(`fill:${blockKey(chosen.cell)}:${state.filled}:${state.cut}`);
          return undefined;
        }

        // ---------- P4 复核 ----------
        if (state.phase === 'verify') {
          const W = state.walkingY;
          if (state.stale || state.actionsSinceRefresh > 0) {
            const failed = await refresh();
            if (failed) return withData(failed);
          }
          if (state.pendingDrops.length > 0) {
            await collectBatch();
            guard.checkpoint(`collect:${state.cut}:${state.filled}:verify`);
            return undefined;
          }
          const survey = surveyArea(grid, bounds, W);
          if (!survey.ok) {
            return withData({
              status: 'blocked',
              reason: errorReason(survey.errorCode),
              data: { error_code: survey.errorCode, detail: survey.message },
            });
          }
          const remainingCut = cutOf(survey);
          if (survey.waterCells.length > 0 || remainingCut.length > 0 || survey.fill.length > 0) {
            state.phase = survey.waterCells.length > 0 ? 'drain' : (remainingCut.length > 0 ? 'dig' : 'fill');
            guard.checkpoint(`rework:${state.phase}:${survey.waterCells.length}:${remainingCut.length}:${survey.fill.length}:${state.cut}:${state.filled}:${state.drained}`);
            return undefined;
          }
          // 围堤模式：边界列在 [W, top] 是保留的堤身，内部列照常整平复核。
          const verify = state.dike ? verifyDikeArea(W) : verifyFlattenArea(grid, bounds, W);
          if (!verify.ok) {
            const reason = errorReason(verify.errorCode);
            return withData({
              status: 'blocked',
              reason: reason === 'unknown' ? 'verification_failed' : reason,
              data: {
                detail: verify.message,
                mismatches: (verify.data && Array.isArray(verify.data.mismatches) ? verify.data.mismatches : []).slice(0, 5),
                inspected: verify.data ? verify.data.inspected : null,
                verified: verify.data ? verify.data.verified : null,
              },
            });
          }
          return {
            status: 'succeeded',
            data: {
              region: region.id,
              walking_y: W,
              bounds,
              option: state.option,
              cut: state.cut,
              filled: state.filled,
              drained: state.drained,
              placed: { ...state.placed },
              wet_sponge: state.wet_sponge,
              ...(state.dike ? { dike: { top: state.dike.top, placed: state.dikePlaced } } : {}),
              trees_cut: state.treesCut,
              columns: width * length,
              inspected: verify.data ? verify.data.inspected : null,
              verified: verify.data ? verify.data.verified : null,
              geometry_hash: state.planHash,
              verified_result: 'flatten_area_verified',
              stock_delta: stockDelta(obs.inventory),
            },
          };
        }

        return { status: 'blocked', reason: 'invalid_state', data: dataOf() };
      });
    },
  });
}

module.exports = {
  registerTerrainFlatten,
  validateFlatten,
  findDigPose,
  findReachPose,
  findPlacePose,
  chooseReachableCut,
  buildOptions,
};
