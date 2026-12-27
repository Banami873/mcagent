'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const {
  createEntityLivenessMonitor,
  STATES,
} = require('../src/entity_liveness');
const { createPositionGuard } = require('../src/position_guard');
const { createRecoveryEngine } = require('../src/recovery_engine');
const { createFatalDesyncRecovery } = require('../src/fatal_desync_recovery');
const { createHealthIntegrityWatchdog } = require('../src/health_integrity_watchdog');
const { createLocomotionRecovery } = require('../src/locomotion_recovery');
const { createDamagePipeline } = require('../src/damage_pipeline');

function fakeBot(extra = {}) {
  const listeners = new Map();
  const add = (event, fn, once = false) => {
    const wrapped = once ? (arg) => { remove(event, wrapped); fn(arg); } : fn;
    listeners.set(event, [...(listeners.get(event) || []), wrapped]);
  };
  const remove = (event, fn) => {
    listeners.set(event, (listeners.get(event) || []).filter((f) => f !== fn));
  };
  return {
    entity: {
      id: 1,
      position: { x: 0.5, y: 64, z: 0.5 },
      yaw: 0,
      pitch: 0,
      velocity: { x: 0, y: 0, z: 0 },
      onGround: true,
    },
    health: 20,
    food: 20,
    players: {},
    entities: {},
    quitCalls: 0,
    quit() { this.quitCalls += 1; },
    once(event, fn) { add(event, fn, true); },
    on(event, fn) { add(event, fn, false); },
    removeListener(event, fn) { remove(event, fn); },
    emit(event, ...args) { for (const fn of [...(listeners.get(event) || [])]) fn(...args); },
    listenerCount(event) { return (listeners.get(event) || []).length; },
    ...extra,
  };
}

test('实体存活监控：五态迁移、缓存位置与致命失同步判定', () => {
  let now = 0;
  const bot = fakeBot();
  const logs = [];
  const mon = createEntityLivenessMonitor(bot, (m) => logs.push(m), {
    now: () => now,
    transientMs: 500,
    cacheMaxMs: 5000,
    fatalThresholdMs: 8000,
    desyncHardMs: 5000,
  });
  mon.tick();
  assert.equal(mon.getState(), STATES.LIVE_VALID);
  assert.deepEqual(mon.getBestPosition(), { pos: { x: 0.5, y: 64, z: 0.5 }, source: 'live' });

  bot.entity.position = { x: NaN, y: 64, z: 0.5 };
  now = 100;
  mon.tick();
  assert.equal(mon.getState(), STATES.LIVE_TRANSIENT_INVALID);
  assert.equal(mon.getBestPosition().source, 'cached');

  now = 600;
  mon.tick();
  assert.equal(mon.getState(), STATES.LIVE_STALE_USING_CACHE);
  assert.equal(mon.isDesynced(), false);

  now = 6000;
  mon.tick();
  assert.equal(mon.getState(), STATES.LIVE_RECOVERING);
  assert.equal(mon.isDesynced(), true);
  assert.equal(mon.getBestPosition().source, 'unknown');

  now = 9000;
  mon.tick();
  assert.equal(mon.getState(), STATES.LIVE_FATAL);

  bot.entity.position = { x: 1.5, y: 65, z: 0.5 };
  now = 9100;
  mon.tick();
  assert.equal(mon.getState(), STATES.LIVE_VALID);
  assert.equal(mon.isDesynced(), false);
  assert.ok(logs.some((line) => line.includes('liveness_state_change') && line.includes('LIVE_FATAL')));
});

test('位置守护：物理 tick 回填非法分量并走恢复仲裁，连续异常超限只上报 DESYNC', () => {
  let now = 0;
  const bot = fakeBot();
  const liveness = createEntityLivenessMonitor(bot, () => {}, { now: () => now });
  liveness.tick();
  now = 10;
  const logs = [];
  const reconnects = [];
  const recovery = createRecoveryEngine({
    now: () => now,
    log: (m) => logs.push(m),
    onReconnect: (reason, ctx) => reconnects.push({ reason, ctx }),
  });
  const restores = [];
  const guard = createPositionGuard(bot, liveness, (m) => logs.push(m), recovery, {
    reconnectAfterTicks: 2,
    onRestore: (info) => restores.push(info),
  });
  bot.entity.position = { x: NaN, y: 64, z: NaN };
  bot.entity.velocity = { x: NaN, y: 1, z: NaN };
  bot.emit('physicsTick');
  assert.deepEqual(bot.entity.position, { x: 0.5, y: 64, z: 0.5 });
  assert.deepEqual(bot.entity.velocity, { x: 0, y: 1, z: 0 });
  assert.equal(guard.getRestoreCount(), 1);
  assert.equal(restores.length, 1);
  assert.equal(recovery.status().active, null, '修复后释放仲裁');
  assert.ok(recovery.status().history.some((ev) => ev.action === 'position_repair' && ev.kind === 'acquired'));
  assert.ok(logs.some((line) => line.includes('position_guard_restored')));

  // 连续异常超过 reconnectAfterTicks 后只上报 DESYNC，不自行 quit
  for (let i = 0; i < 3; i += 1) {
    bot.entity.position = { x: NaN, y: 64, z: NaN };
    bot.emit('physicsTick');
  }
  assert.equal(reconnects.length, 1);
  assert.equal(reconnects[0].reason, 'entity_desync');
  assert.equal(reconnects[0].ctx.source, 'position_guard_unrecoverable');
  assert.equal(bot.quitCalls, 0);
  guard.stop();
  assert.equal(bot.listenerCount('physicsTick'), 0);
});

