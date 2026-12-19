'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createSession } = require('../src/session');

function fakeBot(extra = {}) {
  const listeners = new Map();
  let bot;
  bot = {
    entity: { position: { x: 0, y: 64, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, onGround: true },
    health: 20,
    food: 20,
    game: { gameMode: 'survival' },
    players: { Mono_official: {}, Alice: { entity: { position: { x: 5, y: 64, z: 0 } } } },
    pathfinder: {
      goalCalls: [],
      stopCalls: 0,
      setGoal(goal, dynamic) { this.goalCalls.push([goal, dynamic]); },
      stop() { this.stopCalls += 1; },
    },
    blocks: {},
    findBlocksResult: [],
    loadPlugin() {},
    chat() {},
    quit() {},
    once(e, fn) { listeners.set(e, [...(listeners.get(e) || []), fn]); },
    on(e, fn) { listeners.set(e, [...(listeners.get(e) || []), fn]); },
    removeListener(e, fn) { listeners.set(e, (listeners.get(e) || []).filter((f) => f !== fn)); },
    emit(e, arg) { for (const fn of [...(listeners.get(e) || [])]) fn(arg); },
    blockAt(pos) { return bot.blocks[`${pos.x},${pos.y},${pos.z}`] || null; },
    findBlocks() { return bot.findBlocksResult; },
    ...extra,
  };
  return bot;
}

function make(opts = {}) {
  let bot;
  const session = createSession({
    createBot: () => { bot = fakeBot(); return bot; },
    autoReconnect: false,
    ...opts,
  });
  session.start();
  bot.emit('spawn');
  return { session, bot };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('/follow 启动动态跟随并在 status 暴露距离/是否在范围内', () => {
  const { session, bot } = make();
  const res = session.follow('Alice', { range: 2, timeout_ms: 500 });
  assert.equal(res.following, true);
  assert.equal(res.player, 'Alice');
  assert.equal(bot.pathfinder.goalCalls[0][1], true, '动态目标需 setGoal(goal, true)');
  bot.entity.position = { x: 3.5, y: 64, z: 0 };
  const motion = session.status().motion;
  assert.equal(motion.type, 'follow');
  assert.equal(motion.player, 'Alice');
  assert.equal(motion.within, true);
  assert.ok(motion.distance <= 2);
  session.stop();
  assert.equal(session.status().motion, null);
  assert.equal(session.lastFollow.reason, 'stopped');
  assert.equal(bot.pathfinder.stopCalls >= 1, true);
});

test('/follow 忙时拒绝、玩家不存在报 player_not_found', () => {
  const { session } = make();
  assert.throws(() => session.follow('Ghost'), (e) => e.code === 'player_not_found');
  session.follow('Alice', { timeout_ms: 500 });
  assert.throws(() => session.follow('Alice'), (e) => e.code === 'busy');
  session.stop();
});

test('/follow 玩家离开后自动结束并记录原因', async () => {
  const { session, bot } = make();
  session.follow('Alice', { timeout_ms: 5000 });
  delete bot.players.Alice.entity;
  await wait(400);
  assert.equal(session.status().motion, null);
  assert.equal(session.lastFollow.reason, 'player_left');
});

test('危险监测：行进方向前方是岩浆时 1 秒内停并以 hazard 收口', async () => {
  const { session, bot } = make({ hazardCheckMs: 20 });
  bot.blocks['1,64,0'] = { name: 'lava' };
  // 回归：blockAt 必须收到 Vec3（有 floored 方法），传普通对象会让 prismarine-world 崩溃。
  const seenArgs = [];
  const realBlockAt = bot.blockAt;
  bot.blockAt = (pos) => { seenArgs.push(pos); return realBlockAt(pos); };
  const p = session.move({ x: 50, y: 64, z: 0, request_id: 'm-h' });
  bot.entity.velocity = { x: 1, y: 0, z: 0 };
  const res = await p;
  assert.equal(res.result, 'hazard');
  assert.equal(session.lastGuard.hazard.name, 'lava');
  assert.equal(session.lastGuard.stopped_motion, true);
  assert.equal(session.status().motion, null);
  assert.ok(bot.pathfinder.stopCalls >= 1);
  assert.ok(seenArgs.length > 0, '危险监测应调用 blockAt');
  assert.ok(seenArgs.every((pos) => typeof pos.floored === 'function'), 'blockAt 参数应为 Vec3 而非普通对象');
});

test('危险监测：前方无危险时不打断正常移动', async () => {
  const { session, bot } = make({ hazardCheckMs: 20 });
  const p = session.move({ x: 50, y: 64, z: 0, request_id: 'm-ok' });
  bot.entity.velocity = { x: 1, y: 0, z: 0 };
  await wait(80);
  assert.equal(session.status().motion !== null, true);
  session.stop();
  const res = await p;
  assert.equal(res.result, 'stopped');
  assert.equal(session.lastGuard, null);
});

test('/flee 找最近危险并向反方向逃开；无危险返回 no_threat', async () => {
  const { session, bot } = make({ hazardCheckMs: 9999 });
  assert.deepEqual(await session.flee(), { fled: false, reason: 'no_threat' });
  bot.findBlocksResult = [{ x: 3, y: 64, z: 0 }];
  const p = session.flee({ timeout_ms: 2000 });
  await wait(10);
  // 危险在 +x 方向 → 逃向 -x：移动目标 x 应为负数
  const goal = bot.pathfinder.goalCalls.at(-1)[0];
  assert.ok(goal.x < 0, `应朝远离危险方向移动，实际 goal.x=${goal.x}`);
  bot.entity.position = { x: -6, y: 64, z: 0 };
  bot.emit('goal_reached');
  const res = await p;
  assert.equal(res.fled, true);
  assert.equal(res.result, 'arrived');
  assert.equal(res.threat.x, 3);
});
