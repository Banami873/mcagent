'use strict';

const { createRegistry } = require('./registry');
const { createKernel } = require('./kernel');
const { registerBuiltinTasks } = require('./builtins');
const {
  ALL_CAPABILITIES,
  DEFAULT_ENABLED_CAPABILITIES,
  createCapabilityExecutor,
  createObserver,
} = require('../capabilities');
const { createL2Actions } = require('../skills/l2');
const { createNeedBoard } = require('./needs');

function parseCapabilities(raw) {
  if (raw === undefined || raw === null) return new Set(DEFAULT_ENABLED_CAPABILITIES);
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  const allowed = new Set(ALL_CAPABILITIES);
  const out = new Set();
  for (const item of items) {
    const name = String(item || '').trim();
    if (name && allowed.has(name)) out.add(name);
  }
  return out;
}

// 默认任务运行时：注册内置任务（move.to / inventory.unload / woodcut.gather /
// terrain.flatten / build.structure / build.design / craft.item），原语按启用集合交给内核。
function createTaskRuntime(options = {}) {
  const session = options.session;
  if (!session) throw new Error('createTaskRuntime requires session');
  const registry = options.registry || createRegistry();
  if (options.builtins !== false) registerBuiltinTasks(registry, { buildPlansDir: options.buildPlansDir });
  const capabilities = options.capabilities instanceof Set
    ? new Set(options.capabilities)
    : parseCapabilities(options.capabilities);
  const executor = createCapabilityExecutor({ session, ledger: options.ledger || null });
  const observer = createObserver({ session });
  const l2 = createL2Actions({ session, act: executor.act, observe: observer, ledger: options.ledger || null });
  const kernel = createKernel({
    registry,
    capabilities,
    act: executor.act,
    observe: observer,
    settleMs: options.settleMs,
    ledger: options.ledger || null,
    ...(options.resultText !== undefined ? { resultText: options.resultText } : {}),
  });
  // 缺料请求板：订阅内核 materials_needed 事件，供 HTTP 路由 / 外部脚本 / 聊天播报消费。
  const needs = options.needs || createNeedBoard();
  kernel.onEvent((ev) => {
    if (ev && ev.type === 'materials_needed' && ev.request) needs.add(ev.request);
  });
  return { registry, capabilities, executor, observer, l2, kernel, needs, ledger: options.ledger || null };
}

module.exports = { createTaskRuntime, parseCapabilities };