test('恢复仲裁：症状映射升级阶梯（STUCK/TASK/CRITICAL_HP）与跨类压制', () => {
  let now = 0;
  const events = [];
  const logs = [];
  const make = () => createRecoveryEngine({
    now: () => now,
    log: (m) => logs.push(m),
    onReconnect: (reason, ctx) => events.push(['reconnect', reason, ctx.class, ctx.level]),
    onCancelMotion: (reason) => events.push(['cancel', reason]),
    onBlindSurvival: (ctx) => events.push(['blind', Boolean(ctx.stuck)]),
    onEscape: () => events.push(['escape']),
  });

  let eng = make();
  eng.report('STUCK', { source: 't' });
  now = 5000;
  eng.report('STUCK', { source: 't' });
  now = 10000;
  eng.report('STUCK', { source: 't' });
  assert.deepEqual(events, [
    ['cancel', 'recovery_stuck'],
    ['cancel', 'recovery_stuck'],
    ['blind', true],
    ['reconnect', 'stuck_reconnect', 'STUCK', 3],
  ]);

  events.length = 0;
  now = 0;
  eng = make();
  eng.report('TASK_HUNG');
  now = 8000;
  eng.report('TASK_HUNG');
  now = 16000;
  eng.report('TASK_HUNG');
  now = 24000;
  eng.report('TASK_HUNG');
  assert.deepEqual(events, [
    ['cancel', 'recovery_task'],
    ['cancel', 'recovery_task'],
    ['cancel', 'recovery_task'],
    ['escape'],
    ['reconnect', 'recovery_reconnect', 'TASK', 4],
  ]);

  events.length = 0;
  now = 0;
  eng = make();
  eng.report('CRITICAL_HP');
  now = 8000;
  eng.report('CRITICAL_HP');
  assert.deepEqual(events, [
    ['blind', false],
    ['cancel', 'recovery_critical_hp'],
    ['escape'],
  ]);

  events.length = 0;
  now = 0;
  eng = make();
  eng.report('MOVEMENT_TIMEOUT_STREAK');
  now = 100;
  eng.report('TASK_HUNG');
  assert.equal(events.filter((e) => e[0] === 'cancel').length, 1, '高优先类冷却期内压制低优先类');
  assert.ok(logs.some((line) => line.includes('recovery_suppressed')));
  eng.report('NOT_A_SYMPTOM');
  assert.ok(logs.some((line) => line.includes('recovery_unknown_symptom')));
  eng.resetAll();
  assert.equal(eng.status().quit_pending, false);
});

test('恢复仲裁：同一类冷却期内不重复执行，衰减后重置级别', () => {
  let now = 0;
  const calls = [];
  const eng = createRecoveryEngine({
    now: () => now,
    log: () => {},
    onCancelMotion: () => calls.push('cancel'),
  });
  eng.report('STUCK');
  now = 100;
  eng.report('STUCK');
  assert.equal(calls.length, 1);
  now = 70000;
  eng.report('STUCK');
  assert.equal(calls.length, 2);
  assert.equal(eng.getState().STUCK.level, 1, '超过衰减时间后重新从 1 级开始');
});

