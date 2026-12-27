'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createSession } = require('../src/session');

function fakeBotFactory(options = {}) {
  const listeners = new Map();
  const add = (event, fn, once = false) => {
    const wrapped = once ? (arg) => { remove(event, wrapped); fn(arg); } : fn;
    listeners.set(event, [...(listeners.get(event) || []), wrapped]);
  };
  const remove = (event, fn) => {
    listeners.set(event, (listeners.get(event) || []).filter((f) => f !== fn));
  };
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 }, onGround: true },
    health: 20,
    food: 20,
    game: { gameMode: 'survival' },
    players: { Mono_official: {} },
    pathfinder: {
      goal: null,
      setGoalCalls: [],
      stopCalls: 0,
      setGoal(goal) {
        this.goal = goal;
        this.setGoalCalls.push(goal);
      },
      stop() {
        this.stopCalls += 1;
        this.goal = null;
      },
    },
    clearControlCalls: 0,
    clearControlStates() {
      bot.clearControlCalls += 1;
    },
    loadPlugin() {},
    chat(text) {
      bot.chats.push(text);
    },
    chats: [],
    quit() {
      bot.quitCalls += 1;
    },
    quitCalls: 0,
    once(event, fn) {
      add(event, fn, true);
    },
    on(event, fn) {
      add(event, fn, false);
    },
    removeListener(event, fn) {
      remove(event, fn);
    },
    emit(event, arg) {
      for (const fn of [...(listeners.get(event) || [])]) fn(arg);
    },
    listenerCount(event) {
      return (listeners.get(event) || []).length;
    },
    ...options,
  };
  return bot;
}

function makeSession(botOptions, sessionOptions = {}) {
  const bots = [];
  const session = createSession({
    createBot: () => {
      const bot = fakeBotFactory(botOptions);
      bots.push(bot);
      return bot;
    },
    autoReconnect: false,
    ...sessionOptions,
  });
  return { session, bots };
}

test('spawn 后状态为 connected 并带坐标', () => {
  const { session, bots } = makeSession();
  session.start();
  bots[0].emit('spawn');
  const status = session.status();
  assert.equal(status.connected, true);
  assert.equal(status.self.x, 0);
  assert.equal(status.self.gamemode, 'survival');
  assert.equal(status.self.held, null);
  bots[0].heldItem = { name: 'stone_pickaxe', count: 1 };
  assert.deepEqual(session.status().self.held, { name: 'stone_pickaxe', count: 1 });
});

test('默认以锁定的 26.3 连接，不走自动探测的 version:false', () => {
  const seen = [];
  const session = createSession({
    createBot: (opts) => {
      seen.push(opts);
      return fakeBotFactory();
    },
    autoReconnect: false,
  });
  session.start();
  assert.equal(seen[0].version, '26.3');
  assert.equal(seen[0].port, 25575);
  assert.equal(seen[0].auth, 'offline');
});

test('/stop 取消在途移动并返回 stopped', async () => {
  const { session, bots } = makeSession();
  session.start();
  bots[0].emit('spawn');

  const movePromise = session.move({ x: 100, y: 64, z: 100, request_id: 'm1' });
  await new Promise((resolve) => setTimeout(resolve, 120));
  const stopResult = session.stop();
  assert.equal(stopResult.stopped, true);
  assert.equal(stopResult.had_motion, true);

  const result = await movePromise;
  assert.equal(result.result, 'stopped');
  assert.equal(result.request_id, 'm1');
  assert.ok(result.elapsed_ms < 2000, `叫停应在 1 秒量级生效，实际 ${result.elapsed_ms}ms`);
  assert.equal(bots[0].pathfinder.goal, null);
  // 停止走 pathfinder 自己的 fullStop 路径：stop() 置标记，setGoal(null) 触发
  // resetPath→fullStop（清控制状态并归零速度）；不再额外直接调 clearControlStates
  assert.equal(bots[0].pathfinder.stopCalls, 1);
  assert.equal(bots[0].pathfinder.setGoalCalls.at(-1), null);
  assert.equal(bots[0].clearControlCalls, 0);
  assert.equal(bots[0].listenerCount('goal_reached'), 0);
});

