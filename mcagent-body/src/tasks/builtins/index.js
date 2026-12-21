'use strict';

const { registerMoveTo } = require('./move');
const { registerInventoryUnload } = require('./inventory');
const { registerWoodcutGather } = require('./woodcut');
const { registerTerrainFlatten } = require('./terrain');
const { registerBuildStructure } = require('./build');
const { registerCraftItem } = require('./craft');

function registerBuiltinTasks(registry) {
  registerMoveTo(registry);
  registerInventoryUnload(registry);
  registerWoodcutGather(registry);
  registerTerrainFlatten(registry);
  registerBuildStructure(registry);
  registerCraftItem(registry);
  return registry;
}

module.exports = { registerBuiltinTasks };
