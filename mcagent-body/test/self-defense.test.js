'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { assessThreat, escapeTarget, evaluateEngagement, createSelfDefense } = require('../src/self_defense');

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
    pause(reason) { calls.push(reason); return Promise.resolve({ paused: true, run_id: 'task-1', task: 'user.walk' }); },
    resume(reason) { calls.push(reason); return Promise.resolve({ resumed: true, run_id: 'task-1', task: 'user.walk' }); },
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

test('stop 中止在途自动反击并清掉暂停与进行中状态，不触发回退撤离', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const signals = [];
  let now = 1000;
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params, meta) => {
      signals.push(meta.signal);
      return new Promise((resolve, reject) => {
        meta.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('原语已取消'), { code: 'cancelled' }));
        }, { once: true });
      });
    },
    options: { counterAttack: true, cooldownMs: 60000, now: () => now },
  });
  const first = await defense.tick();
  assert.equal(first.attack.in_flight, true);
  assert.equal(defense.status().paused.run_id, 'task-1');
  await flush();
  assert.equal(signals.length, 1);

  defense.stop();
  assert.equal(signals[0].aborted, true, 'stop 应中止在途反击');
  assert.equal(signals[0].reason, 'stop');
  assert.equal(defense.status().paused, null, 'stop 应清掉暂停标记');
  assert.equal(defense.status().attack.outcome, 'aborted_stop');
  assert.equal(defense.status().last.attack.in_flight, undefined);
  await flush();
  assert.equal(session.calls.move.length, 0, 'stop 中止后不触发回退撤离');

  bot.entities = hostileWithId(7, 'zombie', 3, 64, 0);
  now += 60000;
  const again = await defense.tick();
  assert.equal(again.attack.in_flight, true, '停止后可重新发起反击，不残留 attacking');
  await flush();
  assert.equal(signals.length, 2);
  defense.stop();
  await flush();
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

test('escapeTarget 主方向落点是岩浆时改选安全偏转方向', () => {
  const bot = botView({ entities: hostile('z', 'zombie', 5, 64, 0) });
  // 主方向为 -x（8 格外 x=-8）；把该落点与脚底都设为岩浆
  const blocks = {
    '-8,64,0': { name: 'lava', solid: false },
    '-8,63,0': { name: 'lava', solid: false },
  };
  // 其余所有候选落点默认给实心草方块支撑
  bot.blockAt = (pos) => {
    const key = `${Math.round(pos.x)},${Math.round(pos.y)},${Math.round(pos.z)}`;
    if (blocks[key]) return blocks[key];
    if (key.endsWith(',63,0') || /,63,-\d+$/.test(key) || /,63,\d+$/.test(key)) {
      return { name: 'grass_block', solid: true };
    }
    return { name: 'air', solid: false };
  };
  const t = assessThreat(bot, { hostileRadius: 8 });
  const esc = escapeTarget(bot, t, { escapeDistance: 8 });
  assert.equal(esc.via, 'move');
  assert.notEqual(`${esc.x},${esc.y},${esc.z}`, '-8,64,0', '不应选岩浆落点');
  assert.equal(esc.landing, 'safe');
  assert.ok(esc.x < -1, '仍应大致远离僵尸');
});

test('escapeTarget 所有候选都危险时退回主方向，不阻塞逃生', () => {
  const bot = botView({ entities: hostile('z', 'zombie', 5, 64, 0) });
  bot.blockAt = () => ({ name: 'lava', solid: false });
  const t = assessThreat(bot, { hostileRadius: 8 });
  const esc = escapeTarget(bot, t, { escapeDistance: 8 });
  assert.equal(esc.x, -8);
  assert.equal(esc.z, 0);
  assert.equal(esc.landing, 'fallback');
});

test('escapeTarget 无 blockAt 时不校验落点，保持原行为', () => {
  const bot = botView({ entities: hostile('z', 'zombie', 5, 64, 0) });
  const t = assessThreat(bot, { hostileRadius: 8 });
  const esc = escapeTarget(bot, t, { escapeDistance: 8 });
  assert.equal(esc.x, -8);
  assert.equal(esc.landing, 'unchecked');
});

test('escapeTarget 溺水仍走 swim 上浮，不受落点校验影响', () => {
  const bot = botView({ oxygenLevel: 5 });
  bot.blockAt = () => ({ name: 'water', solid: false });
  const t = assessThreat(bot);
  const esc = escapeTarget(bot, t, {});
  assert.equal(esc.via, 'swim');
  assert.ok(esc.y > 64);
});

// 真实 mineflayer/prismarine-block 没有 solid 字段，用 boundingBox（'block'/'empty'）判定实心。
function realBlock(name) {
  const empty = name === 'air' || name === 'water' || name === 'lava' || name === 'grass';
  return { name, boundingBox: empty ? 'empty' : 'block', transparent: empty, diggable: name !== 'air' };
}

// 构造世界：默认每列 y=63 是草方块、y=64/65 是空气；overrides 按 "x,y,z" 覆盖。
function realWorld(overrides = {}) {
  return (pos) => {
    const x = Math.round(pos.x);
    const y = Math.round(pos.y);
    const z = Math.round(pos.z);
    const key = `${x},${y},${z}`;
    if (overrides[key]) return realBlock(overrides[key]);
    if (y === 63) return realBlock('grass_block');
    return realBlock('air');
  };
}

test('escapeTarget 真实方块形状：主方向悬空（脚下是空气）改选有支撑方向', () => {
  const bot = botView({ entities: hostile('z', 'zombie', 5, 64, 0) });
  // 主方向 -x 落点 (-8,64,0) 的脚底 (-8,63,0) 是空气（悬崖）
  bot.blockAt = realWorld({ '-8,63,0': 'air' });
  const t = assessThreat(bot, { hostileRadius: 8 });
  const esc = escapeTarget(bot, t, { escapeDistance: 8 });
  assert.equal(esc.landing, 'safe');
  assert.notEqual(`${esc.x},${esc.z}`, '-8,0', '不应选悬空落点');
  assert.ok(esc.x < -1, '仍应大致远离僵尸');
});