test('/stop 幂等：无在途任务时不报错', () => {
  const { session } = makeSession();
  session.start();
  const first = session.stop();
  const second = session.stop();
  assert.equal(first.stopped, true);
  assert.equal(first.had_motion, false);
  assert.equal(second.stopped, true);
  assert.equal(second.had_motion, false);
});

test('移动途中再发移动返回 busy，不打断原任务', async () => {
  const { session, bots } = makeSession();
  session.start();
  bots[0].emit('spawn');
  const first = session.move({ x: 100, y: 64, z: 100, request_id: 'a' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  await assert.rejects(() => session.move({ x: 1, y: 64, z: 1 }), /busy/);
  session.stop();
  const result = await first;
  assert.equal(result.result, 'stopped');
});

test('移动提前失败（bot.on 缺失/内部异常）清掉本次 motion，后续移动不误报 busy', async () => {
  const { session, bots } = makeSession();
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  session.movements = { liquidCost: 1 };

  const originalOn = bot.on;
  bot.on = undefined;
  await assert.rejects(
    () => session.move({ x: 10, y: 64, z: 10, avoid_water: true, request_id: 'early-1' }),
    /bot\.on is required/,
  );
  assert.equal(session.motion, null);
  assert.equal(session.status().motion, null);
  assert.equal(session.movements.liquidCost, 1, '提前失败也要恢复液体代价');

  let onCalls = 0;
  bot.on = (...args) => {
    onCalls += 1;
    if (onCalls === 2) throw new Error('listener boom');
    return originalOn.apply(bot, args);
  };
  await assert.rejects(
    () => session.move({ x: 10, y: 64, z: 10, request_id: 'early-2' }),
    /listener boom/,
  );
  assert.equal(session.motion, null);
  assert.equal(bot.listenerCount('goal_reached'), 0, '已注册的监听应被清掉');

  bot.on = originalOn;
  const result = await session.move({ x: 10, y: 64, z: 10, timeout_ms: 30, request_id: 'after' });
  assert.equal(result.result, 'timeout');
  assert.equal(result.request_id, 'after');
  assert.equal(session.motion, null);
});

test('到达由 pathfinder 的 goal_reached 事件判定，不按坐标轮询', async () => {
  const { session, bots } = makeSession();
  session.start();
  bots[0].emit('spawn');
  let settled = false;
  const p = session.move({ x: 50, y: 64, z: 50, range: 1, request_id: 'far' }).then((r) => {
    settled = true;
    return r;
  });
  // 坐标仍在范围外、也没有到达事件：不得提前判到达
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(settled, false);
  // 到达事件到达时角色需真的在请求坐标 range 内才结算（1.2 格不判到达见下一测试）
  bots[0].entity.position = { x: 50.2, y: 64, z: 50 };
  bots[0].emit('goal_reached');
  const result = await p;
  assert.equal(result.result, 'arrived');
  assert.equal(result.request_id, 'far');
  assert.ok(result.distance <= 1);
  assert.equal(bots[0].listenerCount('goal_reached'), 0);
});

test('在途移动遇到异常断线立即返回 disconnected', async () => {
  const { session, bots } = makeSession();
  session.start();
  bots[0].emit('spawn');
  const p = session.move({ x: 50, y: 64, z: 50, request_id: 'd1' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  bots[0].emit('end', 'socketClosed');
  const result = await p;
  assert.equal(result.result, 'disconnected');
  assert.equal(session.status().state, 'disconnected');
});

test('timeout_ms 到期返回 timeout 并清空目标', async () => {
  const { session, bots } = makeSession();
  session.start();
  bots[0].emit('spawn');
  const result = await session.move({ x: 50, y: 64, z: 50, timeout_ms: 60, request_id: 't1' });
  assert.equal(result.result, 'timeout');
  assert.equal(result.request_id, 't1');
  assert.equal(bots[0].pathfinder.goal, null);
  assert.equal(session.status().motion, null);
});

test('未连接时 chat/move 返回 not_connected', async () => {
  const { session } = makeSession();
  session.start();
  assert.throws(() => session.chat('hi'), /not_connected/);
  await assert.rejects(() => session.move({ x: 1, y: 64, z: 1 }), /not_connected/);
});

test('手动退出后不重连', () => {
  const { session, bots } = makeSession();
  session.start();
  session.quit();
  const status = session.status();
  assert.equal(status.manual_exit, true);
  assert.equal(status.connected, false);
  assert.equal(status.state, 'quit');
});

test('手动退出后 socket 的 end 事件不把状态改回 disconnected', () => {
  let created = 0;
  const bots = [];
  const session = createSession({
    createBot: () => {
      created += 1;
      const bot = fakeBotFactory();
      bots.push(bot);
      return bot;
    },
    autoReconnect: true,
  });
  session.start();
  bots[0].emit('spawn');
  session.quit();
  // 真实 mineflayer 的 bot.quit() 会异步触发 end
  bots[0].emit('end', 'disconnect.quitting');
  const status = session.status();
  assert.equal(status.state, 'quit');
  assert.equal(status.manual_exit, true);
  assert.equal(status.disconnect_reason, 'manual_exit');
  assert.equal(status.reconnect_attempt, 0);
  assert.equal(created, 1);
});

test('chat 记录次数并校验长度', () => {
  const { session, bots } = makeSession();
  session.start();
  bots[0].emit('spawn');
  session.chat('hello', 'c1');
  assert.equal(bots[0].chats[0], 'hello');
  assert.equal(session.status().chat_count, 1);
  assert.throws(() => session.chat('x'.repeat(300)), /text_too_long/);
});

function makeReconnectSession() {
  const bots = [];
  const session = createSession({
    createBot: () => {
      const bot = fakeBotFactory();
      bots.push(bot);
      return bot;
    },
    autoReconnect: true,
  });
  return { session, bots };
}

test('异常断线后按 1/2/4/8/16 秒退避重连，最多 5 次尝试', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, bots } = makeReconnectSession();
  session.start();
  bots[0].emit('spawn');
  assert.equal(bots.length, 1);

  // 异常断线（非手动退出）：进入 disconnected 并安排重连
  bots[0].emit('end', 'socketClosed');
  let status = session.status();
  assert.equal(status.state, 'disconnected');
  assert.equal(status.connected, false);
  assert.equal(status.disconnect_reason, 'end:socketClosed');
  assert.equal(status.reconnect_attempt, 1);
  assert.equal(bots.length, 1, '断线当下不得同步新建连接');

  // 依次验证 1s、2s、4s、8s、16s 五档退避：差 1ms 不重连，到点才新建
  const delays = [1000, 2000, 4000, 8000, 16000];
  for (let i = 0; i < delays.length; i += 1) {
    const before = bots.length;
    t.mock.timers.tick(delays[i] - 1);
    assert.equal(bots.length, before, `第 ${i + 1} 次重连不应早于 ${delays[i]}ms`);
    t.mock.timers.tick(1);
    assert.equal(bots.length, before + 1, `第 ${i + 1} 次应在 ${delays[i]}ms 重连`);
    status = session.status();
    assert.equal(status.state, 'connecting');
    assert.equal(status.reconnect_attempt, i + 1);
    // 重连后的连接再次异常断开，进入下一档退避
    bots.at(-1).emit('end', 'still_down');
  }

  // 第 5 次尝试也失败：达到上限，不再新建连接也不再累计
  status = session.status();
  assert.equal(status.state, 'disconnected');
  assert.equal(status.reconnect_attempt, 5);
  assert.equal(bots.length, 6, '首次 + 5 次重连 = 6 次 createBot');
  t.mock.timers.tick(10 * 60 * 1000);
  assert.equal(bots.length, 6, '达到 5 次上限后即使等待更久也不得继续重连');
  assert.equal(session.status().state, 'disconnected');
  assert.equal(session.status().reconnect_attempt, 5);
  t.mock.timers.reset();
});

test('spawn 后重连计数归零，再次断线从 1 秒重新退避', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, bots } = makeReconnectSession();
  session.start();
  bots[0].emit('spawn');

  bots[0].emit('end', 'a');
  t.mock.timers.tick(1000);
  assert.equal(bots.length, 2);
  bots[1].emit('end', 'b');
  t.mock.timers.tick(2000);
  assert.equal(bots.length, 3);
  assert.equal(session.status().reconnect_attempt, 2);

  // 重连成功后 spawn：尝试计数归零
  bots[2].emit('spawn');
  assert.equal(session.status().state, 'connected');
  assert.equal(session.status().reconnect_attempt, 0);

  // 再次异常断线：重新从 1000ms 起算，而不是接着 4000ms
  bots[2].emit('end', 'c');
  assert.equal(session.status().state, 'disconnected');
  assert.equal(session.status().reconnect_attempt, 1);
  t.mock.timers.tick(999);
  assert.equal(bots.length, 3);
  t.mock.timers.tick(1);
  assert.equal(bots.length, 4);
  assert.equal(session.status().state, 'connecting');
  t.mock.timers.reset();
});

