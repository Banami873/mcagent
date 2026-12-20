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

// 默认任务运行时：注册内置任务（move.to / inventory.unload / woodcut.gather），原语按启用集合交给内核。
function createTaskRuntime(options = {}) {
  const session = options.session;
  if (!session) throw new Error('createTaskRuntime requires session');
  const registry = options.registry || createRegistry();
  if (options.builtins !== false) registerBuiltinTasks(registry);
  const capabilities = options.capabilities instanceof Set
    ? new Set(options.capabilities)
    : parseCapabilities(options.capabilities);
  const executor = createCapabilityExecutor({ session });
  const observer = createObserver({ session });
  const kernel = createKernel({
    registry,
    capabilities,
    act: executor.act,
    observe: observer,
    settleMs: options.settleMs,
  });
  return { registry, capabilities, executor, observer, kernel };
}

module.exports = { createTaskRuntime, parseCapabilities };
