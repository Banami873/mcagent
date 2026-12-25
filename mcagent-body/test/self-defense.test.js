'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { assessThreat, escapeTarget, createSelfDefense } = require('../src/self_defense');

const PRIORITY = { safety: 1000, self_preserve: 900, defense: 800 };

function botView(extra = {}) {
  return {
    health: 20,
    oxygenLevel: 20,
    entity: { position: { x: 0, y: 64, z: 0 } },
    entities: {},
    ...extra,
  };
}

function hostile(id, name, x, y, z) {
  return { [id]: { name, position: { x, y, z }, type: 'mob' } };
}

function fakeSession(bot, extra = {}) {
  const calls = { stop: 0, move: [], swim: [] };
  return {
    state: 'connected',
    dead: false,
    motion: null,
    bot,
    calls,
    stop() { calls.stop += 1; this.motion = null; },
    move(opts) { calls.move.push(opts); this.motion = { requestId: opts.request_id }; return Promise.resolve({ result: 'arrived' }); },
    swim(opts) { calls.swim.push(opts); this.motion = { requestId: opts.request_id }; return Promise.resolve({ result: 'arrived' }); },
    ...extra,
  };
}

function fakeKernel(extra = {}) {
  const calls = [];
  return {
    calls,
    stopAll(reason) { calls.push(reason); return Promise.resolve({ stopped: [], count: 0 }); },
    ...extra,
  };
}

test('assessThreat 健康且无敌对实体时返回 null', () => {
  const bot = botView({ entities: { a: { name: 'sheep', position: { x: 1, y: 64, z: 0 } } } });
  assert.equal(assessThreat(bot), null);
});

test('assessThreat 半径内敌对实体触发 defense，被动动物忽略', () => {
  const bot = botView({
    entities: {
      ...hostile('s', 'sheep', 1, 64, 0),
      ...hostile('z', 'zombie', 4, 64, 0),
      ...hostile('c', 'creeper', 12, 64, 0),
    },
  });
  const t = assessThreat(bot, { hostileRadius: 8 });
  assert.equal(t.level, 'defense');
  assert.equal(t.priority, PRIORITY.defense);
  assert.equal(t.reason, 'hostile_nearby');
  assert.equal(t.nearest.name, 'zombie');
  assert.equal(t.nearest.distance, 4);
});

test('assessThreat 低血触发 self_preserve，致命低血升级为 safety', () => {
  const low = assessThreat(botView({ health: 12 }));
  assert.equal(low.level, 'self_preserve');
  assert.equal(low.reason, 'low_health');
  const crit = assessThreat(botView({ health: 6, entities: hostile('z', 'zombie', 3, 64, 0) }));
  assert.equal(crit.level, 'safety');
  assert.equal(crit.priority, PRIORITY.safety);
  assert.equal(crit.reason, 'critical_health');
});

test('assessThreat 溺水触发 safety/drowning', () => {
  const t = assessThreat(botView({ oxygenLevel: 6 }));
  assert.equal(t.level, 'safety');
  assert.equal(t.priority, PRIORITY.safety);
  assert.equal(t.reason, 'drowning');
});

test('assessThreat 缺省字段不误报', () => {
  assert.equal(assessThreat({ entity: { position: { x: 0, y: 64, z: 0 } } }), null);
});

test('escapeTarget 远离威胁方向， drowning 向上浮', () => {
  const bot = botView({ entities: hostile('z', 'zombie', 5, 64, 0) });
  const t = assessThreat(bot, { hostileRadius: 8 });
  const esc = escapeTarget(bot, t, { escapeDistance: 8 });
  assert.equal(esc.via, 'move');
  assert.ok(esc.x < -1, `应向 -x 逃离，得到 x=${esc.x}`);
  assert.equal(esc.y, 64);

  const drown = assessThreat(botView({ oxygenLevel: 5 }));
  const surf = escapeTarget(botView({ oxygenLevel: 5 }), drown, {});
  assert.equal(surf.via, 'swim');
  assert.ok(surf.y > 64, '溺水应向上');
});