test("收到 'kicked' 记录原因，随后 'end' 进入 disconnected 并安排重连", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, bots } = makeReconnectSession();
  session.start();
  bots[0].emit('spawn');

  bots[0].emit('kicked', 'banned: 重复登录');
  assert.equal(session.status().disconnect_reason, 'kicked:banned: 重复登录');
  assert.equal(session.status().state, 'connected', "kicked 本身只记录原因，断线与重连由 end 触发");

  bots[0].emit('end', 'kicked');
  const status = session.status();
  assert.equal(status.state, 'disconnected');
  assert.equal(status.disconnect_reason, 'kicked:banned: 重复登录', 'end 不得覆盖已记录的 kicked 原因');
  assert.equal(status.reconnect_attempt, 1);
  t.mock.timers.tick(1000);
  assert.equal(bots.length, 2, 'kicked 后的异常断线应安排重连');

  // 重连后的 bot 收到结构化 kicked 原因：序列化记录；随后 error/end 保留先到者
  bots[1].emit('spawn');
  bots[1].emit('kicked', { text: '你已被服务器踢出' });
  assert.equal(session.status().disconnect_reason, 'kicked:{"text":"你已被服务器踢出"}');
  bots[1].emit('end', 'kicked');
  assert.equal(session.status().state, 'disconnected');
  assert.equal(session.status().disconnect_reason, 'kicked:{"text":"你已被服务器踢出"}');
  assert.equal(session.status().reconnect_attempt, 1);
  t.mock.timers.tick(1000);
  assert.equal(bots.length, 3);
  t.mock.timers.reset();
});

