'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  inspectEntity,
  repairEntity,
  describeAttacker,
  createRecoveryArbiter,
  RECOVERY_PRIORITIES,
} = require('../src/resilience');
const { createSession } = require('../src/session');

function fakeClient() {
  const listeners = new Map();
  return {
    on(event, fn) { listeners.set(event, [...(listeners.get(event) || []), fn]); },
    removeListener(event, fn) { listeners.set(event, (listeners.get(event) || []).filter((f) => f !== fn)); },
    emit(event, ...args) { for (const fn of [...(listeners.get(event) || [])]) fn(...args); },
    listenerCount(event) { return (listeners.get(event) || []).length; },
  };
}

function fakeBot(extra = {}) {
  const listeners = new Map();
  const add = (event, fn, once = false) => {
    const wrapped = once ? (arg) => { remove(event, wrapped); fn(arg); } : fn;
    listeners.set(event, [...(listeners.get(event) || []), wrapped]);
  };
  const remove = (event, fn) => {
    listeners.set(event, (listeners.get(event) || []).filter((f) => f !== fn));
  };
  const bot = {
    entity: {
      id: 1,
      position: { x: 0, y: 64, z: 0 },
      yaw: 0,
      pitch: 0,
      velocity: { x: 0, y: 0, z: 0 },
      onGround: true,
    },
    health: 20,
    food: 20,
    game: { gameMode: 'survival' },
    players: { Mono_official: {} },
    pathfinder: {
      goal: null,
      setGoalCalls: [],
      stopCalls: 0,
      setGoal(goal) { this.goal = goal; this.setGoalCalls.push(goal); },
      stop() { this.stopCalls += 1; this.goal = null; },
    },
    loadPlugin() {},
    chat() {},
    quit() {},
    once(event, fn) { add(event, fn, true); },
    on(event, fn) { add(event, fn, false); },
    removeListener(event, fn) { remove(event, fn); },
    emit(event, ...args) { for (const fn of [...(listeners.get(event) || [])]) fn(...args); },
    listenerCount(event) { return (listeners.get(event) || []).length; },
    ...extra,
  };
  return bot;
}

function makeSession(botOptions = {}, sessionOptions = {}) {
  const bots = [];
  const logs = [];
  const session = createSession({
    createBot: () => {
      const bot = fakeBot(botOptions);
      bots.push(bot);
      return bot;
    },
    autoReconnect: false,
    watchdogCheckMs: 1000,
    log: (msg) => logs.push(msg),
    ...sessionOptions,
  });
  return { session, bots, logs };
}

test('inspectEntity 识别位置/朝向/速度非法与越界', () => {
  assert.equal(inspectEntity(fakeBot()).ok, true);
  assert.equal(inspectEntity(null).issues[0], 'entity_missing');
  assert.equal(inspectEntity({}).issues[0], 'entity_missing');

  const nan = fakeBot();
  nan.entity.position = { x: NaN, y: 64, z: 0 };
  const nanCheck = inspectEntity(nan);
  assert.equal(nanCheck.ok, false);
  assert.ok(nanCheck.issues.includes('position_invalid'));

  const out = fakeBot();
  out.entity.position = { x: 999999999, y: 64, z: 0 };
  assert.ok(inspectEntity(out).issues.includes('position_out_of_range'));

  const rot = fakeBot();
  rot.entity.yaw = Infinity;
  rot.entity.pitch = NaN;
  rot.entity.velocity = { x: NaN, y: 0, z: 0 };
  const rotCheck = inspectEntity(rot);
  assert.ok(rotCheck.issues.includes('yaw_invalid'));
  assert.ok(rotCheck.issues.includes('pitch_invalid'));
  assert.ok(rotCheck.issues.includes('velocity_invalid'));
});

