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

// 26.3 fork 下插件两处默认假设不成立：
// - 实体射线可见性判定在平地/近身也会误判 visible=false，拦住绝大多数挥击（服务端本身校验触及距离）；
// - 敌对生物没有盾牌，读 target.metadata[8] 的盾牌检测在 26.3 元数据格式下无意义且可能抛错。
function configureSwordPvp(bot) {
  const sp = bot && bot.swordpvp;
  if (!sp || !sp.options) return false;
  if (sp.options.genericConfig) sp.options.genericConfig.hitThroughWalls = true;
  if (sp.options.shieldDisableConfig) sp.options.shieldDisableConfig.enabled = false;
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
    if (bot.swordpvp) configureSwordPvp(bot);
    return Boolean(bot.swordpvp);
  } catch (err) {
    log(`plugin custom-pvp load failed: ${err && err.message ? err.message : String(err)}`);
    return false;
  }
}

module.exports = { patchAttackPacket, configureSwordPvp, loadCustomPvp };