test('error 事件记录原因，后续 end 保留该原因并安排重连', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, bots } = makeReconnectSession();
  session.start();
  bots[0].emit('spawn');
  bots[0].emit('error', new Error('ECONNRESET'));
  assert.equal(session.status().disconnect_reason, 'error:ECONNRESET');
  bots[0].emit('end', 'socketClosed');
  assert.equal(session.status().state, 'disconnected');
  assert.equal(session.status().disconnect_reason, 'error:ECONNRESET');
  assert.equal(session.status().reconnect_attempt, 1);
  t.mock.timers.tick(1000);
  assert.equal(bots.length, 2);
  assert.equal(session.status().state, 'connecting');
  assert.equal(session.status().disconnect_reason, null, '新建连接时清空上一次的断线原因');
  t.mock.timers.reset();
});

test('手动退出清除待执行的重连定时器，到点也不新建连接', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, bots } = makeReconnectSession();
  session.start();
  bots[0].emit('spawn');

  // 异常断线先安排了 1000ms 重连；在到点前手动退出
  bots[0].emit('end', 'socketClosed');
  assert.equal(session.status().reconnect_attempt, 1);
  session.quit();
  assert.equal(session.status().state, 'quit');
  assert.equal(session.status().manual_exit, true);

  // 到点（及超过 60 秒）不得新建连接
  t.mock.timers.tick(60 * 1000);
  assert.equal(bots.length, 1, '手动退出后到重连延迟也不得新建连接');
  let status = session.status();
  assert.equal(status.state, 'quit');
  assert.equal(status.manual_exit, true);
  assert.equal(status.disconnect_reason, 'manual_exit');

  // 旧 socket 再补一个 end，仍保持 quit 且不安排重连
  bots[0].emit('end', 'disconnect.quitting');
  t.mock.timers.tick(60 * 1000);
  assert.equal(bots.length, 1);
  status = session.status();
  assert.equal(status.state, 'quit');
  assert.equal(status.manual_exit, true);
  assert.equal(status.connected, false);
  t.mock.timers.reset();
});

