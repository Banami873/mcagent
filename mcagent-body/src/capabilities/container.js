'use strict';

// 容器存取原子能力（L1）：打开/取出/放入/关闭容器窗口。
// 只做范围校验、窗口编号、取消与超时、错误归一化和写后回读；底层复用 primitives/container。
// 窗口状态按执行器实例独立维护，不复用 L2 的窗口状态，避免两套状态串号。

const { TaskError } = require('../tasks/errors');
const { REASONS, reasonOf } = require('../primitives/reasons');
const { normalizeScope, assertWritable, assertBlockWritable } = require('./scope');
const {
  CONTAINER_BLOCKS,
  normalizeBlockName,
  summarizeWindow,
  windowItems,
  openBlockWindow,
  takeFromWindow,
  putToWindow,
} = require('../primitives/container');

let Vec3 = null;
try {
  ({ Vec3 } = require('vec3'));
} catch (_) {
  Vec3 = null;
}

function vec(x, y, z) {
  return Vec3 ? new Vec3(x, y, z) : { x, y, z };
}

const KNOWN_REASONS = new Set(REASONS);
const MAX_COUNT = 2304;
const MAX_CHUNK = 64;
const DEFAULT_OPEN_TIMEOUT_MS = 10000;
const DEFAULT_WINDOW_TIMEOUT_MS = 15000;

function finite(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function invalid(message, detail) {
  return new TaskError('invalid_params', message, detail);
}

function abortError(signal) {
  const reason = signal && signal.aborted ? signal.reason : null;
  if (reason === 'preempted') return new TaskError('preempted', '容器操作被抢占');
  if (reason === 'timeout') return new TaskError('timeout', '容器操作超时');
  return new TaskError('cancelled', '容器操作已取消');
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError(signal);
}

// 把底层异常统一成 reasons.js 里的枚举；未知异常落到 unknown_error，不把异常文本当控制流。
function normalizeError(err, detail) {
  if (err instanceof TaskError) {
    const code = KNOWN_REASONS.has(err.code) ? err.code : reasonOf(err);
    if (code !== err.code) {
      return new TaskError(code, err.message || code, err.detail === undefined ? detail : err.detail);
    }
    if (err.detail === undefined && detail !== undefined) {
      return new TaskError(err.code, err.message || err.code, detail);
    }
    return err;
  }
  const code = reasonOf(err);
  return new TaskError(code, err && err.message ? err.message : String(code), detail);
}

function readBlockPos(params, label = '容器') {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw invalid(`${label}参数必须为对象`);
  }
  if (!finite(params.x) || !finite(params.y) || !finite(params.z)) {
    throw invalid(`${label}坐标无效`);
  }
  return { x: Math.floor(params.x), y: Math.floor(params.y), z: Math.floor(params.z) };
}

function readItem(params, action) {
  const raw = params && params.item;
  if (typeof raw !== 'string' || !raw.trim()) throw invalid(`${action} 需要 item`);
  const item = raw.trim().replace(/^minecraft:/, '');
  if (!/^[a-z0-9_]+$/.test(item)) throw invalid('item 必须是物品 ID');
  return item;
}

function readCount(params, fallback) {
  const raw = params && params.count === undefined ? fallback : params.count;
  if (!Number.isInteger(raw) || raw < 1 || raw > MAX_COUNT) {
    throw invalid(`count 必须为 1–${MAX_COUNT} 的整数`);
  }
  return raw;
}

function readWindowId(params) {
  const raw = params && params.window_id;
  const windowId = raw === undefined || raw === null ? '' : String(raw).trim();
  if (!windowId) throw invalid('需要 window_id（先用 container_open 打开容器取得）');
  return windowId;
}

function readTimeout(params, meta, fallback, max) {
  const raw = params && params.timeout_ms !== undefined
    ? params.timeout_ms
    : (meta && meta.timeoutMs !== undefined ? meta.timeoutMs : undefined);
  if (raw === undefined) return fallback;
  if (!finite(raw) || raw <= 0) throw invalid('timeout_ms 必须为正数');
  return Math.min(raw, max);
}

