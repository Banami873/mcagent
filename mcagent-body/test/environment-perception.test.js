'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  createEnvironmentPerception,
  SCAN_RADIUS_DEFAULT,
} = require('../src/environment_perception');
const { createSession } = require('../src/session');
const { createObserver } = require('../src/capabilities');

const AIR = { name: 'air', boundingBox: 'empty' };
const STONE = { name: 'stone', boundingBox: 'block' };
const LAVA = { name: 'lava', boundingBox: 'empty' };

function blockAtFromMap(blocks, defaults = 'flat') {
  return (pos) => {
    const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    if (blocks.has(key)) return blocks.get(key);
    if (defaults === 'flat') {
      if (pos.y <= 63) return STONE;
      return AIR;
    }
    if (defaults === 'air') return AIR;
    return null;
  };
}

function makeWorldBot(blocks, options = {}) {
  const listeners = new Map();
  const add = (event, fn, once = false) => {
    const wrapped = once ? (arg) => { remove(event, wrapped); fn(arg); } : fn;
    listeners.set(event, [...(listeners.get(event) || []), wrapped]);
  };
  const remove = (event, fn) => {
    listeners.set(event, (listeners.get(event) || []).filter((f) => f !== fn));
  };
  const blockAt = blockAtFromMap(blocks, options.defaults || 'flat');
  const bot = {
    entity: {
      id: 1,
      position: options.position || { x: 0.5, y: 64, z: 0.5 },
      yaw: 0,
      pitch: 0,
      velocity: { x: 0, y: 0, z: 0 },
      onGround: true,
    },
    health: 20,
    food: 20,
    game: { gameMode: 'survival' },
    players: {},
    entities: {},
    blockAt,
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
  };
  return bot;
}