test('escapeTarget 真实方块形状：全部候选都悬空时退回主方向', () => {
  const bot = botView({ entities: hostile('z', 'zombie', 5, 64, 0) });
  bot.blockAt = (pos) => {
    if (Math.round(pos.y) === 64) return realBlock('air');
    return realBlock('air');
  };
  const t = assessThreat(bot, { hostileRadius: 8 });
  const esc = escapeTarget(bot, t, { escapeDistance: 8 });
  assert.equal(esc.x, -8);
  assert.equal(esc.z, 0);
  assert.equal(esc.landing, 'fallback');
});

test('escapeTarget fallback 时从水平落点向下找第一处可站立地面', () => {
  const bot = botView({ entity: { position: { x: 0, y: 92, z: 0 } }, entities: hostile('z', 'zombie', 5, 92, 0) });
  // 水平落点 y=92 的脚底 y=91 全是空气（悬空），下方 y=90 是可站立地面（支撑在 y=89）
  bot.blockAt = (pos) => {
    if (Math.round(pos.y) === 89) return realBlock('grass_block');
    return realBlock('air');
  };
  const t = assessThreat(bot, { hostileRadius: 8 });
  const esc = escapeTarget(bot, t, { escapeDistance: 8 });
  assert.equal(esc.landing, 'fallback');
  assert.equal(esc.x, -8);
  assert.equal(esc.z, 0);
  assert.equal(esc.y, 90, 'fallback 目标应下探到可站立地面 y=90');
});

test('escapeTarget fallback 时下方找不到任何地面仍退回原脚底 y', () => {
  const bot = botView({ entity: { position: { x: 0, y: 92, z: 0 } }, entities: hostile('z', 'zombie', 5, 92, 0) });
  bot.blockAt = () => realBlock('air');
  const t = assessThreat(bot, { hostileRadius: 8 });
  const esc = escapeTarget(bot, t, { escapeDistance: 8 });
  assert.equal(esc.landing, 'fallback');
  assert.equal(esc.x, -8);
  assert.equal(esc.z, 0);
  assert.equal(esc.y, 92, '找不到地面时保持原脚底 y，不阻塞逃生');
});

test('escapeTarget 主方向安全时仍返回 landing:safe 且 y 不变', () => {
  const bot = botView({ entity: { position: { x: 0, y: 92, z: 0 } }, entities: hostile('z', 'zombie', 5, 92, 0) });
  bot.blockAt = realWorld({ '-8,91,0': 'grass_block' });
  const t = assessThreat(bot, { hostileRadius: 8 });
  const esc = escapeTarget(bot, t, { escapeDistance: 8 });
  assert.equal(esc.landing, 'safe');
  assert.equal(esc.x, -8);
  assert.equal(esc.z, 0);
  assert.equal(esc.y, 92);
});

test('escapeTarget 真实方块形状：主方向脚/头被实心方块堵住改选方向', () => {
  const blocked = { '-8,64,0': 'stone', '-8,65,0': 'stone' };
  for (const overrides of [blocked, { '-8,64,0': 'air', '-8,65,0': 'stone' }]) {
    const bot = botView({ entities: hostile('z', 'zombie', 5, 64, 0) });
    bot.blockAt = realWorld(overrides);
    const t = assessThreat(bot, { hostileRadius: 8 });
    const esc = escapeTarget(bot, t, { escapeDistance: 8 });
    assert.equal(esc.landing, 'safe');
    assert.notEqual(`${esc.x},${esc.z}`, '-8,0', '不应选实心堵住的落点');
  }
});

test('escapeTarget 真实方块形状：主方向落点脚部是水（浅水）改选干燥方向', () => {
  const bot = botView({ entities: hostile('z', 'zombie', 5, 64, 0) });
  // 水下是沙子（实心），脚部是水
  bot.blockAt = realWorld({ '-8,64,0': 'water', '-8,63,0': 'sand' });
  const t = assessThreat(bot, { hostileRadius: 8 });
  const esc = escapeTarget(bot, t, { escapeDistance: 8 });
  assert.equal(esc.landing, 'safe');
  assert.notEqual(`${esc.x},${esc.z}`, '-8,0', '不应选水里落点');
});

test('assessThreat 可用 options.oxygenLevel 覆盖缺失的 bot.oxygenLevel', () => {
  const bot = botView({ oxygenLevel: undefined });
  assert.equal(assessThreat(bot), null);
  const t = assessThreat(bot, { oxygenLevel: 5 });
  assert.equal(t.reason, 'drowning');
  assert.equal(t.level, 'safety');
});

test('常驻自保：真实 26.3 无 oxygenLevel 时按头部浸水时长估算氧气触发溺水上浮', async () => {
  const bot = botView({ oxygenLevel: undefined });
  bot.entity = { position: { x: 0, y: 64, z: 0 }, isInWater: true };
  // 脚 y=64、眼 y≈65.62（水下），y>=66 为空气
  bot.blockAt = (pos) => ({ name: Math.round(pos.y) <= 65 ? 'water' : 'air', boundingBox: 'empty' });
  let now = 1000;
  const session = fakeSession(bot);
  const defense = createSelfDefense({ session, kernel: fakeKernel(), options: { cooldownMs: 60000, now: () => now } });
  assert.equal(await defense.tick(), null, '刚入水不触发');
  now += 8000;
  assert.equal(await defense.tick(), null, '8 秒时估算氧气约 9.3，未低于阈值 8');
  now += 1500;
  const act = await defense.tick();
  assert.ok(act, '9.5 秒后应触发溺水');
  assert.equal(act.reason, 'drowning');
  assert.equal(session.calls.swim.length, 1);
  assert.ok(session.calls.swim[0].y > 64, '应向上浮');
  assert.equal(session.calls.move.length, 0);
});