test('到达后按真实距离核对：1.2 格不判到达，收紧半径后到 1 格内才 arrived', async () => {
  const { session, bots } = makeSession();
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  bot.entity.position = { x: 10.3, y: 111, z: 5.5 };
  const p = session.move({ x: 11.5, y: 111, z: 5.5, range: 1, request_id: 'g1' });
  await new Promise((r) => setTimeout(r, 10));
  bot.emit('goal_reached');
  await new Promise((r) => setTimeout(r, 10));
  // 第一次 goal_reached 不结算，改发更小半径的新目标
  assert.equal(bot.pathfinder.setGoalCalls.length, 2);
  assert.equal(bot.pathfinder.setGoalCalls[1].rangeSq, 0.25);
  bot.entity.position = { x: 11.5, y: 111, z: 5.5 };
  bot.emit('goal_reached');
  const res = await p;
  assert.equal(res.result, 'arrived');
  assert.ok(res.distance <= 1);
});

test('封闭终点：path_update noPath 立即收口为 no_path 且不再挖方块', async () => {
  const { session, bots } = makeSession();
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  bot.entity.position = { x: 10.0, y: 111, z: 5.5 };
  const p = session.move({ x: 20.5, y: 111, z: 5.5, range: 1, timeout_ms: 5000 });
  await new Promise((r) => setTimeout(r, 10));
  bot.emit('path_update', { status: 'noPath', path: [] });
  const res = await p;
  assert.equal(res.result, 'no_path');
  assert.ok(res.elapsed_ms < 1000);
  assert.equal(session.motion, null);
});

test('卡住检测：5 秒窗口无位移重设目标最多 2 次，仍不通返回 stuck 并停止', async () => {
  const session = createSession({
    createBot: () => fakeBotFactory(),
    autoReconnect: false,
    stuckCheckMs: 10,
    stuckWindowMs: 25,
    maxReplans: 2,
    refineStep: 0.5,
  });
  const bot = session.createBot();
  // 手动驱动同一个替身：替换 createBot 后再 start
  let started = null;
  session.createBot = () => { started = fakeBotFactory(); return started; };
  session.start();
  started.emit('spawn');
  const p = session.move({ x: 100, y: 64, z: 100, range: 1, timeout_ms: 5000 });
  const res = await p;
  assert.equal(res.result, 'stuck');
  assert.equal(res.replans, 2);
  const goalsSet = started.pathfinder.setGoalCalls.filter((g) => g !== null);
  assert.equal(goalsSet.length, 3);
  assert.equal(started.pathfinder.setGoalCalls.at(-1), null);
  assert.ok(res.elapsed_ms < 1000);
  assert.equal(started.pathfinder.stopCalls, 1);
});

