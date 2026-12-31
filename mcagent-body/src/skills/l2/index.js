'use strict';

// L2 基本动作（LLM 唯一可见层）：人类想事情的底层步骤。
// 只做参数语义、scope 校验与统一回执；底层一律调用 L1 原语（capabilities）与生态包。
// 统一回执：{ok, status, summary, reason, at, data}，失败 reason 取 primitives/reasons.js 枚举。

const { TaskError } = require('../../tasks/errors');
const { normalizeScope, assertWritable, assertBlockWritable } = require('../../capabilities/scope');
const { reasonOf } = require('../../primitives/reasons');
const { CONTAINER_BLOCKS, openBlockWindow, summarizeWindow, takeFromWindow, putToWindow, normalizeBlockName } = require('../../primitives/container');
const { craftItem } = require('../../primitives/craft');
const { equipArmor } = require('../../primitives/armor');
const { observeWorld } = require('./observe');

let Vec3 = null;
try {
  ({ Vec3 } = require('vec3'));
} catch (_) {
  Vec3 = null;
}
function toVec(pos) {
  return Vec3 ? new Vec3(pos.x, pos.y, pos.z) : pos;
}

const ACTION_CATALOG = Object.freeze([
  { name: 'go_to', summary: '走到一个位置', params: { x: 'number', y: 'number', z: 'number', range: 'number?' } },
  { name: 'dig_block', summary: '挖掉指定坐标的一个方块', params: { x: 'number', y: 'number', z: 'number' } },
  { name: 'place_block', summary: '把背包里的方块放到指定坐标', params: { x: 'number', y: 'number', z: 'number', item: 'string', against: 'string?' } },
  { name: 'open', summary: '打开箱子/熔炉/工作台等并返回 window_id 与窗口内容（后续 take/put/close 必须带这个 window_id）', params: { x: 'number', y: 'number', z: 'number' } },
  { name: 'take', summary: '从窗口编号对应的已打开容器取出物品', params: { window_id: 'string', item: 'string', count: 'int?' } },
  { name: 'put', summary: '把背包物品放进窗口编号对应的已打开容器', params: { window_id: 'string', item: 'string', count: 'int?' } },
  { name: 'craft', summary: '合成物品（3×3 配方必须显式给 station 或 station_radius，2×2 手搓不需要；缺料返回 missing_materials）', params: { item: 'string', count: 'int?', station: '{x,y,z}?', station_radius: 'number?' } },
  { name: 'equip', summary: '装备物品或一键穿甲', params: { item: 'string?', destination: 'hand|off-hand|head|torso|legs|feet?' } },
  { name: 'eat', summary: '进食（不传 item 时自选背包里第一种食物）', params: { item: 'string?' } },
  { name: 'close', summary: '关闭指定窗口编号的容器/站点窗口', params: { window_id: 'string' } },
  { name: 'observe', summary: '观察自身状态、背包、脚边与周围可见方块、地标和附近实体', params: { radius: 'number?', block: 'string?' } },
]);

const DESTINATIONS = new Set(['hand', 'off-hand', 'head', 'torso', 'legs', 'feet']);

function finite(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function readPos(params, label = '目标') {
  const p = params || {};
  const src = p.target && typeof p.target === 'object' ? p.target : p;
  if (!finite(src.x) || !finite(src.y) || !finite(src.z)) {
    throw new TaskError('invalid_params', `${label}需要 x/y/z 坐标`);
  }
  return { x: src.x, y: src.y, z: src.z };
}

function readBlockPos(params, label = '目标') {
  const p = readPos(params, label);
  return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
}

function readCount(params, fallback = 1, max = 64) {
  const v = params.count === undefined ? fallback : params.count;
  if (!Number.isInteger(v) || v < 1) throw new TaskError('invalid_params', 'count 必须为正整数');
  return Math.min(v, max);
}

function requireBot(session) {
  const bot = session && session.bot;
  if (!bot) throw new TaskError('not_connected', '角色未连接');
  return bot;
}

function distanceBetween(a, b) {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);
}

