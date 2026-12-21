'use strict';

// L1 烧炼：打开熔炉，把输入物品与燃料放进对应槽位，等产物出来逐个取回。
// 只包薄外壳，底层用 mineflayer 的 openFurnace 窗口（putInput / putFuel / takeOutput / outputItem）。

const { TaskError } = require('../tasks/errors');
const { openBlockWindow, normalizeBlockName } = require('./container');

const SMELT_OUTPUT = Object.freeze({
  wet_sponge: 'sponge',
  sand: 'glass',
  red_sand: 'glass',
  cobblestone: 'stone',
  stone: 'smooth_stone',
  raw_iron: 'iron_ingot',
  raw_gold: 'gold_ingot',
  raw_copper: 'copper_ingot',
  clay_ball: 'brick',
  netherrack: 'nether_brick',
  oak_log: 'charcoal',
});

// 每个燃料能烧炼的物品数（煤/木炭 8 个，煤块 80 个，木板/木棍按 1 个估）。
const FUEL_PREFERENCE = Object.freeze([
  'coal', 'charcoal', 'coal_block', 'blaze_rod', 'oak_planks', 'spruce_planks', 'birch_planks', 'stick',
]);
const FUEL_BURN_ITEMS = Object.freeze({
  coal: 8, charcoal: 8, coal_block: 80, blaze_rod: 12,
  oak_planks: 1, spruce_planks: 1, birch_planks: 1, stick: 1,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stackList(bot, session, name) {
  const target = normalizeBlockName(name);
  let items = [];
  if (bot && bot.inventory && typeof bot.inventory.items === 'function') {
    try {
      items = bot.inventory.items() || [];
    } catch (_) {
      items = [];
    }
  }
  if ((!items || items.length === 0) && session && typeof session.inventory === 'function') {
    try {
      const inv = session.inventory();
      items = inv && Array.isArray(inv.items) ? inv.items : [];
    } catch (_) {
      items = [];
    }
  }
  return (items || []).filter((it) => it && normalizeBlockName(it.name) === target && (Number(it.count) || 0) > 0);
}

function totalCount(stacks) {
  return stacks.reduce((sum, it) => sum + (Number(it.count) || 0), 0);
}

async function smeltInFurnace(bot, session, opts = {}) {
  const item = String(opts.item || '').trim();
  const count = Number.isInteger(opts.count) && opts.count > 0 ? opts.count : 1;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 30000;
  const signal = opts.signal || null;
  const block = opts.block;
  if (!item) throw new TaskError('invalid_params', 'smelt 需要 item');
  if (!block) throw new TaskError('block_missing', '熔炉方块不存在或未加载', { target: opts.position || null });

  const inputStacks = stackList(bot, session, item);
  const have = totalCount(inputStacks);
  if (have <= 0) throw new TaskError('item_not_found', `背包中没有 ${item}`, { item });
  const n = Math.min(count, have);

  const fuelName = opts.fuel
    ? opts.fuel
    : FUEL_PREFERENCE.find((name) => totalCount(stackList(bot, session, name)) > 0) || null;
  if (!fuelName) throw new TaskError('missing_fuel', '背包里没有可用燃料', { item });
  const fuelStacks = stackList(bot, session, fuelName);
  const fuelHave = totalCount(fuelStacks);
  const perFuel = FUEL_BURN_ITEMS[normalizeBlockName(fuelName)] || 1;
  const fuelNeed = Math.max(1, Math.ceil(n / perFuel));
  if (fuelHave < fuelNeed) {
    throw new TaskError('missing_fuel', `燃料不足：需要 ${fuelNeed} 个 ${fuelName}`, {
      fuel: normalizeBlockName(fuelName), need: fuelNeed, have: fuelHave,
    });
  }

  const furnace = await openBlockWindow(bot, block, opts.position || null);
  try {
    const inputStack = inputStacks[0];
    const fuelStack = fuelStacks[0];
    if (inputStack.type === undefined || fuelStack.type === undefined) {
      throw new TaskError('capability_unavailable', '读不到物品类型，无法放入熔炉');
    }
    await furnace.putInput(inputStack.type, inputStack.metadata ?? null, n);
    await furnace.putFuel(fuelStack.type, fuelStack.metadata ?? null, fuelNeed);

    const deadline = Date.now() + timeoutMs;
    let collected = 0;
    while (collected < n) {
      if (signal && signal.aborted) throw new TaskError('cancelled', '烧炼已取消');
      const out = typeof furnace.outputItem === 'function' ? furnace.outputItem() : null;
      if (out && Number(out.count) > 0) {
        const took = Number(out.count) || 0;
        await furnace.takeOutput();
        collected += took;
        continue;
      }
      if (Date.now() > deadline) break;
      await sleep(100);
    }
    if (collected < n) {
      throw new TaskError('timeout', `烧炼超时：已产出 ${collected}/${n}`, { item: normalizeBlockName(item), expected: n, collected });
    }
    const output = SMELT_OUTPUT[normalizeBlockName(item)] || null;
    return {
      smelted: collected,
      input: normalizeBlockName(item),
      output,
      fuel: normalizeBlockName(fuelName),
      fuel_used: fuelNeed,
      verified: true,
    };
  } finally {
    if (typeof furnace.close === 'function') {
      try { await furnace.close(); } catch (_) { /* 关窗失败不影响结果 */ }
    }
  }
}

module.exports = {
  SMELT_OUTPUT,
  FUEL_PREFERENCE,
  FUEL_BURN_ITEMS,
  smeltInFurnace,
};
