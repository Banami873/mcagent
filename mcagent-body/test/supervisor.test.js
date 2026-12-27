'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createSupervisor, parseDelaysEnv } = require('../src/supervisor');

function fakeClock() {
  let now = 0;
  const timers = [];
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const timer = { fn, at: now + ms, cancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cancelled = true;
    },
    tick(ms) {
      now += ms;
      for (const timer of [...timers]) {
        if (!timer.cancelled && timer.at <= now) {
          timer.cancelled = true;
          timer.fn();
        }
      }
    },
  };
}

function fakeProcess() {
  const proc = new EventEmitter();
  proc.killCalls = [];
  proc.kill = (signal) => {
    proc.killCalls.push(signal);
    proc.emit('exit', null, signal);
  };
  return proc;
}

function makeHarness(options = {}) {
  const clock = fakeClock();
  const procs = [];
  const logs = [];
  const exitCalls = [];
  const spawnCalls = [];
  const supervisor = createSupervisor({
    spawn: (command, args, opts) => {
      spawnCalls.push({ command, args, opts });
      const proc = fakeProcess();
      procs.push(proc);
      return proc;
    },
    log: (msg) => logs.push(msg),
    exit: (code) => exitCalls.push(code),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    delaysMs: [1000, 2000, 4000],
    stableMs: 10000,
    ...options,
  });
  return { supervisor, clock, procs, logs, exitCalls, spawnCalls };
}

test('监督进程：子进程异常退出按 1/2/4 秒退避重启，稳定运行后重置退避', () => {
  const { supervisor, clock, procs, logs } = makeHarness();
  supervisor.start();
  assert.equal(procs.length, 1);
  assert.equal(supervisor.status().running, true);

  procs[0].emit('exit', 1, null);
  assert.equal(supervisor.status().running, false);
  assert.equal(supervisor.status().restarts, 1);
  assert.equal(supervisor.status().last_delay_ms, 1000);
  assert.equal(supervisor.status().last_exit.code, 1);
  clock.tick(999);
  assert.equal(procs.length, 1, '未到退避时间不得重启');
  clock.tick(1);
  assert.equal(procs.length, 2, '1 秒后应重启');

  procs[1].emit('exit', 1, null);
  assert.equal(supervisor.status().last_delay_ms, 2000);
  clock.tick(2000);
  assert.equal(procs.length, 3);

  procs[2].emit('exit', 1, null);
  assert.equal(supervisor.status().last_delay_ms, 4000);
  clock.tick(4000);
  assert.equal(procs.length, 4);

  // 稳定运行超过 stableMs 后再崩溃：退避从 1 秒重新开始，而不是继续 4 秒
  clock.tick(10000);
  procs[3].emit('exit', 1, null);
  assert.equal(supervisor.status().last_delay_ms, 1000);
  assert.equal(supervisor.status().consecutive_failures, 1);
  assert.ok(logs.some((line) => line.includes('restart #1 in 1000ms')));
});

test('监督进程：收到退出信号转发给子进程并退出 0，不再重启', () => {
  const { supervisor, clock, procs, exitCalls } = makeHarness();
  supervisor.start();
  supervisor.stop('SIGINT');
  assert.deepEqual(procs[0].killCalls, ['SIGINT']);
  assert.deepEqual(exitCalls, [0]);
  assert.equal(supervisor.status().stopping, true);
  clock.tick(60000);
  assert.equal(procs.length, 1, '主动停止后不得重启');
});

test('监督进程：退避等待期间停止会取消重启并退出 0', () => {
  const { supervisor, clock, procs, exitCalls } = makeHarness();
  supervisor.start();
  procs[0].emit('exit', 1, null);
  supervisor.stop('SIGTERM');
  clock.tick(60000);
  assert.equal(procs.length, 1);
  assert.deepEqual(exitCalls, [0]);
});

test('监督进程：达到最大重启次数后放弃并退出 1', () => {
  const { supervisor, clock, procs, exitCalls } = makeHarness({ maxRestarts: 2 });
  supervisor.start();
  procs[0].emit('exit', 1, null);
  clock.tick(1000);
  assert.equal(procs.length, 2);
  procs[1].emit('exit', 1, null);
  clock.tick(2000);
  assert.equal(procs.length, 3);
  procs[2].emit('exit', 1, null);
  clock.tick(60000);
  assert.equal(procs.length, 3, '超过上限不再重启');
  assert.deepEqual(exitCalls, [1]);
});

test('监督进程：子进程启动错误按异常退出处理并进入退避', () => {
  const { supervisor, clock, procs, logs } = makeHarness();
  supervisor.start();
  procs[0].emit('error', new Error('spawn ENOENT'));
  assert.equal(supervisor.status().running, false);
  assert.equal(supervisor.status().restarts, 1);
  assert.ok(logs.some((line) => line.includes('child error: spawn ENOENT')));
  clock.tick(1000);
  assert.equal(procs.length, 2);
});

test('parseDelaysEnv 解析逗号分隔毫秒并过滤非法值', () => {
  assert.equal(parseDelaysEnv(''), null);
  assert.deepEqual(parseDelaysEnv('500, 1500,3000'), [500, 1500, 3000]);
  assert.deepEqual(parseDelaysEnv('abc,-1,0'), [0]);
});