function createL2Actions(options = {}) {
  const session = options.session;
  if (!session) throw new TaskError('invalid_kernel', 'createL2Actions 需要 session');
  const act = options.act;
  if (typeof act !== 'function') throw new TaskError('invalid_kernel', 'createL2Actions 需要 act');
  const reach = options.reach === undefined ? 4.5 : options.reach;
  const ledger = options.ledger || null;
  const state = { window: null, windowId: null, openedAt: null };
  const watchedBots = new WeakSet();
  let windowSeq = 0;

  const dimensionOf = (bot) => {
    const dim = bot && bot.game && bot.game.dimension;
    return typeof dim === 'string' && dim ? dim : 'minecraft:overworld';
  };

  const ledgerContents = (window) => {
    const out = {};
    const summary = summarizeWindow(window);
    for (const it of (summary && summary.items) || []) {
      const name = normalizeBlockName(it.name);
      const count = Number(it.count) || 0;
      if (!name || count <= 0) continue;
      out[name] = (out[name] || 0) + count;
    }
    return out;
  };

  const rememberWindow = (bot, window) => {
    const opened = state.openedAt;
    if (!ledger || !window || !opened || !opened.pos || !CONTAINER_BLOCKS.has(opened.block)) return;
    try {
      ledger.recordSeen({
        dimension: dimensionOf(bot),
        x: opened.pos.x,
        y: opened.pos.y,
        z: opened.pos.z,
        contents: ledgerContents(window),
      });
    } catch (_) {
      // 台账写入失败不影响容器动作
    }
  };

  const clearWindow = () => {
    state.window = null;
    state.windowId = null;
    state.openedAt = null;
  };

  const watchBot = (bot) => {
    if (!bot || typeof bot.on !== 'function' || watchedBots.has(bot)) return;
    watchedBots.add(bot);
    const clearIfCurrent = (win) => {
      if (session.bot && session.bot !== bot) return;
      if (win !== undefined && win !== null && win !== state.window) return;
      clearWindow();
    };
    bot.on('end', () => clearIfCurrent());
    bot.on('death', () => clearIfCurrent());
    bot.on('windowClose', (win) => {
      if (session.bot && session.bot !== bot) return;
      if (win && win !== state.window) return;
      const target = win || state.window;
      if (target && bot.currentWindow === target) bot.currentWindow = null;
      clearWindow();
    });
  };

  const containerBot = () => {
    const bot = session && session.bot;
    if (!bot || (session.state !== undefined && session.state !== 'connected')) {
      clearWindow();
      throw new TaskError('not_connected', '角色未连接');
    }
    if (session.dead) {
      clearWindow();
      throw new TaskError('dead', '角色已死亡，无法操作容器');
    }
    watchBot(bot);
    return bot;
  };

  const currentWindowOf = (bot) => {
    const open = bot.currentWindow || null;
    if (state.window && open !== state.window) {
      clearWindow();
      throw new TaskError('no_open_window', '窗口已关闭或失效，请重新打开容器');
    }
    return open || state.window || null;
  };

  const requireWindowOf = (bot, params) => {
    const raw = params && params.window_id;
    const windowId = raw === undefined || raw === null ? '' : String(raw).trim();
    if (!windowId) throw new TaskError('invalid_params', '需要 window_id（先用 open 打开容器取得）');
    const window = currentWindowOf(bot);
    if (!window || state.windowId !== windowId) {
      throw new TaskError('no_open_window', 'window_id 与当前打开的窗口不一致或窗口已关闭，请重新 open');
    }
    return window;
  };

  const impl = {
    async go_to(params, meta) {
      const pos = readPos(params, '前往');
      const range = params.range === undefined ? 1 : params.range;
      if (!Number.isInteger(range) || range < 0) throw new TaskError('invalid_params', 'range 必须为非负整数');
      const res = await act('move', { x: pos.x, y: pos.y, z: pos.z, range }, meta);
      const inner = res && res.state ? res.state.result : null;
      const detail = inner && typeof inner === 'object' ? inner : {};
      const outcome = typeof detail.result === 'string' ? detail.result : '';
      // session.move 在未到达时也是 resolve（result=no_path/timeout/stopped/...），必须按真实结果判失败，不能一律报成功。
      if (outcome && outcome !== 'arrived') {
        if (outcome === 'stopped' || outcome === 'hazard') {
          throw new TaskError('interrupted', `移动被中断：${outcome}`, { outcome, target: pos });
        }
        if (outcome === 'timeout') {
          throw new TaskError('timeout', '移动到目标超时', { outcome, distance: detail.distance });
        }
        if (outcome === 'died' || outcome === 'dead') {
          throw new TaskError('dead', '角色死亡，移动中止', { outcome, target: pos });
        }
        if (outcome === 'disconnected') {
          throw new TaskError('not_connected', '移动中角色断线', { outcome, target: pos });
        }
        if (outcome === 'no_path') {
          throw new TaskError('no_path', '没有可行路径', { outcome, distance: detail.distance });
        }
        if (outcome === 'stuck') {
          throw new TaskError('no_path', '移动卡住，无法到达', { outcome, replans: detail.replans });
        }
        throw new TaskError('unknown_error', `移动未到达：${outcome}`, { outcome, target: pos });
      }
      return {
        moved: pos,
        range,
        distance: detail.distance === undefined ? null : detail.distance,
        elapsed_ms: detail.elapsed_ms === undefined ? null : detail.elapsed_ms,
      };
    },

    async dig_block(params, meta) {
      const pos = readBlockPos(params, '挖掘');
      const res = await act('dig', pos, meta);
      return { block: (res.state && res.state.dig) || { ...pos } };
    },

    async place_block(params, meta) {
      const item = typeof params.item === 'string' ? params.item.trim() : '';
      if (!item) throw new TaskError('invalid_params', 'place_block 需要 item');
      const pos = readBlockPos(params, '放置');
      const bot = requireBot(session);
      // 先把目标方块拿到主手（会改主手，走 equip 原语并核对）
      await act('equip', { item, destination: 'hand' }, meta);
      const out = { x: pos.x, y: pos.y, z: pos.z, item, ...(params.against ? { against: String(params.against) } : {}) };
      const res = await act('place', out, meta);
      void bot;
      return { placed: (res.state && res.state.placed) || { ...pos, item } };
    },

    async open(params, meta) {
      const pos = readBlockPos(params, '打开');
      const scope = normalizeScope(meta.scope);
      const bot = requireBot(session);
      const p = bot.entity && bot.entity.position;
      if (!p) throw new TaskError('not_connected', '读不到角色位置');
      if (distanceBetween(p, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 }) > reach + 1.5) {
        throw new TaskError('out_of_range', '容器/站点超出触及范围', { target: pos });
      }
      assertWritable(scope, pos, '打开');
      const block = typeof bot.blockAt === 'function' ? bot.blockAt(toVec(pos)) : null;
      if (!block) throw new TaskError('target_not_found', '目标方块不存在或未加载', { target: pos });
      assertBlockWritable(scope, pos, String(block.name || ''), '打开');
      const name = normalizeBlockName(block.name);
      const window = await openBlockWindow(bot, block, pos);
      watchBot(bot);
      state.window = window;
      state.windowId = String(++windowSeq);
      state.openedAt = { pos, block: name, at: Date.now() };
      rememberWindow(bot, window);
      return { target: { ...pos, block: name }, window_id: state.windowId, window: summarizeWindow(window) };
    },

    async take(params, meta) {
      const item = typeof params.item === 'string' ? params.item.trim() : '';
      if (!item) throw new TaskError('invalid_params', 'take 需要 item');
      const count = readCount(params, 1);
      const bot = containerBot();
      const window = requireWindowOf(bot, params);
      const res = await takeFromWindow(bot, session, window, item, count);
      rememberWindow(bot, window);
      return res;
    },

    async put(params, meta) {
      const item = typeof params.item === 'string' ? params.item.trim() : '';
      if (!item) throw new TaskError('invalid_params', 'put 需要 item');
      const count = readCount(params, 1);
      const bot = containerBot();
      const window = requireWindowOf(bot, params);
      const res = await putToWindow(bot, session, window, item, count);
      rememberWindow(bot, window);
      return res;
    },

    async craft(params, meta) {
      const item = typeof params.item === 'string' ? params.item.trim() : '';
      if (!item) throw new TaskError('invalid_params', 'craft 需要 item');
      const count = readCount(params, 1);
      const bot = requireBot(session);
      let station = null;
      if (params.station !== undefined && params.station !== null) {
        if (typeof params.station !== 'object' || Array.isArray(params.station)) {
          throw new TaskError('invalid_params', 'station 必须为 {x,y,z}');
        }
        station = readBlockPos({ target: params.station }, '工作台');
        const scope = normalizeScope(meta.scope);
        assertWritable(scope, station, '使用工作台');
      }
      if (params.station_radius !== undefined
        && (!finite(params.station_radius) || params.station_radius < 0 || params.station_radius > 16)) {
        throw new TaskError('invalid_params', 'station_radius 必须为 0–16 的数字');
      }
      const res = await craftItem(bot, session, {
        item, count, station, station_radius: params.station_radius, signal: meta.signal,
      });
      return res;
    },

    async equip(params, meta) {
      const destination = params.destination === undefined ? 'hand' : String(params.destination);
      if (!DESTINATIONS.has(destination)) throw new TaskError('invalid_params', 'destination 无效');
      const item = typeof params.item === 'string' ? params.item.trim() : '';
      const bot = requireBot(session);
      if (!item && ['head', 'torso', 'legs', 'feet'].includes(destination)) {
        const res = await equipArmor(bot, session, '', destination);
        return res;
      }
      if (!item) throw new TaskError('invalid_params', 'equip 需要 item');
      const res = await act('equip', { item, destination }, meta);
      return { equipped: (res.state && res.state.equipped) || { name: item, destination }, via: 'session' };
    },

    async eat(params, meta) {
      const item = typeof params.item === 'string' && params.item.trim() ? params.item.trim() : null;
      const res = await act('eat', item ? { item } : {}, meta);
      const st = (res && res.state) || {};
      const out = { ate: st.ate || { name: item }, via: st.via || 'session' };
      if (st.food_before !== undefined) out.food_before = st.food_before;
      if (st.food_after !== undefined) out.food_after = st.food_after;
      return out;
    },

    async close(params, _meta) {
      const bot = containerBot();
      const win = requireWindowOf(bot, params);
      const type = win.type || null;
      if (typeof bot.closeWindow === 'function') {
        await bot.closeWindow(win);
      } else if (typeof win.close === 'function') {
        win.close();
      } else {
        throw new TaskError('capability_unavailable', '执行器不支持关闭窗口');
      }
      clearWindow();
      return { closed: true, window_type: type };
    },

    async observe(params, meta) {
      const radius = params.radius === undefined ? 6 : params.radius;
      if (typeof radius !== 'number' || !Number.isFinite(radius) || radius <= 0 || radius > 32) {
        throw new TaskError('invalid_params', 'radius 必须为 0–32 的数字');
      }
      let blockFilter = null;
      if (params.block !== undefined && params.block !== null && params.block !== '') {
        if (typeof params.block !== 'string') {
          throw new TaskError('invalid_params', 'block 必须为方块名字符串（如 oak_log）');
        }
        blockFilter = params.block.trim().toLowerCase();
        if (!blockFilter || blockFilter.length > 64 || !/^[a-z0-9_]+$/.test(blockFilter)) {
          throw new TaskError('invalid_params', 'block 必须为方块名字符串（如 oak_log）');
        }
      }
      const status = typeof session.status === 'function' ? session.status() : {};
      const inventory = typeof session.inventory === 'function' ? session.inventory() : null;
      const bot = session.bot || null;
      const world = observeWorld(bot, radius, blockFilter);
      return {
        status,
        inventory,
        near: world.near,
        visible_blocks: world.visible_blocks,
        visible_kinds: world.visible_kinds,
        landmarks: world.landmarks,
        entities: world.entities,
        truncated: world.truncated,
        radius,
      };
    },
  };

  function catalog() {
    return ACTION_CATALOG.map((a) => ({ ...a, params: { ...a.params } }));
  }

  async function run(action, params, meta = {}) {
    const at = Date.now();
    const name = typeof action === 'string' ? action.trim() : '';
    if (!name || !impl[name]) {
      throw new TaskError('capability_unavailable', `未知 L2 动作: ${String(action)}`, { action });
    }
    // 注意：scope 校验交给 capabilities 的 act（内部再 normalizeScope）；这里不预先归一化，
    // 避免把 normalize 后的 Set 结构二次传入 normalizeScope。
    const callMeta = { ...meta, session };
    try {
      const data = await impl[name](params && typeof params === 'object' && !Array.isArray(params) ? params : {}, callMeta);
      return { ok: true, action: name, status: 'succeeded', summary: summarize(name, data), reason: null, at, data };
    } catch (err) {
      if (meta.signal && meta.signal.aborted) {
        const reason = meta.signal.reason === 'timeout' ? 'timeout' : 'interrupted';
        return {
          ok: false,
          action: name,
          status: 'failed',
          summary: `${name} 被中断`,
          reason,
          at,
          data: { detail: err && err.message ? err.message : String(err), code: err && err.code ? err.code : null },
        };
      }
      const reason = reasonOf(err);
      return {
        ok: false,
        action: name,
        status: 'failed',
        summary: `${name} 失败: ${reason}`,
        reason,
        at,
        data: {
          detail: err && err.message ? err.message : String(err),
          code: err && err.code ? err.code : null,
          ...(err && err.detail !== undefined ? { extra: err.detail } : {}),
        },
      };
    }
  }

  function summarize(name, data) {
    if (name === 'go_to') return `已到达 ${data.moved.x},${data.moved.y},${data.moved.z}`;
    if (name === 'dig_block') return `已挖掉方块 ${data.block.x},${data.block.y},${data.block.z}`;
    if (name === 'place_block') return `已放置 ${data.placed.item} 到 ${data.placed.x},${data.placed.y},${data.placed.z}`;
    if (name === 'open') return `已打开 ${data.target.block}（窗口编号 ${data.window_id}），窗口 ${data.window ? data.window.items.length : 0} 种物品`;
    if (name === 'take') return `取出 ${data.item} x${data.taken}`;
    if (name === 'put') return `存入 ${data.item} x${data.put}`;
    if (name === 'craft') return `合成 ${data.item} x${data.crafted}`;
    if (name === 'equip') return `已装备 ${data.equipped ? data.equipped.name : (data.destination || '护甲')}`;
    if (name === 'eat') return `已进食 ${data.ate ? data.ate.name || '食物' : '食物'}`;
    if (name === 'close') return data && data.closed ? '已关闭窗口' : '当前没有打开的窗口';
    if (name === 'observe') return `观察到 ${data.entities.length} 个附近实体`;
    return name;
  }

  return { run, catalog, actions: Object.keys(impl), state };
}

module.exports = { createL2Actions, ACTION_CATALOG, DESTINATIONS };
