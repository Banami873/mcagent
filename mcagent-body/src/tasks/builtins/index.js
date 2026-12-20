'use strict';

const { registerMoveTo } = require('./move');
const { registerInventoryUnload } = require('./inventory');
const { registerWoodcutGather } = require('./woodcut');

function registerBuiltinTasks(registry) {
  registerMoveTo(registry);
  registerInventoryUnload(registry);
  registerWoodcutGather(registry);
  return registry;
}

module.exports = { registerBuiltinTasks };