test('repairEntity 把非法位置重置到锚点并清理朝向与速度', () => {
  const bot = fakeBot();
  bot.entity.position = { x: NaN, y: NaN, z: NaN };
  bot.entity.yaw = NaN;
  bot.entity.pitch = NaN;
  bot.entity.velocity = { x: NaN, y: 1, z: NaN };
  const res = repairEntity(bot, { fallback: { x: 10, y: 70, z: -5, yaw: 1.5, pitch: 0.2 } });
  assert.equal(res.repaired, true);
  assert.deepEqual(bot.entity.position, { x: 10, y: 70, z: -5 });
  assert.equal(bot.entity.yaw, 1.5);
  assert.equal(bot.entity.pitch, 0.2);
  assert.deepEqual(bot.entity.velocity, { x: 0, y: 0, z: 0 });
  assert.equal(inspectEntity(bot).ok, true);
});

test('repairEntity 只有速度非法时不移动角色位置', () => {
  const bot = fakeBot();
  bot.entity.position = { x: 3, y: 64, z: 4 };
  bot.entity.velocity = { x: NaN, y: 0, z: 0 };
  const res = repairEntity(bot, { fallback: { x: 10, y: 70, z: -5 } });
  assert.equal(res.repaired, true);
  assert.deepEqual(bot.entity.position, { x: 3, y: 64, z: 4 });
  assert.deepEqual(bot.entity.velocity, { x: 0, y: 0, z: 0 });
});

test('看门狗定时检测位置 NaN 并修复回最近安全位置，状态与日志留痕', async () => {
  const { session, bots, logs } = makeSession({}, { watchdogCheckMs: 5, watchdogTimeoutMs: 500 });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  bot.entity.position = { x: 12.5, y: 70, z: -3.5 };
  // 触发一次合法检查以记录最近安全位置
  session._checkBody(bot);
  assert.equal(session.lastSafePosition.x, 12.5);

  bot.entity.position = { x: NaN, y: 70, z: NaN };
  bot.emit('physicsTick');
  const st = session.status();
  assert.equal(st.repair_count, 1);
  assert.ok(st.last_repair.issues.includes('position_invalid'));
  assert.deepEqual(bot.entity.position, { x: 12.5, y: 70, z: -3.5 });
  assert.equal(st.watchdog.state, 'alive');
  assert.equal(st.watchdog.last_action.action, 'position_repaired');
  assert.ok(logs.some((line) => line.includes('position_guard_restored')));
  session.quit();
});

test('移动入口遇到位置 NaN 先修复再继续寻路', async () => {
  const { session, bots } = makeSession({}, { watchdogCheckMs: 1000 });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  bot.entity.position = { x: NaN, y: 64, z: NaN };
  const p = session.move({ x: 10, y: 64, z: 0, timeout_ms: 30, request_id: 'guard' });
  const res = await p;
  assert.equal(res.result, 'timeout');
  assert.equal(session.repairCount, 1);
  assert.deepEqual(bot.entity.position, { x: 0, y: 64, z: 0 });
  session.quit();
});

test('看门狗：连接在线但心跳超时判定 stalled 并主动断开重连', async () => {
  const client = fakeClient();
  const { session, bots, logs } = makeSession({ _client: client }, {
    watchdogCheckMs: 5,
    watchdogTimeoutMs: 20,
    autoReconnect: true,
  });
  session.start();
  bots[0].emit('spawn');
  await new Promise((resolve) => setTimeout(resolve, 50));
  const st = session.status();
  assert.equal(st.state, 'disconnected');
  assert.equal(st.disconnect_reason, 'recovery:no_heartbeat');
  assert.equal(st.last_exit_reason, 'recovery:no_heartbeat');
  assert.equal(st.watchdog.restarts, 1);
  assert.equal(st.watchdog.state, 'offline');
  assert.equal(st.watchdog.last_action.action, 'reconnect');
  assert.equal(st.watchdog.last_action.reason, 'no_heartbeat');
  assert.equal(st.reconnect_attempt, 1);
  assert.ok(logs.some((line) => line.includes('recovery reconnect: no_heartbeat')));
  assert.ok(logs.some((line) => line.includes('recovery_reconnect class=DESYNC') && line.includes('reason=entity_desync')));
  assert.equal(client.listenerCount('packet'), 0, '断开后应摘掉心跳监听');
  session.quit();
});

