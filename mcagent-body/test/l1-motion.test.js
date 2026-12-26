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

test('/turn 转向指定点并返回朝向角；非法坐标报 invalid_target', async () => {
  const { session, bot } = make();
  const looked = [];
  bot.lookAt = async (vec, force) => { looked.push([vec, force]); bot.entity.yaw = Math.PI / 2; bot.entity.pitch = 0; };
  bot.controls = {};
  bot.setControlState = (k, v) => { bot.controls[k] = v; };
  bot.getControlState = (k) => Boolean(bot.controls[k]);
  const res = await session.turn({ x: 5, y: 64, z: 0 });
  assert.equal(looked.length, 1);
  assert.equal(typeof looked[0][0].floored, 'function');
  assert.equal(looked[0][1], true);
  assert.equal(Math.round(res.yaw_deg), 90);
  assert.equal(res.looked_at.x, 5);
  await assert.rejects(() => session.turn({ x: 'a', y: 64, z: 0 }), (e) => e.code === 'invalid_target');
});

test('/move sneak=true 潜行期间保持 sneak 控制并在收口时释放', async () => {
  const { session, bot } = make();
  bot.controls = {};
  bot.setControlState = (k, v) => { bot.controls[k] = v; };
  bot.getControlState = (k) => Boolean(bot.controls[k]);
  const p = session.move({ x: 5, y: 64, z: 0, range: 1, timeout_ms: 1000, sneak: true, request_id: 'sneak-1' });
  assert.equal(bot.controls.sneak, true);
  assert.equal(session.status().self.sneak, true);
  bot.entity.position = { x: 4.5, y: 64, z: 0 };
  bot.emit('goal_reached');
  const res = await p;
  assert.equal(res.result, 'arrived');
  assert.equal(bot.controls.sneak, false);
  assert.equal(session.status().self.sneak, false);
});

test('/move sneak 非布尔值报 invalid_option', async () => {
  const { session } = make();
  await assert.rejects(() => session.move({ x: 1, y: 64, z: 0, sneak: 'yes' }), (e) => e.code === 'invalid_option');
});

test('status.self 暴露朝向角与在水状态', () => {
  const { session, bot } = make();
  bot.entity.yaw = -Math.PI / 2;
  bot.entity.pitch = 0;
  bot.entity.isInWater = true;
  bot.controls = {};
  bot.getControlState = (k) => Boolean(bot.controls[k]);
  const self = session.status().self;
  assert.equal(Math.round(self.yaw_deg), -90);
  assert.equal(self.in_water, true);
});

test('/move sneak=true 时禁用冲刺：movements.allowSprinting=false 且不保留 sprint 控制', async () => {
  const { session, bot } = make();
  bot.controls = { sprint: true };
  bot.setControlState = (k, v) => { bot.controls[k] = v; };
  bot.getControlState = (k) => Boolean(bot.controls[k]);
  bot.pathfinder.movements = { allowSprinting: true };
  const p = session.move({ x: 5, y: 64, z: 0, range: 1, timeout_ms: 1000, sneak: true, request_id: 'sneak-2' });
  assert.equal(bot.pathfinder.movements.allowSprinting, false);
  assert.equal(bot.controls.sprint, false);
  assert.equal(bot.controls.sneak, true);
  bot.entity.position = { x: 4.5, y: 64, z: 0 };
  bot.emit('goal_reached');
  const res = await p;
  assert.equal(res.result, 'arrived');
  assert.equal(bot.pathfinder.movements.allowSprinting, true, '结束后恢复冲刺能力');
  assert.equal(bot.controls.sneak, false);
});

test('/swim 按住前进到达后释放控制并返回 arrived', async () => {
  const { session, bot } = make();
  bot.controls = {};
  bot.setControlState = (k, v) => { bot.controls[k] = v; };
  bot.getControlState = (k) => Boolean(bot.controls[k]);
  bot.lookAt = async () => {};
  bot.entity.isInWater = true;
  bot.entity.height = 1.62;
  const p = session.swim({ x: 6, y: 64, z: 0, range: 1, timeout_ms: 2000, request_id: 'swim-1' });
  await wait(150);
  assert.equal(bot.controls.forward, true);
  assert.equal(bot.controls.jump, true);
  assert.equal(session.status().motion.type, 'swim');
  bot.entity.position = { x: 5.5, y: 64, z: 0 };
  const res = await p;
  assert.equal(res.result, 'arrived');
  assert.equal(bot.controls.forward, false);
  assert.equal(bot.controls.jump, false);
  assert.equal(session.status().motion, null);
});

test('/swim 超时返回 timeout、叫停返回 stopped、未连接报 not_connected', async () => {
  const { session, bot } = make();
  bot.controls = {};
  bot.setControlState = (k, v) => { bot.controls[k] = v; };
  bot.getControlState = (k) => Boolean(bot.controls[k]);
  bot.lookAt = async () => {};
  const p = session.swim({ x: 100, y: 64, z: 0, range: 1, timeout_ms: 200, request_id: 'swim-to' });
  const res = await p;
  assert.equal(res.result, 'timeout');
  assert.equal(bot.controls.forward, false);

  const p2 = session.swim({ x: 100, y: 64, z: 0, timeout_ms: 5000, request_id: 'swim-stop' });
  await wait(50);
  session.stop();
  const res2 = await p2;
  assert.equal(res2.result, 'stopped');

  await assert.rejects(() => session.swim({ x: 'a', y: 64, z: 0 }), (e) => e.code === 'invalid_target');
  const s2 = createSession({ createBot: () => fakeBot(), autoReconnect: false });
  await assert.rejects(() => s2.swim({ x: 1, y: 64, z: 0 }), (e) => e.code === 'not_connected');
});