test('常驻自保：浅水涉水（头在空气中）不计溺水', async () => {
  const bot = botView({ oxygenLevel: undefined });
  bot.entity = { position: { x: 0, y: 64, z: 0 }, isInWater: true };
  bot.blockAt = () => ({ name: 'air', boundingBox: 'empty' });
  let now = 1000;
  const session = fakeSession(bot);
  const defense = createSelfDefense({ session, kernel: fakeKernel(), options: { cooldownMs: 60000, now: () => now } });
  assert.equal(await defense.tick(), null);
  now += 30000;
  assert.equal(await defense.tick(), null, '头未入水不应触发溺水');
  assert.equal(session.calls.swim.length, 0);
});

test('常驻自保：出水后浸水计时重置', async () => {
  const bot = botView({ oxygenLevel: undefined });
  bot.entity = { position: { x: 0, y: 64, z: 0 }, isInWater: true };
  let submerged = true;
  bot.blockAt = (pos) => ({ name: submerged && Math.round(pos.y) <= 65 ? 'water' : 'air', boundingBox: 'empty' });
  let now = 1000;
  const session = fakeSession(bot);
  const defense = createSelfDefense({ session, kernel: fakeKernel(), options: { cooldownMs: 60000, now: () => now } });
  assert.equal(await defense.tick(), null);
  now += 8000;
  assert.equal(await defense.tick(), null);
  submerged = false;
  bot.entity.isInWater = false;
  assert.equal(await defense.tick(), null, '出水重置计时');
  submerged = true;
  bot.entity.isInWater = true;
  now += 2000;
  assert.equal(await defense.tick(), null, '重新入水 2 秒不应沿用之前计时');
});

test('escapeTarget 溺水按头顶上方第一格非水确定上浮高度（深水也能到水面）', () => {
  const bot = botView({ oxygenLevel: 5 });
  bot.entity = { position: { x: 0.5, y: 60, z: 0.5 } };
  // 水柱 y=60..69，y>=70 为空气
  bot.blockAt = (pos) => ({ name: Math.round(pos.y) >= 70 ? 'air' : 'water', boundingBox: 'empty' });
  const t = assessThreat(bot);
  const esc = escapeTarget(bot, t, {});
  assert.equal(esc.via, 'swim');
  assert.equal(esc.y, 70, '应直接瞄准水面上方而非只升 4 格');
});

test('escapeTarget 溺水时不在水中（异常快照）仍退回原 +4 目标', () => {
  const bot = botView({ oxygenLevel: 5 });
  bot.blockAt = () => ({ name: 'air', boundingBox: 'empty' });
  const t = assessThreat(bot);
  const esc = escapeTarget(bot, t, {});
  assert.equal(esc.via, 'swim');
  assert.equal(esc.y, 68);
});

