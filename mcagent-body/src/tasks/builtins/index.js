'use strict';

const { registerMoveTo } = require('./move');
const { registerInventoryUnload } = require('./inventory');
const { registerWoodcutGather } = require('./woodcut');
const { registerTerrainFlatten } = require('./terrain');
const { registerBuildStructure } = require('./build');
const { registerBuildDesign } = require('./build-design');
const { registerCraftItem } = require('./craft');
const { registerSmeltItem } = require('./smelt');
const { registerMineCollect } = require('./mine');
const { registerStorageDeposit, registerStorageWithdraw } = require('./storage');
const { registerFarmHarvest } = require('./farm');
const { registerBreedAnimals, registerShearSheep } = require('./livestock');
const { registerEnsureItem } = require('./ensure');
const { registerItemGive } = require('./give');
const { registerPlaceStation } = require('./station');
const { registerOrganize } = require('./organize');

function registerBuiltinTasks(registry, options = {}) {
  registerMoveTo(registry);
  registerInventoryUnload(registry);
  registerWoodcutGather(registry);
  registerTerrainFlatten(registry);
  registerBuildStructure(registry);
  registerBuildDesign(registry, options);
  registerCraftItem(registry);
  registerSmeltItem(registry);
  registerMineCollect(registry);
  registerStorageDeposit(registry);
  registerStorageWithdraw(registry);
  registerFarmHarvest(registry);
  registerBreedAnimals(registry);
  registerShearSheep(registry);
  registerEnsureItem(registry);
  registerItemGive(registry);
  registerPlaceStation(registry);
  registerOrganize(registry);
  return registry;
}

module.exports = { registerBuiltinTasks };