test('致命失同步轮询：超限后只上报一次并停止，回调异常不触发 quit', () => {
  let now = 100;
  const bot = fakeBot();
  const liveness = createEntityLivenessMonitor(bot, () => {}, { now: () => now });
  liveness.tick();
  bot.entity.position = { x: NaN, y: 64, z: 0.5 };
  liveness.tick(); // invalidSince = 100
  now = 6000;
  const logs = [];
  const reported = [];
  let stopped = 0;
  const poller = createFatalDesyncRecovery(
    bot,
    liveness,
    (m) => logs.push(m),
    (ctx) => reported.push(ctx),
    {
      intervalMs: 10,
      setInterval: () => ({ id: 1 }),
      clearInterval: () => { stopped += 1; },
    },
  );
  poller.check();
  assert.equal(reported.length, 1);
  assert.equal(reported[0].source, 'fatal_desync');
  assert.equal(poller.hasReported(), true);
  assert.equal(stopped, 1);
  poller.check();
  assert.equal(reported.length, 1, '已上报后不重复上报');
  assert.ok(logs.some((line) => line.includes('fatal_desync_quit')));
  assert.equal(bot.quitCalls, 0);

  const logs2 = [];
  const bot2 = fakeBot();
  const l2 = createEntityLivenessMonitor(bot2, () => {}, { now: () => now, desyncHardMs: 0 });
  bot2.entity.position = { x: NaN, y: 64, z: 0.5 };
  l2.tick();
  now += 10;
  const p2 = createFatalDesyncRecovery(bot2, l2, (m) => logs2.push(m), () => { throw new Error('report fail'); }, {
    setInterval: () => ({ id: 2 }),
    clearInterval: () => {},
  });
  p2.check();
  assert.ok(logs2.some((line) => line.includes('fatal_desync_report_error report fail')));
  assert.equal(bot2.quitCalls, 0);
});

test('生命完整性看门狗：发现事件流未捕获的掉血，受反应时间窗与触发冷却保护', () => {
  let now = 100000;
  const bot = fakeBot();
  const logs = [];
  const triggers = [];
  let lastReactionAt = 0;
  const wd = createHealthIntegrityWatchdog(
    bot,
    (m) => logs.push(m),
    (info) => triggers.push(info),
    () => lastReactionAt,
    { now: () => now, dropThreshold: 2, windowMs: 2000, triggerCooldownMs: 8000 },
  );
  wd.tick();
  now += 1000;
  bot.health = 15;
  wd.tick();
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].hpDropped, 5);
  assert.equal(triggers[0].hpNow, 15);
  assert.ok(logs.some((line) => line.includes('silent_damage_detected')));

  now += 500;
  bot.health = 10;
  wd.tick();
  assert.equal(triggers.length, 1, '触发冷却内不重复上报');

  now += 9000;
  lastReactionAt = now - 100;
  bot.health = 4;
  wd.tick();
  assert.equal(triggers.length, 1, '近期已有伤害反应时不误报');
  bot.health = NaN;
  wd.tick();
  lastReactionAt = 0;
  bot.health = 20;
  wd.tick();
});

test('卡住脱困：原始控制状态执行序列与按危险类型定向脱困', async () => {
  const bot = fakeBot();
  const controls = [];
  let clears = 0;
  bot.setControlState = (k, v) => controls.push([k, v]);
  bot.clearControlStates = () => { clears += 1; };
  const logs = [];
  const loco = createLocomotionRecovery(bot, (m) => logs.push(m), { delay: () => Promise.resolve() });

  await loco.runEscapeSequence('stuck', {
    valid: true,
    escapeVector: { direction: 'W', label: 'west', dx: -1, dz: 0, score: 0 },
  });
  assert.ok(logs.some((line) => line.includes('escape_oriented direction=W')));
  assert.ok(logs.some((line) => line.includes('escape_attempt method=sequence_start label=stuck')));
  assert.ok(logs.some((line) => line.includes('escape_success method=sequence_complete label=stuck')));
  assert.ok(controls.some(([k, v]) => k === 'jump' && v === true));
  assert.ok(clears > 0);

  logs.length = 0;
  await loco.runHazardEscape('lava_immobilization', {
    valid: true,
    escapeVector: { direction: 'E', label: 'east', dx: 1, dz: 0, score: 0 },
  }, 'lava');
  assert.ok(logs.some((line) => line.includes('escape_attempt method=directed label=lava')));
  assert.ok(logs.some((line) => line.includes('escape_attempt method=climb label=lava')));

  // 无 clearControlStates 时逐键复位
  const bot2 = fakeBot();
  const controls2 = [];
  bot2.setControlState = (k, v) => controls2.push([k, v]);
  const loco2 = createLocomotionRecovery(bot2, () => {}, { delay: () => Promise.resolve() });
  await loco2.runHazardEscape('collision_deadlock', { valid: false }, 'dead');
  assert.ok(controls2.some(([k, v]) => k === 'jump' && v === false));
});