test('常驻自保：威胁时暂停内核任务而非取消，威胁解除并撤离结束后恢复', async () => {
  const bot = botView({ entities: hostile('z', 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const pauses = [];
  const resumes = [];
  let now = 1000;
  const kernel = {
    pause(reason) { pauses.push(reason); return Promise.resolve({ paused: true, run_id: 'task-1', task: 'user.walk' }); },
    resume(reason) { resumes.push(reason); return Promise.resolve({ resumed: true, run_id: 'task-1', task: 'user.walk' }); },
    stopAll() { throw new Error('不应调用 stopAll'); },
  };
  const defense = createSelfDefense({
    session, kernel,
    options: { cooldownMs: 60000, resumeDelayMs: 2000, now: () => now },
  });
  const act = await defense.tick();
  assert.equal(act.reason, 'hostile_nearby');
  assert.equal(act.preempted, 1);
  assert.deepEqual(act.paused, { run_id: 'task-1', task: 'user.walk' });
  assert.deepEqual(pauses, ['self_defense']);
  assert.equal(defense.status().paused.run_id, 'task-1');

  // 威胁仍在：不恢复
  session.motion = null;
  now += 5000;
  assert.equal(await defense.tick(), null);
  assert.equal(resumes.length, 0);

  // 威胁解除但撤离仍在途：不恢复
  bot.entities = {};
  session.motion = { requestId: 'self_defense' };
  now += 3000;
  assert.equal(await defense.tick(), null);
  assert.equal(resumes.length, 0);

  // 撤离结束 + 威胁解除满 resumeDelayMs：恢复
  session.motion = null;
  now += 2000;
  assert.equal(await defense.tick(), null);
  assert.deepEqual(resumes, ['self_defense']);
  assert.equal(defense.status().paused, null);
  assert.deepEqual(defense.status().last_resume, { at: now, run_id: 'task-1', task: 'user.walk' });
});

test('恢复仲裁：自保申请仲裁，更高优先级恢复抢占时停止撤离并让路', async () => {
  const { createRecoveryArbiter } = require('../src/resilience');
  const bot = botView({ entities: hostile('z', 'zombie', 3, 64, 0) });
  const arbiter = createRecoveryArbiter();
  const kernel = fakeKernel();
  const session = fakeSession(bot, {
    requestRecovery: (action, opts) => arbiter.acquire(action, opts),
    releaseRecovery: (token) => arbiter.release(token),
  });
  const defense = createSelfDefense({
    session,
    kernel,
    options: { cooldownMs: 0, now: () => 1000 },
  });
  const first = await defense.tick();
  assert.ok(first, '威胁存在时应正常发起自保');
  assert.equal(arbiter.status().active.action, 'self_defense');
  const pauseCalls = kernel.calls.length;
  assert.ok(pauseCalls >= 1);

  const high = arbiter.acquire('position_repair', { priority: 1100, reason: 'position_invalid' });
  assert.equal(high.accepted, true);
  assert.ok(session.calls.stop >= 2, '被抢占时应停止自保撤离');
  assert.equal(arbiter.status().active.action, 'position_repair');

  const beforeMove = session.calls.move.length;
  const second = await defense.tick();
  assert.equal(second, null, '高优先级恢复持有期间自保应让路');
  assert.equal(session.calls.move.length, beforeMove);
  assert.equal(kernel.calls.length, pauseCalls, '让路时不应再次抢占任务内核');

  arbiter.release(high.token);
  bot.entities = {};
  await defense.tick();
  assert.equal(arbiter.status().active, null, '威胁解除后释放仲裁');
  defense.stop();
});

test('常驻自保：威胁反复出现会重置解除计时，不提前恢复', async () => {
  const bot = botView({ entities: hostile('z', 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const resumes = [];
  let now = 1000;
  const kernel = {
    pause() { return Promise.resolve({ paused: true, run_id: 'task-1', task: 'user.walk' }); },
    resume(reason) { resumes.push(reason); return Promise.resolve({ resumed: true, run_id: 'task-1', task: 'user.walk' }); },
  };
  const defense = createSelfDefense({
    session, kernel,
    options: { cooldownMs: 60000, resumeDelayMs: 2000, now: () => now },
  });
  await defense.tick();
  session.motion = null;
  bot.entities = {};
  now = 2000;
  assert.equal(await defense.tick(), null); // clearSince=2000
  bot.entities = hostile('z', 'zombie', 3, 64, 0);
  now = 3000;
  assert.equal(await defense.tick(), null); // 冷却内不重复动作，但重置解除计时
  bot.entities = {};
  now = 4000;
  assert.equal(await defense.tick(), null); // clearSince=4000
  now = 5500;
  assert.equal(await defense.tick(), null);
  assert.equal(resumes.length, 0);
  now = 6000;
  assert.equal(await defense.tick(), null);
  assert.equal(resumes.length, 1);
});

test('常驻自保：内核不支持 pause 时回退 stopAll 取消', async () => {
  const bot = botView({ entities: hostile('z', 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const stops = [];
  const kernel = { stopAll(reason) { stops.push(reason); return Promise.resolve({ stopped: ['r1'], count: 1 }); } };
  const defense = createSelfDefense({ session, kernel, options: { cooldownMs: 60000 } });
  const act = await defense.tick();
  assert.deepEqual(stops, ['self_defense']);
  assert.equal(act.preempted, 1);
  assert.equal(act.paused, undefined);
  assert.equal(defense.status().paused, null);
});

test('escapeTarget 溺水附近有岸时直接游向最近岸格（不再原地垂直上浮）', () => {
  const bot = botView({ oxygenLevel: 5 });
  bot.entity = { position: { x: 0.5, y: 60, z: 0.5 } };
  // 水柱 y=60..69（水面在 y=70）；岸在 (2,0) 列：y=69 草方块，y=70/71 空气
  bot.blockAt = (pos) => {
    const x = Math.round(pos.x);
    const y = Math.round(pos.y);
    const z = Math.round(pos.z);
    if (x === 2 && z === 0 && y === 69) return realBlock('grass_block');
    if (y >= 70) return realBlock('air');
    return realBlock('water');
  };
  const t = assessThreat(bot);
  const esc = escapeTarget(bot, t, {});
  assert.equal(esc.via, 'swim');
  assert.equal(esc.x, 2.5, '应瞄准最近岸格中心 x');
  assert.equal(esc.z, 0.5, '应瞄准最近岸格中心 z');
  assert.equal(esc.y, 70, '目标高度为岸格脚底 y');
});

test('escapeTarget 溺水四周无岸（全是水）时退回原地垂直上浮', () => {
  const bot = botView({ oxygenLevel: 5 });
  bot.entity = { position: { x: 0.5, y: 60, z: 0.5 } };
  bot.blockAt = (pos) => realBlock(Math.round(pos.y) >= 70 ? 'air' : 'water');
  const t = assessThreat(bot);
  const esc = escapeTarget(bot, t, {});
  assert.equal(esc.via, 'swim');
  assert.equal(esc.x, 0.5);
  assert.equal(esc.z, 0.5);
  assert.equal(esc.y, 70);
});

test('escapeTarget 溺水时水下空腔不算岸（上方被水封住），仍垂直上浮', () => {
  const bot = botView({ oxygenLevel: 5 });
  bot.entity = { position: { x: 0.5, y: 60, z: 0.5 } };
  // 岸列 (2,0) 在 y=65 有草方块 + y=66/67 空腔，但 y=68/69 仍是水（封住，游不进去）
  bot.blockAt = (pos) => {
    const x = Math.round(pos.x);
    const y = Math.round(pos.y);
    const z = Math.round(pos.z);
    if (x === 2 && z === 0) {
      if (y === 65) return realBlock('grass_block');
      if (y === 66 || y === 67) return realBlock('air');
      if (y === 68 || y === 69) return realBlock('water');
    }
    return realBlock(y >= 70 ? 'air' : 'water');
  };
  const t = assessThreat(bot);
  const esc = escapeTarget(bot, t, {});
  assert.equal(esc.via, 'swim');
  assert.equal(esc.x, 0.5);
  assert.equal(esc.z, 0.5);
  assert.equal(esc.y, 70);
});

test('常驻自保：溺水且有岸时把岸格中心作为 swim 目标', async () => {
  const bot = botView({ oxygenLevel: 5 });
  bot.entity = { position: { x: 0.5, y: 60, z: 0.5 } };
  bot.blockAt = (pos) => {
    const x = Math.round(pos.x);
    const y = Math.round(pos.y);
    const z = Math.round(pos.z);
    if (x === 2 && z === 0 && y === 69) return realBlock('grass_block');
    if (y >= 70) return realBlock('air');
    return realBlock('water');
  };
  const session = fakeSession(bot);
  const defense = createSelfDefense({ session, kernel: fakeKernel(), options: {} });
  const act = await defense.tick();
  assert.equal(act.reason, 'drowning');
  assert.equal(act.target.via, 'swim');
  assert.equal(session.calls.swim.length, 1);
  assert.equal(session.calls.swim[0].x, 2.5);
  assert.equal(session.calls.swim[0].z, 0.5);
  assert.equal(session.calls.swim[0].y, 70);
});

// ---- 自动反击骨架（G05/G09、TASK-FRAMEWORK §7/§10）：复用 capabilities.attack，默认关闭 ----

function hostileWithId(id, name, x, y, z) {
  return { [id]: { id, name, position: { x, y, z }, type: 'mob' } };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('assessThreat 暴露最近敌对实体 id 供反击使用', () => {
  const bot = botView({ entities: hostileWithId(42, 'zombie', 2, 64, 0) });
  const t = assessThreat(bot, { hostileRadius: 8 });
  assert.equal(t.nearest.id, 42);
});

test('自动反击：默认开启时能力可用就走反击', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const acts = [];
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params, meta) => { acts.push({ name, params, meta }); return Promise.resolve({ ok: true, reason: null, state: { killed: true } }); },
    options: { cooldownMs: 60000 },
  });
  const act = await defense.tick();
  assert.equal(act.reason, 'hostile_nearby');
  assert.deepEqual(act.attack, { target: { id: 7, name: 'zombie' }, in_flight: true });
  assert.equal(session.calls.move.length, 0, '默认应反击而不是撤离');
  await flush();
  assert.equal(acts.length, 1);
  assert.equal(acts[0].name, 'attack');
});

test('自动反击：显式 counterAttack=false 时即使能力可用也走撤离', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const acts = [];
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params, meta) => { acts.push({ name, params, meta }); return Promise.resolve({ ok: true, reason: null, state: { killed: true } }); },
    options: { counterAttack: false, cooldownMs: 60000 },
  });
  const act = await defense.tick();
  assert.equal(act.reason, 'hostile_nearby');
  assert.equal(act.target.via, 'move');
  assert.equal(acts.length, 0);
  assert.equal(session.calls.move.length, 1);
  assert.equal(defense.status().attack, null);
});

test('自动反击：开启且 attack 能力可用时调用能力攻击并记录击杀结果', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const acts = [];
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params, meta) => {
      acts.push({ name, params, meta });
      return Promise.resolve({ ok: true, reason: null, state: { killed: true, entity_id: 7, species: 'zombie', swings: 3, via: 'builtin', verified: true  } });
    },
    options: { counterAttack: true, cooldownMs: 60000, attackTimeoutMs: 2500, leashRadius: 4 },
  });
  const act = await defense.tick();
  assert.equal(act.reason, 'hostile_nearby');
  assert.deepEqual(act.attack, { target: { id: 7, name: 'zombie' }, in_flight: true });
  assert.equal(session.calls.move.length, 0, '反击期间不撤离');
  await flush();
  assert.equal(acts.length, 1);
  assert.equal(acts[0].name, 'attack');
  assert.deepEqual(acts[0].params, { entity_id: 7, timeout_ms: 2500 });
  assert.deepEqual(acts[0].meta.scope, { attack_range: 4 });
  assert.ok(acts[0].meta.signal && typeof acts[0].meta.signal.aborted === 'boolean');
  const st = defense.status();
  assert.equal(st.attack.killed, true);
  assert.equal(st.attack.outcome, 'killed');
  assert.equal(st.attack.swings, 3);
  assert.equal(st.attack.via, 'builtin');
  assert.equal(st.last.attack.killed, true);
});