function makeSession(blocks, botOptions = {}, sessionOptions = {}) {
  const bots = [];
  const logs = [];
  const session = createSession({
    createBot: () => {
      const bot = makeWorldBot(blocks, botOptions);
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

test('环境扫描：识别岩浆、可通行性与最安全撤离方向', () => {
  const blocks = new Map([['2,64,0', LAVA]]);
  const bot = makeWorldBot(blocks);
  const log = [];
  const perception = createEnvironmentPerception(bot, (m) => log.push(m));
  const scan = perception.scan(6);
  assert.equal(SCAN_RADIUS_DEFAULT, 6);
  assert.equal(scan.valid, true);
  assert.equal(scan.radius, 6);
  assert.equal(scan.lavaNearby, true);
  assert.equal(scan.waterNearby, false);
  assert.ok(scan.hazards.some((h) => h.type === 'lava'));
  assert.equal(scan.traversability.E, 'unsafe_lava');
  assert.notEqual(scan.escapeVector.direction, 'E');
  assert.equal(scan.standingOn, 'stone');
  assert.equal(scan.feetBlock, 'air');
  assert.equal(scan.stuckClass, 'terrain_deadlock');
  assert.ok(scan.locomotionRisk >= 8);
  assert.ok(log.some((line) => line.includes('environment_scan') && line.includes('hazardCount=1')));
});

test('环境扫描：封闭空间与悬崖识别', () => {
  const walled = new Map();
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    walled.set(`${dx},64,${dz}`, STONE);
    walled.set(`${dx},65,${dz}`, STONE);
  }
  const enclosed = createEnvironmentPerception(makeWorldBot(walled), () => {}).scan(6);
  assert.equal(enclosed.isEnclosed, true);
  assert.equal(enclosed.traversability.N, 'blocked');
  assert.equal(enclosed.stuckClass, 'collision_deadlock');

  const cliffBlocks = new Map([
    ['0,64,-1', AIR], ['0,63,-1', AIR], ['0,62,-1', AIR],
  ]);
  const cliff = createEnvironmentPerception(makeWorldBot(cliffBlocks), () => {}).scan(6);
  assert.equal(cliff.cliffNearby, true);
  assert.equal(cliff.cliffDirection, 'north');
});

test('环境扫描：位置异常返回无效而不是安全，并记录日志', () => {
  const bot = makeWorldBot(new Map());
  const log = [];
  const perception = createEnvironmentPerception(bot, (m) => log.push(m));

  bot.entity.position = { x: NaN, y: 64, z: 0 };
  let scan = perception.scan(6);
  assert.equal(scan.valid, false);
  assert.equal(scan.reason, 'position_invalid');
  assert.equal(scan.hazardSummary, 'position_invalid');
  assert.equal(scan.locomotionRisk, null);
  assert.deepEqual(scan.traversability, { N: 'unknown', S: 'unknown', E: 'unknown', W: 'unknown' });
  assert.ok(log.some((line) => line.includes('perception_position_invalid')));

  bot.entity.position = { x: 999999999, y: 64, z: 0 };
  scan = perception.scan(6);
  assert.equal(scan.valid, false);
  assert.equal(scan.reason, 'position_invalid');

  delete bot.entity;
  scan = perception.scan(6);
  assert.equal(scan.valid, false);
  assert.equal(scan.reason, 'no_entity');
});

test('环境扫描：危险记忆与 LLM 上下文摘要', () => {
  const perception = createEnvironmentPerception(makeWorldBot(new Map()), () => {});
  assert.equal(perception.isKnownHazard(3, 64, 4), false);
  perception.recordHazardPosition(3.2, 64.9, 4.1, 'lava');
  assert.equal(perception.isKnownHazard(3, 64, 4), true);
  assert.equal(perception.getHazardMemory().length, 1);
  const scan = perception.scan(6);
  assert.equal(scan.hazardMemorySize, 1);
  const ctx = perception.getLLMContext(scan);
  assert.ok(ctx.includes('standing_on'));
  assert.ok(ctx.includes('escape:'));
});

test('环境扫描接入会话：约每 3 秒扫 6 格并写入 status.environment，供观察接口与自保读取', async () => {
  const blocks = new Map([['2,64,0', LAVA]]);
  const { session, bots } = makeSession(blocks, {}, { perceptionIntervalMs: 3000, perceptionRadius: 6 });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  const st = session.status();
  assert.equal(st.environment.enabled, true);
  assert.equal(st.environment.interval_ms, 3000);
  assert.equal(st.environment.radius, 6);
  assert.equal(st.environment.error, null);
  assert.equal(typeof st.environment.scanned_at, 'number');
  assert.equal(st.environment.last_scan.valid, true);
  assert.equal(st.environment.last_scan.lavaNearby, true);

  // 统一快照 / 观察接口直接读 session.status()
  const snap = await createObserver({ session })({});
  assert.equal(snap.status.environment.last_scan.lavaNearby, true);

  // 自保把扫描结果作为补充数据源：近处岩浆触发 safety 级环境威胁并沿最安全方向撤离
  const res = await session.selfDefense.tick();
  assert.ok(res);
  assert.equal(res.reason, 'environment_hazard');
  assert.equal(res.level, 'safety');
  assert.ok(res.target);
  session.quit();
});

test('环境扫描：位置异常时状态里的扫描结果为无效', () => {
  const { session, bots } = makeSession(new Map(), {}, { perceptionIntervalMs: 60000 });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  bot.entity.position = { x: NaN, y: 64, z: NaN };
  const scan = session._runEnvironmentScan(bot);
  assert.equal(scan.valid, false);
  assert.equal(scan.reason, 'position_invalid');
  const st = session.status();
  assert.equal(st.environment.last_scan.valid, false);
  assert.equal(st.environment.last_scan.hazardSummary, 'position_invalid');
  session.quit();
});

test('环境扫描失败不阻塞主流程：记录错误、保留上次结果、恢复后清除错误', async () => {
  const { session, bots, logs } = makeSession(new Map(), {}, { perceptionIntervalMs: 10 });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  const first = session.lastEnvScan;
  assert.equal(first.valid, true);

  const original = session.environmentPerception.scan;
  session.environmentPerception.scan = () => { throw new Error('scan boom'); };
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(session.state, 'connected', '扫描失败不影响连接与主流程');
  const st = session.status();
  assert.equal(st.environment.error, 'scan boom');
  assert.equal(st.environment.last_scan, first, '失败时保留上一次有效结果');
  assert.ok(logs.some((line) => line.includes('environment scan failed: scan boom')));
  // 自保/移动等主流程仍可正常评估
  assert.equal(await session.selfDefense.tick(), null);

  session.environmentPerception.scan = original;
  const recovered = session._runEnvironmentScan(bot);
  assert.equal(recovered.valid, true);
  assert.equal(session.status().environment.error, null);
  session.quit();
});

test('环境扫描可通过 environmentScan=false 关闭', () => {
  const { session, bots } = makeSession(new Map(), {}, { environmentScan: false });
  session.start();
  bots[0].emit('spawn');
  const st = session.status();
  assert.equal(st.environment.enabled, false);
  assert.equal(st.environment.last_scan, null);
  assert.equal(session.environmentPerception, null);
  session.quit();
});