test('看门狗：持续收到下行包时保持在线，不误判卡死', async () => {
  const client = fakeClient();
  const { session, bots } = makeSession({ _client: client }, {
    watchdogCheckMs: 5,
    watchdogTimeoutMs: 25,
  });
  session.start();
  bots[0].emit('spawn');
  const beat = setInterval(() => client.emit('packet'), 5);
  await new Promise((resolve) => setTimeout(resolve, 60));
  clearInterval(beat);
  const st = session.status();
  assert.equal(st.state, 'connected');
  assert.equal(st.watchdog.state, 'alive');
  assert.equal(st.watchdog.restarts, 0);
  assert.ok(st.watchdog.last_heartbeat_at > 0);
  session.quit();
});

test('看门狗：在线但 bot 实体缺失判定 invalid，致命失同步轮询上报仲裁后断开重连', async () => {
  const { session, bots, logs } = makeSession({}, {
    watchdogCheckMs: 1000,
    autoReconnect: true,
    livenessTransientMs: 0,
    livenessCacheMaxMs: 0,
    livenessFatalMs: 0,
    livenessDesyncHardMs: 0,
  });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  delete bot.entity;
  session._checkBody(bot);
  assert.equal(session.status().watchdog.state, 'invalid');
  await new Promise((resolve) => setTimeout(resolve, 10));
  session.fatalDesync.check();
  const st = session.status();
  assert.equal(st.state, 'disconnected');
  assert.equal(st.disconnect_reason, 'recovery:fatal_desync');
  assert.equal(st.watchdog.restarts, 1);
  assert.equal(st.watchdog.state, 'offline');
  assert.equal(st.reconnect_attempt, 1);
  assert.ok(logs.some((line) => line.includes('fatal_desync_quit')));
  assert.ok(logs.some((line) => line.includes('recovery reconnect: fatal_desync')));
  session.quit();
});

test('看门狗：死亡状态记 dead，不触发位置修复或重连', () => {
  const { session, bots } = makeSession({}, { watchdogCheckMs: 1000 });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  bot.emit('death');
  session._checkBody(bot);
  assert.equal(session.status().watchdog.state, 'dead');
  assert.equal(session.status().state, 'connected');
  assert.equal(session.repairCount, 0);
  session.quit();
});

test('describeAttacker 识别玩家来源（username 或 players 映射），敌对生物与环境伤害区分', () => {
  const bot = {
    players: {
      Tester: { username: 'Tester', entity: { id: 9, name: 'Tester', type: 'player', position: { x: 1, y: 64, z: 2 } } },
    },
  };
  const direct = describeAttacker(bot, { id: 9, username: 'Tester', type: 'player', position: { x: 1, y: 64, z: 2 } });
  assert.equal(direct.is_player, true);
  assert.equal(direct.name, 'Tester');
  assert.deepEqual(direct.position, { x: 1, y: 64, z: 2 });

  const mapped = describeAttacker(bot, bot.players.Tester.entity);
  assert.equal(mapped.is_player, true);
  assert.equal(mapped.name, 'Tester');

  const zombie = describeAttacker(bot, { id: 5, name: 'zombie', type: 'mob', position: { x: 3, y: 64, z: 0 } });
  assert.equal(zombie.is_player, false);
  assert.equal(zombie.name, 'zombie');

  assert.equal(describeAttacker(bot, null), null);
  assert.equal(describeAttacker(bot, undefined), null);
});