test('自动反击：攻击中血量降到低血阈值升级为 self_preserve，中止攻击并撤离', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const signals = [];
  let now = 1000;
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params, meta) => {
      signals.push(meta.signal);
      return new Promise((resolve, reject) => {
        meta.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('原语已取消'), { code: 'cancelled' }));
        }, { once: true });
      });
    },
    options: { counterAttack: true, cooldownMs: 60000, now: () => now },
  });
  const first = await defense.tick();
  assert.equal(first.reason, 'hostile_nearby');
  bot.health = 10;
  now += 300;
  const second = await defense.tick();
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true, '应中止在途攻击');
  assert.equal(signals[0].reason, 'escalation');
  assert.equal(second.reason, 'low_health');
  assert.equal(second.target.via, 'move');
  assert.equal(session.calls.move.length, 1, '升级后转撤离');
  await flush();
  assert.equal(defense.status().attack.outcome, 'aborted_escalation');
  assert.equal(session.calls.move.length, 1, '不重复发起撤离');
});

test('自动反击：攻击失败（越界）回退撤离并进入失败冷却，冷却内不重复攻击', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  let now = 1000;
  let calls = 0;
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: () => {
      calls += 1;
      return Promise.reject(Object.assign(new Error('目标已离开防御半径'), { code: 'out_of_range' }));
    },
    options: { counterAttack: true, cooldownMs: 100, attackRetryMs: 10000, now: () => now },
  });
  const act = await defense.tick();
  assert.equal(act.reason, 'hostile_nearby');
  await flush();
  assert.equal(calls, 1);
  assert.equal(defense.status().attack.outcome, 'out_of_range');
  assert.equal(defense.status().attack.killed, false);
  assert.equal(session.calls.move.length, 1, '失败后立即回退撤离');
  assert.equal(session.calls.move[0].request_id, 'self_defense');
  session.motion = null;
  now += 1000; // 普通冷却已过，但仍在失败冷却内
  const second = await defense.tick();
  assert.equal(calls, 1, '失败冷却内不重复攻击');
  assert.equal(second.target.via, 'move');
  assert.equal(session.calls.move.length, 2);
  session.motion = null;
  now += 10000; // 失败冷却结束
  await defense.tick();
  assert.equal(calls, 2, '冷却结束后可再次反击');
});

