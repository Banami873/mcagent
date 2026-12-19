'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createSession } = require('../src/session');

function fakeBotFactory(options = {}) {
  const listeners = new Map();
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 }, onGround: true },
    health: 20,
    food: 20,
    game: { gameMode: 'survival' },
    players: { Mono_official: {} },
    pathfinder: {
      goal: null,
      stopCalls: 0,
      setGoal(goal) {
        this.goal = goal;
      },
      stop() {
        this.stopCalls += 1;
        this.goal = null;
      },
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
      listeners.set(event, [...(listeners.get(event) || []), fn]);
    },
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) || []), fn]);
    },
    emit(event, arg) {
      for (const fn of listeners.get(event) || []) fn(arg);
    },
    ...options,
  };
  return bot;
}

function makeSession(botOptions) {
  const bots = [];
  const session = createSession({
    createBot: () => {
      const bot = fakeBotFactory(botOptions);
      bots.push(bot);
      return bot;
    },
    autoReconnect: false,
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

test('到达范围内返回 arrived', async () => {
  const { session, bots } = makeSession();
  session.start();
  bots[0].emit('spawn');
  const p = session.move({ x: 0.4, y: 64, z: 0.4, range: 1, request_id: 'near' });
  const result = await p;
  assert.equal(result.result, 'arrived');
  assert.ok(result.distance <= 1);
});

test('未连接时 chat/move 返回 not_connected', async () => {
  const { session } = makeSession();
  session.start();
  assert.throws(() => session.chat('hi'), /not_connected/);
  await assert.rejects(() => session.move({ x: 1, y: 64, z: 1 }), /not_connected/);
});

test('手动退出后不重连', () => {
  const { session } = makeSession();
  session.start();
  session.quit();
  const status = session.status();
  assert.equal(status.manual_exit, true);
  assert.equal(status.connected, false);
  assert.equal(status.state, 'quit');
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
