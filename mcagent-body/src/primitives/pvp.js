'use strict';

// @nxg-org/mineflayer-custom-pvp（SwordPvp）接入。
// 26.1+ 协议把 use_entity(mouse=1) 拆成独立的 attack 包；上游 lib/util/customAttack.js
// 仍写旧包，在 26.3 上攻击不生效。这里把它的 attack 改走 mineflayer 自带 bot.attack
// （已按协议分支并附带摆臂），其余走位/跳劈/连击/后撤使用插件默认配置。

function patchAttackPacket(customAttack) {
  if (!customAttack || typeof customAttack.attack !== 'function') return false;
  customAttack.attack = (bot, target, swing = true) => bot.attack(target, swing);
  return true;
}

function loadCustomPvp(bot, { requireFn = require, log = () => {} } = {}) {
  if (!bot || typeof bot.loadPlugin !== 'function') return false;
  try {
    const customAttack = requireFn('@nxg-org/mineflayer-custom-pvp/lib/util/customAttack');
    patchAttackPacket(customAttack);
    if (!bot.swordpvp) {
      const mod = requireFn('@nxg-org/mineflayer-custom-pvp');
      const plugin = mod && (mod.default || mod.plugin || mod);
      if (typeof plugin !== 'function') return false;
      bot.loadPlugin(plugin);
    }
    return Boolean(bot.swordpvp);
  } catch (err) {
    log(`plugin custom-pvp load failed: ${err && err.message ? err.message : String(err)}`);
    return false;
  }
}

module.exports = { patchAttackPacket, loadCustomPvp };
