'use strict';

// L1 select_tool：优先用 mineflayer-tool 的 bot.tool.equipForBlock（自动选最佳工具/空手兜底）；
// 插件未加载时退回 pathfinder.bestHarvestTool + session.equip（旧行为，保持测试兼容）。

const { TaskError } = require('../tasks/errors');

function heldName(bot) {
  return bot && bot.heldItem && bot.heldItem.name ? String(bot.heldItem.name) : '';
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
      throw new TaskError('capability_unavailable', `工具选择失败: ${err && err.message ? err.message : 'unknown'}`);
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
    throw new TaskError('capability_unavailable', '上游寻路插件未提供 bestHarvestTool');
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