test('自动反击：单次攻击超时目标仍存活不算失败，不强制撤离，下一轮可续战', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  let calls = 0;
  let now = 1000;
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: () => {
      calls += 1;
      if (calls === 1) return Promise.reject(Object.assign(new Error('攻击超时目标仍存活'), { code: 'target_alive' }));
      return new Promise(() => {});
    },
    options: { counterAttack: true, cooldownMs: 100, now: () => now },
  });
  await defense.tick();
  await flush();
  assert.equal(defense.status().attack.outcome, 'target_alive');
  assert.equal(defense.status().attack.killed, false);
  assert.equal(session.calls.move.length, 0, '超时不算失败，不强制撤离');
  now += 200;
  const second = await defense.tick();
  assert.ok(second && second.attack, '下一轮继续反击同一目标');
  assert.equal(calls, 2);
});

test('自动反击：评估能赢时目标在警戒圈内就上前打，并按距离放开攻击范围', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 6, 64, 0) });
  const session = fakeSession(bot);
  const acts = [];
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params, meta) => { acts.push({ name, params, meta }); return Promise.resolve({ ok: true, reason: null, state: { killed: true, swings: 2 } }); },
    options: { counterAttack: true, cooldownMs: 60000, leashRadius: 4 },
  });
  const act = await defense.tick();
  assert.equal(act.reason, 'hostile_nearby');
  assert.ok(act.attack, '应上前反击而不是撤离');
  await flush();
  assert.equal(acts.length, 1);
  assert.equal(acts[0].name, 'attack');
  assert.equal(acts[0].meta.scope.attack_range, 7, '攻击范围按目标距离放开到 7');
  assert.equal(session.calls.move.length, 0);
});

test('自动反击：目标实体缺少 id 时回退撤离', async () => {
  const bot = botView({ entities: { z: { name: 'zombie', position: { x: 3, y: 64, z: 0 }, type: 'mob' } } });
  const session = fakeSession(bot);
  const acts = [];
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params) => { acts.push({ name, params }); return Promise.resolve({ ok: true, reason: null, state: { killed: true  } }); },
    options: { counterAttack: true, cooldownMs: 60000 },
  });
  const act = await defense.tick();
  assert.equal(act.reason, 'hostile_nearby');
  assert.equal(act.target.via, 'move');
  assert.equal(acts.length, 0);
  assert.equal(session.calls.move.length, 1);
});

test('自动反击：attack 能力未启用时回退撤离', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const acts = [];
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['move']),
    act: (name, params) => { acts.push({ name, params }); return Promise.resolve({ ok: true, reason: null, state: { killed: true  } }); },
    options: { counterAttack: true, cooldownMs: 60000 },
  });
  const act = await defense.tick();
  assert.equal(act.target.via, 'move');
  assert.equal(acts.length, 0);
  assert.equal(session.calls.move.length, 1);
});

test('自动反击：配置 weapon 时先装备再攻击，装备失败不阻塞', async () => {
  const equipCalls = [];
  const bot1 = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session1 = fakeSession(bot1, {
    equip(item, dest) { equipCalls.push([item, dest]); return Promise.resolve({ ok: true }); },
  });
  const acts1 = [];
  const d1 = createSelfDefense({
    session: session1,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params) => { acts1.push({ name, params }); return Promise.resolve({ ok: true, reason: null, state: { killed: true, swings: 1, via: 'builtin'  } }); },
    options: { counterAttack: true, cooldownMs: 60000, weapon: 'iron_sword' },
  });
  await d1.tick();
  await flush();
  assert.deepEqual(equipCalls, [['iron_sword', 'hand']]);
  assert.equal(acts1.length, 1);

  const bot2 = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session2 = fakeSession(bot2, {
    equip() { return Promise.reject(Object.assign(new Error('item_not_found'), { code: 'item_not_found' })); },
  });
  const acts2 = [];
  const d2 = createSelfDefense({
    session: session2,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params) => { acts2.push({ name, params }); return Promise.resolve({ ok: true, reason: null, state: { killed: true  } }); },
    options: { counterAttack: true, cooldownMs: 60000, weapon: 'iron_sword' },
  });
  await d2.tick();
  await flush();
  assert.equal(acts2.length, 1, '装备失败仍继续用当前手持反击');
  assert.equal(d2.status().attack.killed, true);
});

test('自动反击：受击击退让 bot 离开起点不算被拖走，不中止攻击', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const signals = [];
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params, meta) => {
      signals.push(meta.signal);
      return new Promise((resolve, reject) => {
        meta.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('原语已取消'), { code: 'cancelled' }));
        }, { once: true });
      });
    },
    options: { counterAttack: true, cooldownMs: 60000, leashRadius: 4 },
  });
  await defense.tick();
  // 战斗中被击退 6 格，僵尸仍在原方向 1 格处（距锚点 7 格 ≤ 警戒圈 8）
  bot.entity.position = { x: 6, y: 64, z: 0 };
  bot.entities = hostileWithId(7, 'zombie', 7, 64, 0);
  assert.equal(await defense.tick(), null);
  assert.equal(signals[0].aborted, false, '击退不算被拖走');
  assert.equal(session.calls.move.length, 0);
});