test('被玩家攻击记录攻击者与时间到状态和日志，不改变默认行为', () => {
  const { session, bots, logs } = makeSession({}, { watchdogCheckMs: 1000 });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  const attacker = { id: 9, username: 'Tester', type: 'player', position: { x: 3, y: 64, z: 0 } };
  bot.health = 16;
  bot.emit('entityHurt', bot.entity, attacker);
  let st = session.status();
  assert.equal(st.attack_count, 1);
  assert.equal(st.player_attack_count, 1);
  assert.equal(st.last_attack.attacker.name, 'Tester');
  assert.equal(st.last_attack.attacker.is_player, true);
  assert.equal(st.last_attack.health, 16);
  assert.equal(typeof st.last_attack.ts, 'number');
  assert.equal(st.recent_attacks.length, 1);
  assert.ok(logs.some((line) => line.includes('attacked by player Tester#9')));

  // 非自己受击（其他实体被打）不记录
  bot.emit('entityHurt', { id: 99 }, attacker);
  assert.equal(session.status().attack_count, 1);

  // 生物攻击记录但不计入玩家攻击
  bot.emit('entityHurt', bot.entity, { id: 5, name: 'zombie', type: 'mob', position: { x: 2, y: 64, z: 0 } });
  st = session.status();
  assert.equal(st.attack_count, 2);
  assert.equal(st.player_attack_count, 1);
  assert.equal(st.last_attack.attacker.is_player, false);
  assert.ok(logs.some((line) => line.includes('hurt by zombie#5')));

  // 环境伤害（无 source）只记时间与血量
  bot.emit('entityHurt', bot.entity, undefined);
  st = session.status();
  assert.equal(st.attack_count, 3);
  assert.equal(st.last_attack.attacker, null);
  assert.ok(logs.some((line) => line.includes('hurt by unknown source')));
  session.quit();
});

test('被玩家攻击可选避让：默认只记录，evade 时交给自保反射远离攻击者', async () => {
  const record = makeSession({}, { watchdogCheckMs: 1000 });
  record.session.start();
  record.bots[0].emit('spawn');
  const attacker = { id: 9, username: 'Tester', type: 'player', position: { x: 5, y: 64, z: 0 } };
  record.bots[0].emit('entityHurt', record.bots[0].entity, attacker);
  assert.equal(await record.session.selfDefense.tick(), null, '默认记录模式不触发避让');
  record.session.quit();

  const evade = makeSession({}, {
    watchdogCheckMs: 1000,
    playerAttackReaction: 'evade',
    selfDefenseCheckMs: 60000,
  });
  evade.session.start();
  const bot = evade.bots[0];
  bot.emit('spawn');
  bot.emit('entityHurt', bot.entity, attacker);
  const res = await evade.session.selfDefense.tick();
  assert.ok(res, 'evade 模式应触发避让');
  assert.equal(res.reason, 'attacked_by_player');
  assert.equal(res.level, 'defense');
  assert.equal(res.nearest.name, 'Tester');
  assert.ok(res.target.x < 0, '应向远离攻击者（+x）的方向撤离');
  assert.equal(evade.session.status().last_attack.attacker.name, 'Tester');
  evade.session.stop();
  evade.session.quit();
});

test('恢复仲裁：死亡持有最高优先级，重生后释放', () => {
  const { session, bots } = makeSession({}, { watchdogCheckMs: 1000 });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  bot.emit('death');
  let st = session.status();
  assert.equal(st.recovery.active.action, 'death');
  assert.equal(st.recovery.active.priority, RECOVERY_PRIORITIES.death);
  bot.health = 20;
  bot.entity.position = { x: 1, y: 65, z: 2 };
  bot.emit('spawn');
  st = session.status();
  assert.equal(st.dead, false);
  assert.equal(st.recovery.active, null);
  assert.ok(st.recovery.history.some((ev) => ev.action === 'death' && ev.kind === 'acquired'));
  assert.ok(st.recovery.history.some((ev) => ev.action === 'death' && ev.kind === 'released'));
  session.quit();
});

test('恢复仲裁：位置修复走仲裁并可抢占自保，修复后释放', () => {
  const { session, bots } = makeSession({}, { watchdogCheckMs: 1000 });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  let preempted = false;
  const hold = session.requestRecovery('self_defense', {
    priority: RECOVERY_PRIORITIES.self_defense_preserve,
    reason: 'low_health',
    onPreempt: () => { preempted = true; },
  });
  assert.equal(hold.accepted, true);
  bot.entity.position = { x: NaN, y: 64, z: 0 };
  bot.emit('physicsTick');
  assert.equal(preempted, true, '位置修复应抢占低优先级自保');
  assert.equal(session.repairCount, 1);
  assert.equal(session.status().recovery.active, null, '修复完成后释放仲裁');
  assert.ok(session.status().recovery.history.some((ev) => ev.action === 'position_repair' && ev.kind === 'acquired'));
  session.quit();
});