test('伤害管线：默认只记录玩家攻击，evade 模式才通知自保；生物与环境伤害统一分类', () => {
  let now = 100000;
  const bot = fakeBot({
    blockAt(pos) {
      if (pos.x === 1 && pos.y === 64 && pos.z === 0) return { name: 'lava', boundingBox: 'empty' };
      return null;
    },
  });
  bot.players = { Tester: { username: 'Tester', entity: { id: 9, type: 'player' } } };
  const logs = [];
  const hazardRecords = [];
  const envPerception = { recordHazardPosition: (...args) => hazardRecords.push(args) };
  const evadeCalls = [];
  const pipeline = createDamagePipeline({
    bot,
    log: (m) => logs.push(m),
    envPerception,
    onPlayerEvade: (a) => evadeCalls.push(a),
    options: { playerAttackReaction: 'record', now: () => now, processIntervalMs: 1000000 },
  });

  const player = { id: 9, username: 'Tester', type: 'player', position: { x: 2, y: 64, z: 0 } };
  bot.health = 18;
  bot.emit('entityHurt', bot.entity, player);
  assert.equal(pipeline.status().attack_count, 1);
  assert.equal(pipeline.status().player_attack_count, 1);
  assert.equal(pipeline.status().last_attack.attacker.name, 'Tester');
  assert.equal(pipeline.status().last_attack.attacker.is_player, true);
  assert.equal(evadeCalls.length, 0, '默认记录模式不触发避让');
  pipeline.processDamageWindow();
  assert.ok(logs.some((line) => line.includes('attacked by player Tester#9')));
  assert.ok(logs.some((line) => line.includes('damage_route type=player player=Tester reaction=record')));

  now += 5000;
  bot.emit('entityHurt', { id: 99 }, player);
  assert.equal(pipeline.status().attack_count, 1, '非自身受击不记录');

  bot.emit('entityHurt', bot.entity, { id: 5, name: 'zombie', type: 'mob', position: { x: 2, y: 64, z: 0 } });
  pipeline.processDamageWindow();
  assert.equal(pipeline.status().attack_count, 2);
  assert.equal(pipeline.status().player_attack_count, 1);
  assert.ok(logs.some((line) => line.includes('hurt by zombie#5')));
  assert.ok(logs.some((line) => line.includes('damage_route type=mob mob=zombie')));

  now += 5000;
  bot.emit('entityHurt', bot.entity, undefined);
  pipeline.processDamageWindow();
  assert.equal(pipeline.status().attack_count, 3);
  assert.equal(pipeline.status().last_attack.attacker, null);
  assert.ok(logs.some((line) => line.includes('hurt by unknown source')));
  assert.equal(pipeline.getHazardZonesCount(), 1);
  assert.equal(hazardRecords.length, 1);
  assert.ok(logs.some((line) => line.includes('hazard_detected name=lava')));

  // evade 模式
  const evadeCalls2 = [];
  const evadeLogs = [];
  const p2 = createDamagePipeline({
    bot: fakeBot(),
    log: (m) => evadeLogs.push(m),
    onPlayerEvade: (a) => evadeCalls2.push(a),
    options: { playerAttackReaction: 'evade', now: () => now, processIntervalMs: 1000000 },
  });
  const bot2 = fakeBot();
  bot2.players = bot.players;
  const p3 = createDamagePipeline({
    bot: bot2,
    log: (m) => evadeLogs.push(m),
    onPlayerEvade: (a) => evadeCalls2.push(a),
    options: { playerAttackReaction: 'evade', now: () => now, processIntervalMs: 1000000 },
  });
  bot2.emit('entityHurt', bot2.entity, player);
  assert.equal(evadeCalls2.length, 1);
  assert.equal(evadeCalls2[0].name, 'Tester');
  p3.processDamageWindow();
  assert.ok(evadeLogs.some((line) => line.includes('damage_route type=player player=Tester reaction=evade')));

  // 位置非法且无缓存时跳过捕获，不抛错
  const skippedLogs = [];
  const bot3 = fakeBot();
  bot3.entity.position = { x: NaN, y: 64, z: 0 };
  const p4 = createDamagePipeline({
    bot: bot3,
    log: (m) => skippedLogs.push(m),
    options: { now: () => now, processIntervalMs: 1000000 },
  });
  bot3.emit('entityHurt', bot3.entity, player);
  assert.equal(p4.status().attack_count, 0);
  assert.ok(skippedLogs.some((line) => line.includes('damage_capture_skipped')));

  pipeline.stop();
  p2.stop();
  p3.stop();
  p4.stop();
  bot.emit('entityHurt', bot.entity, player);
  assert.equal(pipeline.status().attack_count, 3, 'stop 后不再监听受击');
});