test('自动反击：目标已从实体表消失时不提前中止，等能力层按击杀回报', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const signals = [];
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params, meta) => {
      signals.push(meta.signal);
      return new Promise((resolve, reject) => {
        meta.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('原语已取消'), { code: 'cancelled' }));
        }, { once: true });
      });
    },
    options: { counterAttack: true, cooldownMs: 60000 },
  });
  await defense.tick();
  // 击杀瞬间僵尸实体先被移除：威胁变 null，但此时不能 abort('clear')，否则能力层 abortable 会把击杀覆盖成取消
  bot.entities = {};
  assert.equal(await defense.tick(), null);
  assert.equal(signals[0].aborted, false, '目标已死不应提前中止');
  assert.equal(session.calls.move.length, 0);
});

test('自动反击：追出起点不算被拖走，目标跑出警戒圈时按威胁解除中止', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const signals = [];
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params, meta) => {
      signals.push(meta.signal);
      return new Promise((resolve, reject) => {
        meta.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('原语已取消'), { code: 'cancelled' }));
        }, { once: true });
      });
    },
    options: { counterAttack: true, cooldownMs: 60000, leashRadius: 4 },
  });
  await defense.tick();
  // bot 追出起点 20 格、目标在身旁 2 格：仍在打，不中止
  bot.entity.position = { x: 20, y: 64, z: 0 };
  bot.entities = hostileWithId(7, 'zombie', 22, 64, 0);
  assert.equal(await defense.tick(), null);
  assert.equal(signals[0].aborted, false, '追出去打不算被拖走');
  // 目标远离到警戒圈外（bot 到目标 20 格）：威胁解除，中止
  bot.entities = hostileWithId(7, 'zombie', 40, 64, 0);
  await defense.tick();
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[0].reason, 'clear');
  await flush();
  assert.equal(defense.status().attack.outcome, 'aborted_clear');
});

test('自动反击：击杀后威胁解除，观察窗满后恢复被暂停的内核任务', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const resumes = [];
  let now = 1000;
  const kernel = {
    pause() { return Promise.resolve({ paused: true, run_id: 'task-1', task: 'user.walk' }); },
    resume(reason) { resumes.push(reason); return Promise.resolve({ resumed: true, run_id: 'task-1', task: 'user.walk' }); },
  };
  const defense = createSelfDefense({
    session,
    kernel,
    getCapabilities: () => new Set(['attack']),
    act: () => Promise.resolve({ ok: true, reason: null, state: { killed: true, swings: 2, via: 'builtin'  } }),
    options: { counterAttack: true, cooldownMs: 60000, resumeDelayMs: 2000, now: () => now },
  });
  const act = await defense.tick();
  assert.equal(act.reason, 'hostile_nearby');
  await flush();
  assert.equal(defense.status().attack.killed, true);
  bot.entities = {};
  now = 5000;
  assert.equal(await defense.tick(), null);
  now = 7000;
  assert.equal(await defense.tick(), null);
  assert.deepEqual(resumes, ['self_defense']);
});

test('Session 集成：开启自动反击时经 session 能力集/执行器调 attack 并暴露结果', async () => {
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
    entities: hostileWithId(7, 'zombie', 3, 64, 0),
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
    selfDefenseCounterAttack: true,
    selfDefenseLeashRadius: 5,
    log: () => {},
  });
  const acts = [];
  session.kernel = kernel;
  session.capabilities = new Set(['attack']);
  session.capabilityAct = (name, params, meta) => {
    acts.push({ name, params, meta });
    return Promise.resolve({ ok: true, reason: null, state: { killed: true, swings: 2, via: 'builtin'  } });
  };
  session.start();
  bot.emit('spawn');
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(acts.length >= 1, '自保应调用 attack 能力');
  assert.equal(acts[0].name, 'attack');
  assert.equal(acts[0].params.entity_id, 7);
  assert.deepEqual(acts[0].meta.scope, { attack_range: 5 });
  assert.equal(session.status().last_self_defense.attack.killed, true);
  assert.equal(session.status().self_defense_attack.killed, true);
  session.quit();
});

test('自动反击：接真实能力执行器 attack 时按牵引半径限制并完成击杀', async () => {
  const { createCapabilityExecutor } = require('../src/capabilities');
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  let attacks = 0;
  bot.attack = (e) => {
    attacks += 1;
    e.health = 0;
    e.dead = true;
  };
  const session = fakeSession(bot);
  const executor = createCapabilityExecutor({ session, attackIntervalMs: 5 });
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: executor.act,
    options: { counterAttack: true, cooldownMs: 60000, attackTimeoutMs: 500, leashRadius: 4 },
  });
  await defense.tick();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(attacks >= 1, '应实际挥击');
  const st = defense.status();
  assert.equal(st.attack.killed, true);
  assert.equal(st.attack.outcome, 'killed');
  assert.equal(st.attack.via, 'builtin');
  assert.equal(st.attack.target.id, 7);
  assert.equal(session.calls.move.length, 0, '击杀后不需要撤离');
});


