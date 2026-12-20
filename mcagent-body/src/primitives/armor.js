'use strict';

// L1 armor：优先用 mineflayer-armor-manager 的 bot.armorManager.equipAll（自动穿/升级护甲）；
// 指定具体物品或非护甲槽时仍走 session.equip（mineflayer 内置）。

const { TaskError } = require('../tasks/errors');
const { sanitizeContainer } = require('./item_compat');

const ARMOR_DESTINATIONS = new Set(['head', 'torso', 'legs', 'feet']);

async function equipArmor(bot, session, item, destination) {
  if (ARMOR_DESTINATIONS.has(destination) && !item) {
    if (!bot.armorManager || typeof bot.armorManager.equipAll !== 'function') {
      throw new TaskError('capability_unavailable', '护甲管理插件未加载');
    }
    try {
      sanitizeContainer(bot.inventory);
      await bot.armorManager.equipAll();
    } catch (err) {
      throw new TaskError('verification_failed', `自动穿甲失败: ${err && err.message ? err.message : 'unknown'}`);
    }
    return { equipped: null, destination, via: 'armor-manager' };
  }
  return session.equip(item, destination);
}

module.exports = { equipArmor, ARMOR_DESTINATIONS };