test('/walk_through_door 开门后直线穿过门洞，仅操作指定门方块', async () => {
  const { session, bot } = make();
  bot.controls = {};
  bot.setControlState = (k, v) => { bot.controls[k] = v; };
  bot.getControlState = (k) => Boolean(bot.controls[k]);
  bot.lookAt = async () => {};
  bot.entity.height = 1.62;
  bot.entity.position = { x: 14.5, y: 64, z: 0.5 };
  const door = {
    name: 'oak_door',
    position: { x: 16, y: 64, z: 0 },
    _props: { open: false },
    getProperties() { return this._props; },
  };
  bot.blocks['16,64,0'] = door;
  const activated = [];
  bot.activateBlock = async (b) => { activated.push(b); b._props.open = true; };
  const p = session.walkThroughDoor({ x: 16, y: 64, z: 0, to_x: 18, to_y: 64, to_z: 0.5, timeout_ms: 2000 });
  await wait(500);
  assert.equal(activated.length, 1, '只按一次门');
  // 走到门另一侧
  bot.entity.position = { x: 17.7, y: 64, z: 0.5 };
  const res = await p;
  assert.equal(res.result, 'passed');
  assert.equal(res.passed, true);
  assert.equal(res.door_open, true);
  assert.equal(bot.controls.forward, false);
  assert.equal(session.status().motion, null);
});

test('/walk_through_door 远处拒绝、非门方块拒绝、门开不了返回 door_not_open', async () => {
  const { session, bot } = make();
  bot.controls = {};
  bot.setControlState = (k, v) => { bot.controls[k] = v; };
  bot.entity.position = { x: 0.5, y: 64, z: 0.5 };
  bot.blocks['16,64,0'] = { name: 'oak_door', position: { x: 16, y: 64, z: 0 }, getProperties: () => ({ open: false }) };
  bot.blocks['2,64,0'] = { name: 'stone', position: { x: 2, y: 64, z: 0 }, getProperties: () => ({}) };
  bot.blocks['3,64,0'] = { name: 'oak_door', position: { x: 3, y: 64, z: 0 }, getProperties: () => ({ open: false }) };
  await assert.rejects(() => session.walkThroughDoor({ x: 16, y: 64, z: 0, to_x: 18, to_y: 64, to_z: 0 }), (e) => e.code === 'out_of_range');
  await assert.rejects(() => session.walkThroughDoor({ x: 2, y: 64, z: 0, to_x: 4, to_y: 64, to_z: 0 }), (e) => e.code === 'not_interactable');
  await assert.rejects(() => session.walkThroughDoor({ x: 'a', y: 64, z: 0, to_x: 4, to_y: 64, to_z: 0 }), (e) => e.code === 'invalid_target');
  bot.entity.position = { x: 2.5, y: 64, z: 0.5 };
  bot.activateBlock = async () => {};
  const res = await session.walkThroughDoor({ x: 3, y: 64, z: 0, to_x: 5, to_y: 64, to_z: 0.5, timeout_ms: 2500 });
  assert.equal(res.result, 'door_not_open');
  assert.equal(res.passed, false);
});

test('/move 目标已在范围内直接到达，不触发寻路', async () => {
  const { session, bot } = make();
  bot.entity.position = { x: 0.5, y: 64, z: 0.5 };
  const res = await session.move({ x: 1, y: 64, z: 0, range: 2, timeout_ms: 1000, request_id: 'near-1' });
  assert.equal(res.result, 'arrived');
  assert.equal(res.request_id, 'near-1');
  assert.equal(bot.pathfinder.goalCalls.length, 0);
  assert.equal(session.status().motion, null);
});

test('/move 空路径非成功状态（partial）重试一次后收口 no_path', async () => {
  const { session, bot } = make();
  const p = session.move({ x: 50, y: 64, z: 0, range: 1, timeout_ms: 2000, request_id: 'empty-path' });
  bot.emit('path_update', { status: 'partial', path: [] });
  await wait(20);
  bot.emit('path_update', { status: 'partial', path: [] });
  const res = await p;
  assert.equal(res.result, 'no_path');
});

test('/swim 水平已对齐但目标在上方时继续上浮直到进入范围', async () => {
  const { session, bot } = make();
  bot.controls = {};
  bot.setControlState = (k, v) => { bot.controls[k] = v; };
  bot.getControlState = (k) => Boolean(bot.controls[k]);
  bot.lookAt = async () => {};
  bot.entity.isInWater = true;
  bot.entity.height = 1.62;
  bot.entity.position = { x: 0, y: 60, z: 0 };
  const p = session.swim({ x: 0, y: 64, z: 0, range: 1, timeout_ms: 2000, request_id: 'swim-up' });
  await wait(150);
  assert.equal(bot.controls.forward, true, '不应在水平对齐时立刻收口');
  assert.equal(bot.controls.jump, true);
  assert.equal(session.status().motion.type, 'swim');
  bot.entity.position = { x: 0, y: 63, z: 0 };
  const res = await p;
  assert.equal(res.result, 'arrived');
  assert.equal(bot.controls.forward, false);
  assert.equal(bot.controls.jump, false);
});
