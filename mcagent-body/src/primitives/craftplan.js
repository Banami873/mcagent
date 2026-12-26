'use strict';

// 外部规划器薄适配：mineflayer-crafting-util 只用于生成多级合成计划（配方顺序与次数），
// 执行统一走本项目 craft 能力（primitives/craft.js 的窗口点击，绕开 26.3 下 bot.craft 的丢产物问题）；
// 不调用该包的 bot.craftPlan / bot.craftItem。规划器 0.5.0 的完成标记是 status === 'complete'。

const { TaskError } = require('../tasks/errors');

function bareItemName(name) {
  return String(name || '').replace(/^minecraft:/, '');
}

function itemIdByName(bot, name) {
  const key = bareItemName(name);
  const reg = bot && bot.registry;
  const item = reg && reg.itemsByName ? reg.itemsByName[key] : null;
  if (!item) throw new TaskError('item_not_found', `未知物品: ${name}`, { item: key });
  return item.id;
}

function itemNameById(bot, id) {
  const reg = bot && bot.registry;
  const it = reg && reg.items ? reg.items[id] : null;
  return it && it.name ? bareItemName(it.name) : null;
}

function namedItems(bot, list) {
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry) continue;
    const item = itemNameById(bot, entry.id);
    const count = Number(entry.count) || 0;
    if (!item || count <= 0) continue;
    out.push({ item, count });
  }
  return out;
}

function normalizePlan(bot, plan) {
  const steps = [];
  for (const step of Array.isArray(plan && plan.recipesToDo) ? plan.recipesToDo : []) {
    const result = step && step.recipe && step.recipe.result;
    const item = result ? itemNameById(bot, result.id) : null;
    const applications = Number(step && step.recipeApplications) || 0;
    const perCraft = result && Number(result.count) > 0 ? Number(result.count) : 1;
    if (!item || applications <= 0) continue;
    steps.push({ item, applications, per_craft: perCraft });
  }
  return {
    status: plan && plan.status === 'complete' ? 'complete' : 'failure',
    requires_crafting_table: Boolean(plan && plan.requiresCraftingTable),
    steps,
    items_created: namedItems(bot, plan && plan.itemsCreated),
    items_remaining: namedItems(bot, plan && plan.itemsRemaining),
    items_required_base: namedItems(bot, plan && plan.itemsRequiredBase),
  };
}

function planCraftInventory(bot, itemName, count) {
  if (!bot || typeof bot.planCraftInventory !== 'function') {
    throw new TaskError('capability_unavailable', '合成规划器未加载（mineflayer-crafting-util）');
  }
  const id = itemIdByName(bot, itemName);
  const plan = bot.planCraftInventory({ id, count });
  const out = normalizePlan(bot, plan);
  if (out.status !== 'complete' && typeof bot.planCraft === 'function') {
    // 库存约束下失败时规划器只回“还差目标物品本身”；再算一次无库存约束的基础材料清单供上层参考。
    try {
      const bare = bot.planCraft({ id, count }, { includeRecursion: true, multipleRecipes: true });
      const base = namedItems(bot, bare && bare.itemsRequiredBase);
      if (base.length > 0) out.items_required_base = base;
    } catch (_) {
      // 基础材料清单只是补充信息，取不到不影响主结果
    }
  }
  return out;
}

module.exports = { planCraftInventory, normalizePlan, itemIdByName, itemNameById, bareItemName };
