'use strict';

// L1 select_tool：优先用 mineflayer-tool 的 bot.tool.equipForBlock（自动选最佳工具/空手兜底）；
// 插件未加载时退回 pathfinder.bestHarvestTool + session.equip（旧行为，保持测试兼容）。

const { TaskError } = require('../tasks/errors');

function heldName(bot) {
  return bot && bot.heldItem && bot.heldItem.name ? String(bot.heldItem.name) : '';
}

const TOOL_ORDER = {
  shovel: ['diamond_shovel', 'iron_shovel', 'stone_shovel', 'wooden_shovel'],
  pickaxe: ['diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe', 'wooden_pickaxe'],
  axe: ['diamond_axe', 'iron_axe', 'stone_axe', 'wooden_axe'],
};

function toolKindFor(blockName) {
  const name = String(blockName || '');
  if (/grass_block|dirt|sand|gravel|clay|snow|farmland|podzol|mycelium|mud/.test(name)) return 'shovel';
  if (/log|wood|planks?|leaves|stem|fungus/.test(name)) return 'axe';
  if (/stone|cobble|deepslate|ore|bricks?|concrete|andesite|granite|diorite|basalt/.test(name)) return 'pickaxe';
  return null;
}

async function manualEquip(session, block) {
  const kind = toolKindFor(block && block.name);
  if (!kind || !session || typeof session.equip !== 'function') return null;
  let items = [];
  try {
    const inv = await session.inventory();
    items = (inv && inv.items) || [];
  } catch (_) {
    return null;
  }
  const owned = new Set(items.map((it) => String((it && it.name) || '').replace(/^minecraft:/, '')));
  for (const name of TOOL_ORDER[kind]) {
    if (!owned.has(name)) continue;
    try {
      const res = await session.equip(name, 'hand');
      return { name, res };
    } catch (_) {
      continue;
    }
  }
  return null;
}

async function selectTool(bot, session, block, options = {}) {
  if (!block) throw new TaskError('block_missing', '目标方块不存在或未加载');
  const before = heldName(bot);

  if (bot.tool && typeof bot.tool.equipForBlock === 'function') {
    try {
      // requireHarvest=false：没有合适工具也允许空手（mineflayer-tool 的语义），
      // 是否允许空手挖由调用方在 scope/工具层决定。
      await bot.tool.equipForBlock(block, {
        requireHarvest: options.requireHarvest === true,
        getFromChest: false,
      });
    } catch (err) {
      if (err && (err.code === 'NoItem' || /NoItem/.test(String(err.message || '')))) {
        return { tool: null, changed: false, block: String(block.name || ''), reason: 'no_tool' };
      }
      // mineflayer-tool 在 26.3 带 components 的物品上可能失败；按方块类型手动选一把。
      const manual = await manualEquip(session, block);
      if (manual) {
        return {
          tool: manual.name,
          changed: manual.name !== before,
          block: String(block.name || ''),
          inventory: manual.res && manual.res.inventory,
        };
      }
      return {
        tool: null,
        changed: false,
        block: String(block.name || ''),
        reason: `tool_error: ${err && err.message ? err.message : 'unknown'}`,
      };
    }
    const after = heldName(bot);
    return {
      tool: after || null,
      changed: after !== before,
      block: String(block.name || ''),
    };
  }

  // 回退：pathfinder.bestHarvestTool（与 T2 旧实现一致）
  if (!bot.pathfinder || typeof bot.pathfinder.bestHarvestTool !== 'function') {
    const manual = await manualEquip(session, block);
    if (manual) {
      return {
        tool: manual.name,
        changed: manual.name !== before,
        block: String(block.name || ''),
        inventory: manual.res && manual.res.inventory,
      };
    }
    return { tool: null, changed: false, block: String(block.name || ''), reason: 'no_tool' };
  }
  const tool = bot.pathfinder.bestHarvestTool(block);
  if (!tool || !tool.name) {
    return { tool: null, changed: false, block: String(block.name || '') };
  }
  if (before === tool.name) {
    return { tool: tool.name, changed: false, block: String(block.name || '') };
  }
  const res = await session.equip(tool.name, 'hand');
  const after = heldName(bot);
  if (after !== tool.name) {
    throw new TaskError('verification_failed', '切换工具后主手与预期不符', {
      expected: tool.name, actual: after || null,
    });
  }
  return {
    tool: tool.name,
    changed: true,
    block: String(block.name || ''),
    inventory: res && res.inventory,
  };
}

module.exports = { selectTool };