test('死亡：进行中的移动以 died 收口，status 记录死亡；重生后记录位置并可再移动', async () => {
  const { session, bots } = makeSession();
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  const p = session.move({ x: 100, y: 64, z: 100, request_id: 'm-death' });
  await new Promise((r) => setTimeout(r, 10));
  bot.health = 0;
  bot.entity.position = { x: 3, y: 70, z: 4 };
  bot.emit('death');
  const res = await p;
  assert.equal(res.result, 'died');
  const st = session.status();
  assert.equal(st.dead, true);
  assert.equal(st.death_count, 1);
  assert.equal(st.last_death.x, 3);
  await assert.rejects(() => session.move({ x: 1, y: 64, z: 1 }), (err) => err.code === 'dead');
  bot.health = 20;
  bot.entity.position = { x: -48.5, y: 86, z: -8.5 };
  bot.emit('spawn');
  const after = session.status();
  assert.equal(after.dead, false);
  assert.equal(after.last_respawn.x, -48.5);
  const again = session.move({ x: 1, y: 64, z: 1, request_id: 'm2' });
  bot.emit('path_update', { status: 'noPath', path: [] });
  const res2 = await again;
  assert.equal(res2.result, 'no_path');
});

test('封闭终点只发 timeout(空路径)：重试 1 次后仍为空则 no_path，不等到超时', async () => {
  const { session, bots } = makeSession();
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  bot.entity.position = { x: 18.0, y: 111, z: 5.5 };
  const p = session.move({ x: 20.5, y: 111, z: 5.5, range: 1, timeout_ms: 8000 });
  await new Promise((r) => setTimeout(r, 10));
  bot.emit('path_update', { status: 'timeout', path: [] });
  await new Promise((r) => setTimeout(r, 20));
  const nonNullGoals = bot.pathfinder.setGoalCalls.filter((g) => g !== null);
  assert.equal(nonNullGoals.length, 2, '首次 timeout 应重试一次');
  bot.emit('path_update', { status: 'timeout', path: [] });
  const res = await p;
  assert.equal(res.result, 'no_path');
  assert.equal(res.reason, 'path_timeout');
  assert.ok(res.distance > 1);
  assert.ok(res.elapsed_ms < 1000);
});

test('主动退出记录最后退出时间与原因；login 重新上线且已在线时幂等', () => {
  const { session, bots } = makeSession();
  session.start();
  bots[0].emit('spawn');

  const quitRes = session.quit();
  assert.equal(quitRes.manual_exit, true);
  let status = session.status();
  assert.equal(status.state, 'quit');
  assert.equal(status.manual_exit, true);
  assert.equal(status.connected, false);
  assert.equal(typeof status.last_exit_at, 'number');
  assert.equal(status.last_exit_reason, 'manual_exit');
  assert.deepEqual(status.players, []);

  const loginRes = session.login();
  assert.equal(loginRes.login, true);
  assert.equal(loginRes.already_online, false);
  assert.equal(loginRes.state, 'connecting');
  assert.equal(bots.length, 2, 'login 应新建一个连接');
  status = session.status();
  assert.equal(status.state, 'connecting');
  assert.equal(status.manual_exit, false);
  assert.equal(status.last_exit_reason, 'manual_exit', '最后退出记录保留为历史');

  bots[1].emit('spawn');
  assert.equal(session.status().state, 'connected');
  const again = session.login();
  assert.equal(again.login, true);
  assert.equal(again.already_online, true);
  assert.equal(again.state, 'connected');
  assert.equal(bots.length, 2, '已在线时 login 不得重复建连');
});