test('常驻自保：静止无敌对时触发抢占身体并逃离，无模型参与', async () => {
  const bot = botView({ entities: hostile('z', 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const kernel = fakeKernel();
  const defense = createSelfDefense({ session, kernel, options: { checkMs: 999999 } });

  const act = await defense.tick();
  assert.ok(act, '应触发自保');
  assert.equal(act.level, 'defense');
  assert.equal(act.reason, 'hostile_nearby');
  assert.deepEqual(kernel.calls, ['self_defense'], '应抢占任务内核');
  assert.equal(session.calls.stop, 1, '应停止在途移动');
  assert.equal(session.calls.move.length, 1);
  assert.equal(session.calls.move[0].request_id, 'self_defense');
  assert.ok(session.calls.move[0].x < -1, '应远离僵尸');
  assert.equal(defense.status().last.reason, 'hostile_nearby');
});

test('常驻自保：安全或断线/死亡时不动作', async () => {
  const safe = fakeSession(botView());
  const d1 = createSelfDefense({ session: safe, kernel: fakeKernel() });
  assert.equal(await d1.tick(), null);
  assert.equal(safe.calls.stop, 0);

  const offline = fakeSession(botView({ entities: hostile('z', 'zombie', 2, 64, 0) }), { state: 'disconnected' });
  const d2 = createSelfDefense({ session: offline, kernel: fakeKernel() });
  assert.equal(await d2.tick(), null);

  const dead = fakeSession(botView({ entities: hostile('z', 'zombie', 2, 64, 0) }), { dead: true });
  const d3 = createSelfDefense({ session: dead, kernel: fakeKernel() });
  assert.equal(await d3.tick(), null);
});

test('常驻自保：冷却内同/低优先级不重复，高优先级可打断', async () => {
  const bot = botView({ entities: hostile('z', 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const kernel = fakeKernel();
  let now = 1000;
  const defense = createSelfDefense({
    session, kernel,
    options: { cooldownMs: 5000, now: () => now },
  });
  await defense.tick();
  assert.equal(session.calls.move.length, 1);
  now += 1000;
  assert.equal(await defense.tick(), null, '冷却内不重复逃离');
  assert.equal(session.calls.move.length, 1);

  bot.health = 5; // 升级为 safety，应打断冷却
  const act = await defense.tick();
  assert.equal(act.level, 'safety');
  assert.equal(session.calls.move.length, 2);
});

test('常驻自保：正在逃离时不重复发起移动', async () => {
  const bot = botView({ entities: hostile('z', 'zombie', 3, 64, 0) });
  const session = fakeSession(bot, { motion: { requestId: 'self_defense' } });
  const kernel = fakeKernel();
  const defense = createSelfDefense({ session, kernel, options: {} });
  assert.equal(await defense.tick(), null);
  assert.equal(session.calls.move.length, 0);
});

test('常驻自保：溺水走 swim 上浮', async () => {
  const bot = botView({ oxygenLevel: 5 });
  const session = fakeSession(bot);
  const kernel = fakeKernel();
  const defense = createSelfDefense({ session, kernel, options: {} });
  const act = await defense.tick();
  assert.equal(act.reason, 'drowning');
  assert.equal(session.calls.swim.length, 1);
  assert.ok(session.calls.swim[0].y > 64);
  assert.equal(session.calls.move.length, 0);
});

test('start/stop 定时器可启停，stop 后不再触发', async () => {
  const bot = botView({ entities: hostile('z', 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const defense = createSelfDefense({
    session, kernel: fakeKernel(),
    options: { checkMs: 20, cooldownMs: 999999 },
  });
  defense.start();
  await new Promise((r) => setTimeout(r, 80));
  defense.stop();
  assert.ok(session.calls.move.length >= 1, '定时器应至少触发一次');
  const before = session.calls.move.length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(session.calls.move.length, before, 'stop 后不再触发');
});

test('Session 集成：spawn 启动常驻自保，威胁时抢占内核并经 status 暴露，quit 停止', async () => {
  const { createSession } = require('../src/session');
  const listeners = new Map();
  const kernel = fakeKernel();
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, onGround: true },
    health: 20,
    food: 20,
    oxygenLevel: 20,
    game: { gameMode: 'survival' },
    players: {},
    entities: hostile('z', 'zombie', 3, 64, 0),
    pathfinder: { goalCalls: [], stopCalls: 0, setGoal() {}, stop() {} },
    loadPlugin() {},
    chat() {},
    quit() {},
    once(e, fn) { listeners.set(e, [...(listeners.get(e) || []), fn]); },
    on(e, fn) { listeners.set(e, [...(listeners.get(e) || []), fn]); },
    removeListener() {},
    emit(e, arg) { for (const fn of [...(listeners.get(e) || [])]) fn(arg); },
    blockAt() { return null; },
    findBlocks() { return []; },
  };
  const session = createSession({
    createBot: () => bot,
    autoReconnect: false,
    selfDefenseCheckMs: 20,
    log: () => {},
  });
  session.kernel = kernel;
  session.start();
  bot.emit('spawn');
  assert.equal(session.state, 'connected');
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(kernel.calls, ['self_defense'], '自保应抢占任务内核');
  assert.equal(session.status().last_self_defense.reason, 'hostile_nearby');
  session.quit();
  assert.equal(session.selfDefense.status().last.reason, 'hostile_nearby');
});