test('恢复仲裁：看门狗重连经仲裁记录，任务抢占/恢复事件记入同一流水', async () => {
  const { session, bots, logs } = makeSession({}, {
    watchdogCheckMs: 1000,
    autoReconnect: true,
    livenessTransientMs: 0,
    livenessCacheMaxMs: 0,
    livenessFatalMs: 0,
    livenessDesyncHardMs: 0,
  });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  delete bot.entity;
  session._checkBody(bot);
  await new Promise((resolve) => setTimeout(resolve, 10));
  session.fatalDesync.check();
  let st = session.status();
  assert.equal(st.state, 'disconnected');
  assert.equal(st.recovery.quit_pending, true);
  assert.ok(logs.some((line) => line.includes('recovery_reconnect class=DESYNC') && line.includes('reason=entity_desync')));
  session.quit();

  const listeners = [];
  const kernel = {
    onEvent(fn) { listeners.push(fn); return () => {}; },
  };
  const { session: s2, bots: b2 } = makeSession({}, { watchdogCheckMs: 1000 });
  s2.start();
  b2[0].emit('spawn');
  s2.bindKernel(kernel);
  assert.equal(s2.kernel, kernel);
  assert.equal(listeners.length, 1);
  listeners[0]({ type: 'task_preempted', run_id: 'r1', task: 'terrain.flatten', by: 'woodcut.gather', by_run_id: 'r2', by_priority: 500 });
  assert.equal(s2.status().recovery.last.action, 'task_preempt');
  assert.equal(s2.status().recovery.last.reason, 'woodcut.gather');
  assert.deepEqual(s2.status().recovery.last.detail, {
    run_id: 'r1', task: 'terrain.flatten', by: 'woodcut.gather', by_run_id: 'r2',
  });
  listeners[0]({ type: 'task_resumed', run_id: 'r1', task: 'terrain.flatten' });
  assert.equal(s2.status().recovery.last.action, 'task_resume');
  s2.quit();
});

test('恢复仲裁：高优先级抢占低优先级，同级/低级被拒绝，同 key 续期', () => {
  const log = [];
  const arbiter = createRecoveryArbiter({ now: () => 100, log: (m) => log.push(m) });
  let preemptedBy = null;
  const low = arbiter.acquire('self_defense', {
    priority: RECOVERY_PRIORITIES.self_defense_defense,
    reason: 'hostile_nearby',
    onPreempt: (info) => { preemptedBy = info.by; },
  });
  assert.equal(low.accepted, true);

  const same = arbiter.acquire('self_defense', { priority: RECOVERY_PRIORITIES.self_defense_preserve, reason: 'low_health' });
  assert.equal(same.accepted, true);
  assert.equal(same.reentrant, true);
  assert.equal(same.token, low.token);

  const blocked = arbiter.acquire('position_repair', { priority: RECOVERY_PRIORITIES.self_defense_defense - 1, reason: 'position_invalid' });
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.blockedBy.action, 'self_defense');

  const high = arbiter.acquire('position_repair', {
    priority: RECOVERY_PRIORITIES.position_repair,
    reason: 'position_invalid',
  });
  assert.equal(high.accepted, true);
  assert.equal(preemptedBy, 'position_repair');
  assert.equal(arbiter.status().active.action, 'position_repair');

  arbiter.record('task_preempt', { priority: 500, reason: 'user.task', detail: { run_id: 'r1' } });
  assert.equal(arbiter.status().last.action, 'task_preempt');
  assert.equal(arbiter.release(high.token), true);
  assert.equal(arbiter.status().active, null);
  assert.equal(arbiter.release(high.token), false);
});