test('反击评估：按武器、血量、敌人强度决定打或撤', () => {
  const single = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  let ev = evaluateEngagement(single, assessThreat(single, { hostileRadius: 8 }), { hostileRadius: 8 });
  assert.equal(ev.engage, true);
  assert.equal(ev.weapon, null);
  assert.equal(ev.weaponPower, 1);
  assert.equal(ev.enemyStrength, 2);
  assert.equal(ev.capacity, 5);

  const swordBot = botView({
    inventory: { items: () => [{ name: 'diamond_sword', count: 1 }, { name: 'bread', count: 3 }] },
    entities: {
      ...hostileWithId(1, 'zombie', 2, 64, 0),
      ...hostileWithId(2, 'zombie', 3, 64, 0),
      ...hostileWithId(3, 'zombie', 4, 64, 0),
    },
  });
  ev = evaluateEngagement(swordBot, assessThreat(swordBot, { hostileRadius: 8 }), { hostileRadius: 8 });
  assert.equal(ev.weapon, 'diamond_sword');
  assert.equal(ev.weaponPower, 5);
  assert.equal(ev.capacity, 13);
  assert.equal(ev.enemyStrength, 6);
  assert.equal(ev.engage, true);

  const horde = {};
  for (let i = 1; i <= 12; i += 1) horde[i] = { id: i, name: 'zombie', position: { x: i % 5, y: 64, z: 0 }, type: 'mob' };
  const hordeBot = botView({ inventory: { items: () => [{ name: 'diamond_sword' }] }, entities: horde });
  ev = evaluateEngagement(hordeBot, assessThreat(hordeBot, { hostileRadius: 8 }), { hostileRadius: 8 });
  assert.equal(ev.enemyStrength, 24);
  assert.equal(ev.engage, false);
  assert.equal(ev.reason, 'outmatched');

  const hurt = botView({ health: 13, entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  ev = evaluateEngagement(hurt, { reason: 'hostile_nearby', nearest: { name: 'zombie' } }, { hostileRadius: 8, engageHealth: 14 });
  assert.equal(ev.engage, false);
  assert.equal(ev.reason, 'low_health');

  const creeper = botView({ inventory: { items: () => [{ name: 'diamond_sword' }] }, entities: hostileWithId(9, 'creeper', 3, 64, 0) });
  ev = evaluateEngagement(creeper, assessThreat(creeper, { hostileRadius: 8 }), { hostileRadius: 8 });
  assert.equal(ev.engage, false);
  assert.equal(ev.reason, 'creeper');
});

test('自动反击：自动选背包最好的武器并装备，已在手上不重复切', async () => {
  const bot = botView({
    entities: hostileWithId(7, 'zombie', 3, 64, 0),
    inventory: { items: () => [{ name: 'wooden_axe' }, { name: 'diamond_sword' }, { name: 'iron_sword' }] },
  });
  const equips = [];
  const session = fakeSession(bot, {
    equip(item, dest) {
      equips.push([item, dest]);
      bot.heldItem = { name: item };
      return Promise.resolve({ ok: true });
    },
  });
  const acts = [];
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params, meta) => {
      acts.push({ name, params, meta });
      return Promise.resolve({ ok: true, reason: null, state: { killed: true, swings: 3, via: 'builtin' } });
    },
    options: { cooldownMs: 60000, leashRadius: 4 },
  });
  await defense.tick();
  await flush();
  assert.deepEqual(equips, [['diamond_sword', 'hand']]);
  assert.equal(acts.length, 1);
  assert.equal(defense.status().attack.weapon.name, 'diamond_sword');
  assert.equal(defense.status().attack.weapon.power, 5);

  await defense.tick();
  await flush();
  assert.equal(equips.length, 1, '已在手上不重复装备');
});

test('自动反击：击杀一个后立即接战下一个，不等冷却', async () => {
  const bot = botView({
    entities: {
      ...hostileWithId(7, 'zombie', 2, 64, 0),
      ...hostileWithId(8, 'zombie', 3, 64, 0),
    },
  });
  const session = fakeSession(bot);
  const acts = [];
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params) => {
      acts.push(params.entity_id);
      delete bot.entities[String(params.entity_id)];
      return Promise.resolve({ ok: true, reason: null, state: { killed: true, swings: 2 } });
    },
    options: { cooldownMs: 60000, leashRadius: 4 },
  });
  const first = await defense.tick();
  await flush();
  assert.equal(first.attack.target.id, 7);
  const second = await defense.tick();
  assert.ok(second && second.attack && second.attack.target.id === 8, '击杀后应立刻接下一个目标');
  await flush();
  assert.deepEqual(acts, [7, 8]);
});

test('自动反击：攻击中血量降到接战门槛以下按 outmatched 中止并撤离', async () => {
  const bot = botView({ entities: hostileWithId(7, 'zombie', 3, 64, 0) });
  const session = fakeSession(bot);
  const signals = [];
  let now = 1000;
  const defense = createSelfDefense({
    session,
    kernel: fakeKernel(),
    getCapabilities: () => new Set(['attack']),
    act: (name, params, meta) => new Promise((resolve, reject) => {
      signals.push(meta.signal);
      meta.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('原语已取消'), { code: 'cancelled' }));
      }, { once: true });
    }),
    options: { counterAttack: true, cooldownMs: 60000, now: () => now },
  });
  await defense.tick();
  bot.health = 13; // 低于 engageHealth 14、高于 lowHealth 12，不触发 escalation
  now += 300;
  await defense.tick();
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[0].reason, 'outmatched');
  await flush();
  assert.equal(defense.status().attack.outcome, 'aborted_outmatched');
  assert.equal(session.calls.move.length, 1, '不占优时转撤离');
});

test('escapeTarget fallback 不把撤离目标指向深谷（落差超过 4 格保持原高度）', () => {
  const bot = botView({ entity: { position: { x: 0, y: 118, z: 0 } }, entities: hostile('z', 'zombie', 5, 118, 0) });
  bot.blockAt = (pos) => {
    if (Math.round(pos.y) === 89) return realBlock('grass_block');
    return realBlock('air');
  };
  const t = assessThreat(bot, { hostileRadius: 8 });
  const esc = escapeTarget(bot, t, { escapeDistance: 8 });
  assert.equal(esc.landing, 'fallback');
  assert.equal(esc.y, 118, '深谷落点应被拒绝，保持原高度');
});

test('escapeTarget 默认撤离距离 16 格（真正拉开警戒圈 8 格）', () => {
  const bot = botView({ entity: { position: { x: 0, y: 64, z: 0 } }, entities: hostile('z', 'zombie', 5, 64, 0) });
  const t = assessThreat(bot, { hostileRadius: 8 });
  const esc = escapeTarget(bot, t, {});
  assert.equal(esc.x, -16);
  assert.equal(esc.z, 0);
});
