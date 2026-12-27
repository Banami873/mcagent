'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createSupervisor, parseDelaysEnv, classifyExit, BASE_BACKOFF_MS } = require('../src/supervisor');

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
    readExitReason: () => null,
    stableMs: 10000,
    ...options,
  });
  return { supervisor, clock, procs, logs, exitCalls, spawnCalls };
}

test('classifyExit 按退出原因文件、信号与退出码分类', () => {
  assert.equal(classifyExit({ reason: 'entity_desync' }, 0, null, 1000), 'entity_desync');
  assert.equal(classifyExit({ reason: 'kicked' }, 1, null, 1000), 'kicked');
  assert.equal(classifyExit({ reason: 'weird' }, 1, null, 1000), 'unknown_dirty');
  assert.equal(classifyExit(null, null, 'SIGKILL', 1000), 'crash');
  assert.equal(classifyExit(null, 0, null, 1000), 'unknown_clean');
  assert.equal(classifyExit(null, 2, null, 1000), 'unknown_dirty');
  assert.equal(BASE_BACKOFF_MS.entity_desync, 3000);
  assert.equal(BASE_BACKOFF_MS.kicked, 20000);
  assert.equal(BASE_BACKOFF_MS.crash, 30000);
  assert.equal(BASE_BACKOFF_MS.server_disconnect, 45000);
});

test('监督进程：默认按异常退出类 30/60 秒指数退避，稳定运行后重置', () => {
  const { supervisor, clock, procs, logs } = makeHarness();
  supervisor.start();
  assert.equal(procs.length, 1);
  assert.equal(supervisor.status().running, true);

  procs[0].emit('exit', 1, null);
  let st = supervisor.status();
  assert.equal(st.running, false);
  assert.equal(st.restarts, 1);
  assert.equal(st.reason_class, 'unknown_dirty');
  assert.equal(st.last_delay_ms, 30000);
  assert.equal(st.last_exit.code, 1);
  assert.equal(st.last_exit.reason_class, 'unknown_dirty');
  clock.tick(29999);
  assert.equal(procs.length, 1, '未到退避时间不得重启');
  clock.tick(1);
  assert.equal(procs.length, 2, '30 秒后应重启');

  procs[1].emit('exit', 1, null);
  assert.equal(supervisor.status().last_delay_ms, 60000);
  clock.tick(60000);
  assert.equal(procs.length, 3);

  // 稳定运行超过 stableMs 后再崩溃：同类退避从基础值重新开始
  clock.tick(10000);
  procs[2].emit('exit', 1, null);
  assert.equal(supervisor.status().last_delay_ms, 30000);
  assert.ok(logs.some((line) => line.includes('restart #1 in 30000ms')));
});

test('监督进程：读取退出原因文件按类独立退避（entity_desync 3/6 秒，kicked 20 秒）', () => {
  let reason = { reason: 'entity_desync' };
  const { supervisor, clock, procs, logs } = makeHarness({ readExitReason: () => reason });
  supervisor.start();

  procs[0].emit('exit', 1, null);
  let st = supervisor.status();
  assert.equal(st.reason_class, 'entity_desync');
  assert.equal(st.last_exit.reason_detail.reason, 'entity_desync');
  assert.equal(st.last_delay_ms, 3000);
  clock.tick(3000);
  assert.equal(procs.length, 2);

  procs[1].emit('exit', 1, null);
  assert.equal(supervisor.status().last_delay_ms, 6000);
  clock.tick(6000);
  assert.equal(procs.length, 3);

  // 换一类退出原因：计数互不影响，按该类基础值退避
  reason = { reason: 'kicked' };
  procs[2].emit('exit', 0, null);
  assert.equal(supervisor.status().reason_class, 'kicked');
  assert.equal(supervisor.status().last_delay_ms, 20000);
  assert.ok(logs.some((line) => line.includes('child exited reason=entity_desync')));
  assert.ok(logs.some((line) => line.includes('child exited reason=kicked')));
});

test('监督进程：退避有上限，且子进程环境注入退出原因文件与恢复链 ID', () => {
  const { supervisor, clock, procs, spawnCalls } = makeHarness({
    baseBackoffMs: { unknown_dirty: 1000 },
    backoffCapMs: 3000,
    stormMax: 100,
    exitReasonFile: 'E:/tmp/test-exit-reason.json',
  });
  supervisor.start();
  const env = spawnCalls[0].opts.env;
  assert.equal(env.MCAGENT_EXIT_REASON_FILE, 'E:/tmp/test-exit-reason.json');
  assert.ok(env.MCAGENT_RECOVERY_CHAIN_ID);
  assert.equal(env.MCAGENT_RECOVERY_CHAIN_ID, supervisor.status().chain_id);

  const delays = [];
  for (let i = 0; i < 4; i += 1) {
    procs[i].emit('exit', 1, null);
    const d = supervisor.status().last_delay_ms;
    delays.push(d);
    clock.tick(d);
  }
  assert.deepEqual(delays, [1000, 2000, 3000, 3000]);
  assert.equal(procs.length, 5);
});

test('监督进程：短时间重启风暴熔断并退出 1', () => {
  const { supervisor, clock, procs, logs, exitCalls } = makeHarness({
    baseBackoffMs: { unknown_dirty: 1000 },
    stormWindowMs: 10000,
    stormMax: 3,
  });
  supervisor.start();
  procs[0].emit('exit', 1, null);
  clock.tick(1000);
  procs[1].emit('exit', 1, null);
  clock.tick(2000);
  assert.equal(supervisor.status().restarts_in_window, 2);
  procs[2].emit('exit', 1, null);
  const st = supervisor.status();
  assert.equal(st.storm_tripped, true);
  assert.equal(st.running, false);
  assert.deepEqual(exitCalls, [1]);
  assert.ok(logs.some((line) => line.includes('restart storm detected')));
  clock.tick(60000);
  assert.equal(procs.length, 3, '熔断后不再重启');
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
  const { supervisor, clock, procs, exitCalls, logs } = makeHarness({
    baseBackoffMs: { unknown_dirty: 1000 },
    maxRestarts: 2,
  });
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
  assert.ok(logs.some((line) => line.includes('giving up after 2 restarts')));
});

test('监督进程：子进程启动错误按异常退出处理并进入退避', () => {
  const { supervisor, clock, procs, logs } = makeHarness({
    baseBackoffMs: { unknown_dirty: 1000 },
  });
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