test('退出后 login 新连接不受旧 socket 迟到事件影响', () => {
  const { session, bots } = makeSession();
  session.start();
  bots[0].emit('spawn');
  session.quit();
  session.login();
  bots[1].emit('spawn');

  // 旧 bot 迟到的 error/kicked/end/spawn 都不应污染新连接状态
  bots[0].emit('error', new Error('late'));
  bots[0].emit('kicked', 'late');
  bots[0].emit('end', 'late');
  bots[0].emit('spawn');
  const status = session.status();
  assert.equal(status.state, 'connected');
  assert.equal(status.connected, true);
  assert.equal(status.manual_exit, false);
  assert.equal(status.disconnect_reason, null);
  assert.equal(bots.length, 2);
});

test('意外断线不走 login（仍自动重连），login 抛 not_manual_exit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, bots } = makeReconnectSession();
  session.start();
  bots[0].emit('spawn');
  bots[0].emit('end', 'socketClosed');
  assert.equal(session.status().state, 'disconnected');
  assert.equal(typeof session.status().last_exit_at, 'number');
  assert.equal(session.status().last_exit_reason, 'end:socketClosed');

  assert.throws(() => session.login(), (err) => err.code === 'not_manual_exit');
  assert.equal(bots.length, 1, '意外断线时 login 不得额外新建连接');
  t.mock.timers.tick(1000);
  assert.equal(bots.length, 2, '原自动重连计划不受影响');
  t.mock.timers.reset();
});

test('退出后 login 清零重连计数并立即可用，不等旧退避定时器也不重复建连', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, bots } = makeReconnectSession();
  session.start();
  bots[0].emit('spawn');
  bots[0].emit('end', 'down');
  assert.equal(session.status().reconnect_attempt, 1);

  session.quit();
  const res = session.login();
  assert.equal(res.already_online, false);
  assert.equal(bots.length, 2, 'login 立即新建连接，不等退避');
  assert.equal(session.status().reconnect_attempt, 0);
  bots[1].emit('spawn');
  assert.equal(session.status().state, 'connected');
  t.mock.timers.tick(60 * 1000);
  assert.equal(bots.length, 2, '旧退避定时器不得再次建连');
  t.mock.timers.reset();
});