function createOpSignal(meta, timeoutMs) {
  const parent = meta && meta.signal;
  const controller = new AbortController();
  const onParentAbort = () => {
    if (!controller.signal.aborted) controller.abort(parent.reason || 'cancelled');
  };
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason || 'cancelled');
    else parent.addEventListener('abort', onParentAbort, { once: true });
  }
  let timer = null;
  if (!controller.signal.aborted && timeoutMs > 0) {
    timer = setTimeout(() => {
      if (!controller.signal.aborted) controller.abort('timeout');
    }, timeoutMs);
  }
  return {
    signal: controller.signal,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (parent) parent.removeEventListener('abort', onParentAbort);
    },
  };
}

function raceAbort(signal, promise) {
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function windowInventoryRange(window) {
  if (!window || !Array.isArray(window.slots)) return null;
  if (!Number.isInteger(window.inventoryStart)) return null;
  const start = window.inventoryStart;
  const end = Number.isInteger(window.inventoryEnd) ? window.inventoryEnd : window.slots.length;
  return { start, end };
}

function containerRange(window) {
  if (!window || !Array.isArray(window.slots)) return null;
  const limit = Number.isInteger(window.inventoryStart) ? window.inventoryStart : window.slots.length;
  return { start: 0, end: limit };
}

function countInWindowRange(window, itemName, range) {
  if (!window || !Array.isArray(window.slots) || !range) return 0;
  let sum = 0;
  for (let i = range.start; i < range.end; i += 1) {
    const it = window.slots[i];
    if (it && normalizeBlockName(it.name) === itemName && Number(it.count) > 0) {
      sum += Number(it.count);
    }
  }
  return sum;
}

function containerItemCount(window, itemName) {
  return countInWindowRange(window, itemName, containerRange(window));
}

function windowInventoryCount(window, itemName) {
  return countInWindowRange(window, itemName, windowInventoryRange(window));
}

function containerCapacity(window, itemName) {
  const range = containerRange(window);
  if (!range) return 0;
  const slots = window.slots;
  let stackSize = 64;
  for (let i = 0; i < slots.length; i += 1) {
    const it = slots[i];
    if (it && normalizeBlockName(it.name) === itemName && Number(it.stackSize) > 0) {
      stackSize = Number(it.stackSize);
      break;
    }
  }
  let capacity = 0;
  for (let i = range.start; i < range.end; i += 1) {
    const it = slots[i];
    if (!it || !it.name || Number(it.count) <= 0) {
      capacity += stackSize;
      continue;
    }
    if (normalizeBlockName(it.name) === itemName) {
      const size = Number(it.stackSize) > 0 ? Number(it.stackSize) : stackSize;
      const free = Math.max(0, size - Number(it.count));
      capacity += free;
    }
  }
  return capacity;
}

function createContainerCapabilities(options = {}) {
  const session = options.session;
  if (!session) throw new TaskError('invalid_kernel', 'createContainerCapabilities 需要 session');
  const reach = options.reach === undefined ? 4.5 : options.reach;
  const ledger = options.ledger || null;

  function dimensionOf() {
    const bot = session && session.bot;
    const dim = bot && bot.game && bot.game.dimension;
    return typeof dim === 'string' && dim ? dim : 'minecraft:overworld';
  }

  function ledgerContents(window) {
    const out = {};
    for (const it of windowItems(window)) {
      const name = normalizeBlockName(it.name);
      const count = Number(it.count) || 0;
      if (!name || count <= 0) continue;
      out[name] = (out[name] || 0) + count;
    }
    return out;
  }

  function rememberWindow(target, window) {
    if (!ledger || !target) return;
    try {
      ledger.recordSeen({
        dimension: dimensionOf(),
        x: target.x,
        y: target.y,
        z: target.z,
        contents: ledgerContents(window),
      });
    } catch (_) {
      // 台账写入失败不影响容器动作
    }
  }

  const state = { window: null, windowId: null, target: null, block: null, openedAt: null };
  const watchedBots = new WeakSet();
  let windowSeq = 0;

  function clearWindow() {
    state.window = null;
    state.windowId = null;
    state.target = null;
    state.block = null;
    state.openedAt = null;
  }

  function watchBot(bot) {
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
  }

  function containerBot() {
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
  }

  function closeWindowQuiet(bot, win) {
    if (!win) return;
    try {
      if (bot && typeof bot.closeWindow === 'function') {
        Promise.resolve(bot.closeWindow(win)).catch(() => {});
      } else if (typeof win.close === 'function') {
        try { win.close(); } catch (_) { /* ignore */ }
      }
    } catch (_) {
      // 清理失败不覆盖主错误
    }
    try {
      if (bot && bot.currentWindow === win) bot.currentWindow = null;
    } catch (_) {
      // ignore
    }
  }

  function cleanupCurrentWindow(bot) {
    const win = state.window;
    clearWindow();
    if (win) closeWindowQuiet(bot, win);
  }

  function currentWindowOf(bot) {
    if (!state.window || state.windowId === null) {
      throw new TaskError('no_open_window', '没有已打开的容器窗口，请先 container_open');
    }
    const open = bot.currentWindow === undefined ? state.window : (bot.currentWindow || null);
    if (open !== state.window) {
      clearWindow();
      throw new TaskError('no_open_window', '容器窗口已关闭或失效，请重新 container_open');
    }
    return state.window;
  }

  function requireWindowOf(bot, params, scope) {
    const windowId = readWindowId(params);
    const window = currentWindowOf(bot);
    if (state.windowId !== windowId) {
      throw new TaskError('no_open_window', 'window_id 与当前打开的窗口不一致，请重新 container_open');
    }
    if (scope && state.target) {
      assertWritable(scope, state.target, '操作容器');
      if (state.block) assertBlockWritable(scope, state.target, state.block, '操作容器');
    }
    return { window, windowId };
  }

  async function takeChunks(bot, window, item, count) {
    let left = count;
    let total = 0;
    while (left > 0) {
      const have = containerItemCount(window, item);
      if (have <= 0) {
        if (total === 0) {
          throw new TaskError('item_not_found', `容器中没有 ${item}`, { item });
        }
        break;
      }
      const n = Math.min(left, have, MAX_CHUNK);
      const res = await takeFromWindow(bot, session, window, item, n);
      total += res.taken;
      left -= res.taken;
      if (res.taken <= 0) break;
    }
    return { taken: total, remaining: containerItemCount(window, item) };
  }

  async function putChunks(bot, window, item, count) {
    const have = windowInventoryCount(window, item);
    if (have < count) {
      throw new TaskError('target_not_found', `背包中 ${item} 数量不足`, {
        item, need: count, have,
      });
    }
    const capacity = containerCapacity(window, item);
    if (capacity < count) {
      throw new TaskError('inventory_full', '容器空间不足', {
        item, requested: count, capacity,
      });
    }
    let left = count;
    let total = 0;
    while (left > 0) {
      const n = Math.min(left, MAX_CHUNK);
      const res = await putToWindow(bot, session, window, item, n);
      total += res.put;
      left -= res.put;
      if (res.put <= 0) break;
    }
    return { put: total, remaining: windowInventoryCount(window, item) };
  }

  const impl = {
    async container_open(params, meta = {}) {
      const pos = readBlockPos(params, '容器');
      const scope = meta.scope || normalizeScope(null);
      assertWritable(scope, pos, '打开容器');
      const bot = containerBot();
      const p = bot.entity && bot.entity.position;
      if (!p || !finite(p.x) || !finite(p.y) || !finite(p.z)) {
        throw new TaskError('not_connected', '读不到角色位置');
      }
      const dist = Math.hypot(p.x - (pos.x + 0.5), p.y - (pos.y + 0.5), p.z - (pos.z + 0.5));
      if (dist > reach + 1.5) {
        throw new TaskError('out_of_range', '容器超出触及范围', { target: pos, distance: dist });
      }
      const block = typeof bot.blockAt === 'function' ? bot.blockAt(vec(pos.x, pos.y, pos.z)) : null;
      if (!block) throw new TaskError('target_not_found', '目标方块不存在或未加载', { target: pos });
      const name = normalizeBlockName(block.name);
      if (!CONTAINER_BLOCKS.has(name)) {
        throw new TaskError('unsupported_target', `方块 ${name} 不是可存取容器`, { target: pos, block: name });
      }
      assertBlockWritable(scope, pos, name, '打开容器');
      if (state.window) {
        const previous = state.window;
        clearWindow();
        closeWindowQuiet(bot, previous);
      }
      const timeoutMs = readTimeout(params, meta, DEFAULT_OPEN_TIMEOUT_MS, 60000);
      const op = createOpSignal(meta, timeoutMs);
      let opening = null;
      try {
        throwIfAborted(op.signal);
        opening = openBlockWindow(bot, block, pos);
        const window = await raceAbort(op.signal, opening);
        throwIfAborted(op.signal);
        watchBot(bot);
        state.window = window;
        state.windowId = String(++windowSeq);
        state.target = pos;
        state.block = name;
        state.openedAt = Date.now();
        rememberWindow(pos, window);
        return {
          ok: true,
          target: { ...pos, block: name },
          window_id: state.windowId,
          window: summarizeWindow(window),
        };
      } catch (err) {
        if (op.signal.aborted) {
          if (opening) {
            Promise.resolve(opening).then((win) => {
              if (win) closeWindowQuiet(bot, win);
            }).catch(() => {});
          }
          clearWindow();
          throw abortError(op.signal);
        }
        throw normalizeError(err, { target: pos });
      } finally {
        op.cleanup();
      }
    },

    async container_take(params, meta = {}) {
      const item = readItem(params, 'container_take');
      const count = readCount(params, 1);
      readWindowId(params);
      const bot = containerBot();
      const scope = meta.scope || normalizeScope(null);
      const { window, windowId } = requireWindowOf(bot, params, scope);
      const timeoutMs = readTimeout(params, meta, DEFAULT_WINDOW_TIMEOUT_MS, 120000);
      const op = createOpSignal(meta, timeoutMs);
      try {
        throwIfAborted(op.signal);
        const result = await raceAbort(op.signal, takeChunks(bot, window, item, count));
        throwIfAborted(op.signal);
        rememberWindow(state.target, window);
        return {
          ok: true,
          window_id: windowId,
          item,
          taken: result.taken,
          remaining: result.remaining,
          window: summarizeWindow(window),
        };
      } catch (err) {
        if (op.signal.aborted) {
          cleanupCurrentWindow(bot);
          throw abortError(op.signal);
        }
        throw normalizeError(err, { item, window_id: windowId });
      } finally {
        op.cleanup();
      }
    },

    async container_put(params, meta = {}) {
      const item = readItem(params, 'container_put');
      const count = readCount(params, 1);
      readWindowId(params);
      const bot = containerBot();
      const scope = meta.scope || normalizeScope(null);
      const { window, windowId } = requireWindowOf(bot, params, scope);
      const timeoutMs = readTimeout(params, meta, DEFAULT_WINDOW_TIMEOUT_MS, 120000);
      const op = createOpSignal(meta, timeoutMs);
      try {
        throwIfAborted(op.signal);
        const result = await raceAbort(op.signal, putChunks(bot, window, item, count));
        throwIfAborted(op.signal);
        rememberWindow(state.target, window);
        return {
          ok: true,
          window_id: windowId,
          item,
          put: result.put,
          remaining: result.remaining,
          window: summarizeWindow(window),
        };
      } catch (err) {
        if (op.signal.aborted) {
          cleanupCurrentWindow(bot);
          throw abortError(op.signal);
        }
        throw normalizeError(err, { item, window_id: windowId });
      } finally {
        op.cleanup();
      }
    },

    async container_close(params, meta = {}) {
      const windowId = readWindowId(params);
      const bot = containerBot();
      const window = currentWindowOf(bot);
      if (state.windowId !== windowId) {
        throw new TaskError('no_open_window', 'window_id 与当前打开的窗口不一致');
      }
      const type = window.type || null;
      const timeoutMs = readTimeout(params, meta, DEFAULT_WINDOW_TIMEOUT_MS, 60000);
      const op = createOpSignal(meta, timeoutMs);
      try {
        throwIfAborted(op.signal);
        const closing = (async () => {
          if (typeof bot.closeWindow === 'function') {
            await bot.closeWindow(window);
          } else if (typeof window.close === 'function') {
            await window.close();
          } else {
            throw new TaskError('capability_unavailable', '执行器不支持关闭窗口');
          }
        })();
        await raceAbort(op.signal, closing);
        return { ok: true, closed: true, window_id: windowId, window_type: type };
      } catch (err) {
        if (op.signal.aborted) {
          cleanupCurrentWindow(bot);
          throw abortError(op.signal);
        }
        throw normalizeError(err, { window_id: windowId });
      } finally {
        if (state.windowId === windowId || state.window === window) {
          clearWindow();
          try {
            if (bot.currentWindow === window) bot.currentWindow = null;
          } catch (_) {
            // ignore
          }
        }
        op.cleanup();
      }
    },
  };

  return impl;
}

module.exports = {
  createContainerCapabilities,
  containerCapacity,
  containerItemCount,
  windowInventoryCount,
  MAX_COUNT,
};
