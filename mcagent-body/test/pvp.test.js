'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { patchAttackPacket, loadCustomPvp } = require('../src/primitives/pvp');

test('patchAttackPacket 把 custom-pvp 的旧 use_entity 攻击改走 bot.attack', () => {
  const customAttack = { attack() { throw new Error('legacy'); } };
  const calls = [];
  const bot = { attack(target, swing) { calls.push([target, swing]); } };
  assert.equal(patchAttackPacket(customAttack), true);
  customAttack.attack(bot, { id: 3 }, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].id, 3);
  assert.equal(calls[0][1], false);
  assert.equal(patchAttackPacket(null), false);
});

test('loadCustomPvp 先打攻击包补丁再加载插件；已加载时不重复 loadPlugin', () => {
  const customAttack = { attack() {} };
  let loads = 0;
  const plugin = (b) => {
    loads += 1;
    b.swordpvp = { attack() {}, stop() {} };
  };
  const bot = { attack() {}, loadPlugin(p) { p(bot); } };
  const req = (id) => (id.endsWith('customAttack') ? customAttack : { default: plugin });
  assert.equal(loadCustomPvp(bot, { requireFn: req }), true);
  assert.equal(loads, 1);
  assert.equal(typeof bot.swordpvp.attack, 'function');
  const before = bot.swordpvp;
  assert.equal(loadCustomPvp(bot, { requireFn: req }), true);
  assert.equal(loads, 1, '重复调用不重复 loadPlugin');
  assert.equal(bot.swordpvp, before);
  // 加载失败只记日志，不影响调用方
  const logs = [];
  assert.equal(loadCustomPvp({ loadPlugin() { throw new Error('boom'); } }, {
    requireFn: req, log: (m) => logs.push(m),
  }), false);
  assert.ok(logs.some((m) => m.includes('custom-pvp load failed')));
});

test('loadCustomPvp 配置插件：不靠客户端射线拦截挥击、关闭盾牌元数据检测', () => {
  const customAttack = { attack() {} };
  const plugin = (b) => {
    b.swordpvp = {
      attack() {}, stop() {},
      options: { genericConfig: { hitThroughWalls: false }, shieldDisableConfig: { enabled: true } },
    };
  };
  const bot = { attack() {}, loadPlugin(p) { p(bot); } };
  const req = (id) => (id.endsWith('customAttack') ? customAttack : { default: plugin });
  assert.equal(loadCustomPvp(bot, { requireFn: req }), true);
  assert.equal(bot.swordpvp.options.genericConfig.hitThroughWalls, true);
  assert.equal(bot.swordpvp.options.shieldDisableConfig.enabled, false);
});