test('move avoid_water 临时提高液体代价并在收口后恢复；status 暴露氧气值', async () => {
  const { session, bots } = makeSession({ oxygenLevel: 120 });
  session.start();
  bots[0].emit('spawn');
  session.movements = { liquidCost: 1, blocksToAvoid: new Set() };
  bots[0].registry = { blocksByName: { water: { id: 9 }, flowing_water: { id: 10 }, bubble_column: { id: 11 } } };
  assert.equal(session.status().self.oxygen, 120);

  const p = session.move({ x: 100, y: 64, z: 100, avoid_water: true, request_id: 'aw' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(session.movements.liquidCost, 200);
  // 只抬高液体代价、不把水加进 blocksToAvoid：否则站在水里/沼泽涉水时寻路起点被当成禁区直接 no_path。
  assert.equal(session.movements.blocksToAvoid.size, 0);
  session.stop();
  const res = await p;
  assert.equal(res.result, 'stopped');
  assert.equal(session.movements.liquidCost, 1);
  assert.equal(session.movements.blocksToAvoid.size, 0);

  await assert.rejects(
    () => session.move({ x: 1, y: 64, z: 1, avoid_water: 'yes' }),
    (err) => err.code === 'invalid_option',
  );
});

test('寻路配置：主寻路与采集寻路避让四类方块、抬高水代价并保持安全收紧', () => {
  const { Movements } = require('mineflayer-pathfinder');
  const registry = require('prismarine-registry')('26.3');
  const { session } = makeSession();
  const setMovementsCalls = [];
  const bot = {
    registry,
    pathfinder: {
      movements: null,
      setMovements(mv) {
        this.movements = mv;
        setMovementsCalls.push(mv);
      },
    },
    collectBlock: {},
  };
  bot.collectBlock.movements = new Movements(bot);

  session._applyMovements(bot);

  const ids = ['sweet_berry_bush', 'powder_snow', 'cactus', 'magma_block']
    .map((name) => registry.blocksByName[name].id);
  for (const mv of [session.movements, bot.collectBlock.movements]) {
    for (const id of ids) {
      assert.equal(mv.blocksToAvoid.has(id), true, `应避让方块 id=${id}`);
    }
    assert.equal(mv.blocksToAvoid.has(registry.blocksByName.water.id), false, '水不进 blocksToAvoid');
    assert.equal(mv.liquidCost, 200, '水代价统一抬高');
    assert.equal(mv.canDig, false);
    assert.equal(mv.allow1by1towers, false);
    assert.deepEqual(mv.scafoldingBlocks, []);
    assert.deepEqual(mv.scaffoldingBlocks, []);
    assert.equal(mv.allowFreeMotion, false);
  }
  assert.equal(setMovementsCalls.length, 1);
  assert.equal(setMovementsCalls[0], session.movements);
});

test('服务端拉回快速失败：窗口内 3 次回退即返回 stuck/server_pullback 并停止寻路', async () => {
  const { session, bots } = makeSession({}, {
    pullbackWindowMs: 2500,
    pullbackThreshold: 3,
    pullbackMinDistance: 1,
  });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  bot.entity.position = { x: 0, y: 64, z: 0 };
  const p = session.move({ x: 100, y: 64, z: 0, range: 1, timeout_ms: 5000, request_id: 'pb' });
  const tick = (x) => {
    bot.entity.position = { x, y: 64, z: 0 };
    bot.emit('physicsTick');
  };
  tick(0.5); // 建立前进方向 +x
  tick(-0.8); // 回退 1.3 格 → 第 1 次
  tick(-0.3);
  tick(-1.8); // 回退 1.5 格 → 第 2 次
  tick(-1.3);
  tick(-2.8); // 回退 1.5 格 → 第 3 次，触发快速失败
  const res = await p;
  assert.equal(res.result, 'stuck');
  assert.equal(res.reason, 'server_pullback');
  assert.equal(res.pullbacks, 3);
  assert.ok(res.elapsed_ms < 1000, `应快速失败，实际 ${res.elapsed_ms}ms`);
  assert.equal(session.motion, null);
  assert.equal(bot.pathfinder.stopCalls, 1);
  assert.equal(bot.pathfinder.setGoalCalls.at(-1), null);
  assert.equal(bot.listenerCount('physicsTick'), 1, '拉回监听已摘除，仅剩位置守护');
  assert.equal(bot.listenerCount('goal_reached'), 0);
  assert.equal(bot.listenerCount('path_update'), 0);
});

test('拉回监测不误判正常移动：前进、转向、下落不触发失败', async () => {
  const { session, bots } = makeSession({}, {
    pullbackWindowMs: 2500,
    pullbackThreshold: 3,
  });
  session.start();
  const bot = bots[0];
  bot.emit('spawn');
  let settled = null;
  const p = session.move({ x: 100, y: 64, z: 0, range: 1, timeout_ms: 5000, request_id: 'ok' });
  p.then((r) => { settled = r; });
  let x = 0;
  let y = 64;
  for (let i = 0; i < 10; i += 1) {
    x += 0.25;
    bot.entity.position = { x, y, z: 0 };
    bot.emit('physicsTick');
  }
  y -= 2; // 自由落体一帧，不算拉回
  bot.entity.position = { x, y, z: 0 };
  bot.emit('physicsTick');
  for (let i = 0; i < 10; i += 1) {
    x += 0.25;
    bot.entity.position = { x, y, z: 0 };
    bot.emit('physicsTick');
  }
  x -= 0.3; // 正常小幅折返
  bot.entity.position = { x, y, z: 0 };
  bot.emit('physicsTick');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(settled, null, '正常移动不得被判拉回失败');
  session.stop();
  const res = await p;
  assert.equal(res.result, 'stopped');
  assert.equal(bot.listenerCount('physicsTick'), 1, '拉回监听已摘除，仅剩位置守护');
});
