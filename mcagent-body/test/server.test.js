'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../src/server');
const { createFileLogger } = require('../src/log');
const { createSession } = require('../src/session');
const { createRegistry, createKernel, PRIORITY_BANDS } = require('../src/tasks');

function fakeSession(overrides = {}) {
  const calls = [];
  const session = {
    state: 'connected',
    calls,
    status() {
      return { state: this.state, connected: this.state === 'connected', self: { x: 0, y: 64, z: 0 } };
    },
    chat(text, requestId) {
      calls.push(['chat', text, requestId]);
      if (!String(text || '').trim()) {
        const err = new Error('empty_text');
        err.code = 'empty_text';
        throw err;
      }
      return { accepted: true, request_id: requestId || null };
    },
    async move(body) {
      calls.push(['move', body]);
      if (typeof body.x !== 'number') {
        const err = new Error('invalid_target');
        err.code = 'invalid_target';
        throw err;
      }
      if (this.busy) {
        const err = new Error('busy');
        err.code = 'busy';
        throw err;
      }
      return { request_id: body.request_id || null, result: 'arrived', elapsed_ms: 5 };
    },
    stop() {
      calls.push(['stop']);
      return { stopped: true, had_motion: true };
    },
    quit() {
      calls.push(['quit']);
      this.state = 'quit';
      return { quit: true, manual_exit: true };
    },
    login() {
      calls.push(['login']);
      if (this.loginError) throw this.loginError;
      const result = { login: true, already_online: this.state !== 'quit', state: this.state === 'quit' ? 'connecting' : this.state };
      if (this.state === 'quit') this.state = 'connecting';
      return result;
    },
    ...overrides,
  };
  return session;
}

async function withServer(session, fn) {
  const server = createServer(session);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /health 返回版本与状态', async () => {
  await withServer(fakeSession(), async (base) => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.state, 'connected');
    assert.ok(body.version);
  });
});

test('GET /status 透传会话状态', async () => {
  await withServer(fakeSession(), async (base) => {
    const res = await fetch(`${base}/status`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.connected, true);
  });
});

test('未知路径一律 404，不开放 command/host', async () => {
  await withServer(fakeSession(), async (base) => {
    for (const path of ['/command', '/host', '/exec', '/', '/status/../host']) {
      const res = await fetch(`${base}${path}`, { method: path === '/' ? 'GET' : 'POST' });
      assert.equal(res.status, 404, `${path} 应为 404`);
      const body = await res.json();
      assert.equal(body.error, 'unknown_path');
    }
  });
});

test('方法不匹配返回 405 并列出允许方法', async () => {
  await withServer(fakeSession(), async (base) => {
    const res = await fetch(`${base}/health`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 405);
    const body = await res.json();
    assert.deepEqual(body.allowed, ['GET']);
  });
});

test('POST /chat 空文本拒绝，正常文本带请求号透传', async () => {
  const session = fakeSession();
  await withServer(session, async (base) => {
    const bad = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '   ' }),
    });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'empty_text');

    const ok = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello', request_id: 'r1' }),
    });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).accepted, true);
    assert.deepEqual(session.calls.at(-1), ['chat', 'hello', 'r1']);
  });
});

test('POST /move 缺坐标返回 400，忙时返回 409', async () => {
  const session = fakeSession();
  await withServer(session, async (base) => {
    const bad = await fetch(`${base}/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ y: 64, z: 0 }),
    });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'invalid_target');

    session.busy = true;
    const busy = await fetch(`${base}/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 1, y: 64, z: 1 }),
    });
    assert.equal(busy.status, 409);
    assert.equal((await busy.json()).error, 'busy');
  });
});

test('POST /stop 幂等，可重复调用', async () => {
  const session = fakeSession();
  await withServer(session, async (base) => {
    for (const requestId of ['s1', 's1', 's2']) {
      const res = await fetch(`${base}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ request_id: requestId }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.stopped, true);
      assert.equal(body.request_id, requestId);
    }
    assert.equal(session.calls.filter((c) => c[0] === 'stop').length, 3);
  });
});

test('POST /quit 标记手动退出', async () => {
  const session = fakeSession();
  await withServer(session, async (base) => {
    const res = await fetch(`${base}/quit`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.manual_exit, true);
    assert.equal(session.state, 'quit');
  });
});

test('POST /login 把手动退出的会话重新上线，已在线时幂等', async () => {
  const session = fakeSession();
  await withServer(session, async (base) => {
    const outside = await fetch(`${base}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(outside.status, 200);
    const outsideBody = await outside.json();
    assert.equal(outsideBody.already_online, true);
    assert.equal(session.calls.filter((c) => c[0] === 'login').length, 1);

    session.state = 'quit';
    const res = await fetch(`${base}/login`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.login, true);
    assert.equal(body.already_online, false);
    assert.equal(body.state, 'connecting');
    assert.equal(session.calls.at(-1)[0], 'login');
  });
});

test('POST /login 意外断线返回 409 not_manual_exit，非法 JSON 返回 400', async () => {
  const conflict = Object.assign(new Error('not_manual_exit'), { code: 'not_manual_exit' });
  const session = fakeSession({ state: 'disconnected', loginError: conflict });
  await withServer(session, async (base) => {
    const res = await fetch(`${base}/login`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, 'not_manual_exit');

    const bad = await fetch(`${base}/login`, { method: 'POST', body: '{oops' });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'invalid_json');
  });
});

test('非法 JSON 与超大请求体被拒', async () => {
  await withServer(fakeSession(), async (base) => {
    const bad = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{oops',
    });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'invalid_json');

    const huge = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(9000) }),
    }).catch(() => null);
    if (huge) {
      assert.ok([413, 400].includes(huge.status), `期望 413/400，实际 ${huge.status}`);
    }
  });
});

test('未连接时返回 409 而不是 500', async () => {
  const session = fakeSession({
    async move() {
      const err = new Error('not_connected');
      err.code = 'not_connected';
      throw err;
    },
  });
  await withServer(session, async (base) => {
    const res = await fetch(`${base}/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 1, y: 64, z: 1 }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, 'not_connected');
  });
});

test('未连接时 POST /stop 用真实 Session 也返回 200 且幂等', async () => {
  const session = createSession({
    createBot: () => ({
      loadPlugin() {},
      on() {},
      once() {},
      quit() {},
    }),
    autoReconnect: false,
  });
  session.start();
  assert.equal(session.status().state, 'connecting');
  assert.equal(session.status().connected, false);

  await withServer(session, async (base) => {
    for (const requestId of ['s1', 's1', undefined]) {
      const res = await fetch(`${base}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(requestId === undefined ? {} : { request_id: requestId }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.stopped, true);
      assert.equal(body.had_motion, false);
      assert.equal(body.request_id, requestId ?? null);
      assert.equal(session.status().state, 'connecting', '/stop 不得改变未连接状态');
    }

    // 手动退出（quit）后仍未连接，重复 /stop 依然 200 且幂等
    session.quit();
    assert.equal(session.status().state, 'quit');
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(`${base}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ request_id: 'after-quit' }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.stopped, true);
      assert.equal(body.had_motion, false);
      assert.equal(body.request_id, 'after-quit');
      assert.equal(session.status().state, 'quit');
      assert.equal(session.status().manual_exit, true);
    }
  });
});

const L1_WRITES = [
  ['/turn', { yaw: 0, pitch: 0 }, 'turn'],
  ['/move', { x: 1, y: 64, z: 1 }, 'move'],
  ['/swim', { to_y: 60 }, 'swim'],
  ['/shield', { hold_ms: 100 }, 'shield'],
  ['/walk_through_door', { x: 1, y: 64, z: 1 }, 'walkThroughDoor'],
  ['/sort', {}, 'sortInventory'],
  ['/equip', { item: 'stone', destination: 'hand' }, 'equip'],
  ['/toss', { item: 'dirt', count: 1 }, 'toss'],
  ['/eat', { item: 'bread' }, 'eat'],
  ['/interact', { x: 1, y: 64, z: 1 }, 'interact'],
  ['/follow', { player: 'Alex' }, 'follow'],
  ['/flee', {}, 'flee'],
];

function writeSession(overrides = {}) {
  const calls = [];
  const record = (name, result) => (...args) => {
    calls.push([name, ...args]);
    return result;
  };
  return {
    state: 'connected',
    calls,
    status() {
      return { state: this.state, connected: this.state === 'connected', self: { x: 0, y: 64, z: 0 } };
    },
    inventory() {
      return { items: [], total_count: 0 };
    },
    turn: record('turn', { turned: true }),
    move: record('move', { result: 'arrived' }),
    swim: record('swim', { swim: true }),
    shield: record('shield', { shield: 'shield' }),
    walkThroughDoor: record('walkThroughDoor', { passed: true }),
    sortInventory: record('sortInventory', { sorted: { merges: 0 } }),
    equip: record('equip', { equipped: { name: 'stone', destination: 'hand' } }),
    toss: record('toss', { tossed: { name: 'dirt', count: 1 } }),
    eat: record('eat', { ate: { name: 'bread' } }),
    interact: record('interact', { interacted: true }),
    follow: record('follow', { following: true }),
    flee: record('flee', { fled: true }),
    chat: record('chat', { accepted: true }),
    stop: record('stop', { stopped: true }),
    quit: record('quit', { quit: true, manual_exit: true }),
    login: record('login', { login: true, already_online: true }),
    ...overrides,
  };
}

function blockingKernel() {
  const registry = createRegistry();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  registry.define({
    name: 'demo.block',
    version: 1,
    title: '阻塞任务',
    params: {},
    priority: PRIORITY_BANDS.user,
    requires: ['move'],
    async run(ctx) {
      markStarted();
      await new Promise((resolve) => {
        gate.then(resolve);
        if (ctx.signal.aborted) resolve();
        else ctx.signal.addEventListener('abort', resolve, { once: true });
      });
      if (ctx.signal.aborted) return { status: 'cancelled' };
      return { status: 'succeeded' };
    },
  });
  const kernel = createKernel({
    registry,
    capabilities: new Set(['move']),
    act: async () => ({}),
    observe: async () => ({}),
    settleMs: 5,
  });
  return { kernel, release, started };
}

async function postJson(base, path, body = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function withKernelServer(session, options, fn) {
  const server = createServer(session, options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('写入口准入：有活动任务时 12 个 L1 写路由返回 409 且不调用 session', async () => {
  const session = writeSession();
  const { kernel, release, started } = blockingKernel();
  const running = kernel.submit({ run_id: 'run-1', task: 'demo.block', params: {} });
  await started;
  try {
    await withKernelServer(session, { kernel }, async (base) => {
      for (const [path, body] of L1_WRITES) {
        const res = await postJson(base, path, body);
        assert.equal(res.status, 409, `${path} 应返回 409`);
        assert.equal(res.body.error, 'busy');
        assert.equal(res.body.reason, 'busy');
        assert.deepEqual(res.body.active, {
          run_id: 'run-1',
          task: 'demo.block',
          priority: PRIORITY_BANDS.user,
        });
      }
      assert.equal(session.calls.length, 0, '被拒时不应调用 session');

      // 控制路由与只读路由不受写入口准入影响
      assert.equal((await postJson(base, '/chat', { text: 'hi' })).status, 200);
      assert.equal((await postJson(base, '/stop', {})).status, 200);
      assert.equal((await postJson(base, '/quit', {})).status, 200);
      assert.equal((await postJson(base, '/login', {})).status, 200);
      assert.equal((await postJson(base, '/tasks/cancel', { run_id: 'missing' })).status, 404);
      assert.equal((await postJson(base, '/tasks/run', { run_id: 'u1', task: 'no.such' })).status, 400);
      assert.equal((await fetch(`${base}/health`)).status, 200);
      assert.equal((await fetch(`${base}/status`)).status, 200);
      assert.equal((await fetch(`${base}/inventory`)).status, 200);
      assert.equal((await fetch(`${base}/tasks/status`)).status, 200);
    });
  } finally {
    release();
    await running;
  }
});

test('写入口准入：内核空闲时 12 个 L1 写路由正常执行', async () => {
  const session = writeSession();
  const { kernel } = blockingKernel();
  await withKernelServer(session, { kernel }, async (base) => {
    for (const [path, body, method] of L1_WRITES) {
      const res = await postJson(base, path, body);
      assert.equal(res.status, 200, `${path} 应放行`);
      assert.ok(session.calls.some((call) => call[0] === method), `${path} 应调用 session.${method}`);
    }
  });
});

test('写入口准入：自保暂停时写路由返回 409 self_defense_paused 并带被暂停任务', async () => {
  const session = writeSession();
  const { kernel, started } = blockingKernel();
  const running = kernel.submit({ run_id: 'run-1', task: 'demo.block', params: {} });
  await started;
  await kernel.pause('self_defense');
  try {
    await withKernelServer(session, { kernel }, async (base) => {
      for (const [path, body] of L1_WRITES) {
        const res = await postJson(base, path, body);
        assert.equal(res.status, 409, `${path} 应返回 409`);
        assert.equal(res.body.error, 'busy');
        assert.equal(res.body.reason, 'self_defense_paused');
        assert.deepEqual(res.body.active, {
          run_id: 'run-1',
          task: 'demo.block',
          priority: PRIORITY_BANDS.user,
        });
      }
      assert.equal(session.calls.length, 0);
    });
  } finally {
    await kernel.stopAll('test');
    await running;
  }
});

test('/l2/run 准入：写动作被拒返回 409，observe 放行', async () => {
  const session = writeSession();
  const { kernel, release, started } = blockingKernel();
  const l2Calls = [];
  const actions = ['go_to', 'dig_block', 'place_block', 'open', 'take', 'put', 'craft', 'equip', 'eat', 'close', 'observe'];
  const l2 = {
    actions,
    catalog: () => actions.map((name) => ({ name })),
    run: async (action, params) => {
      l2Calls.push([action, params]);
      return { ok: true, action, status: 'succeeded', summary: action, reason: null, at: Date.now(), data: {} };
    },
  };
  const running = kernel.submit({ run_id: 'run-1', task: 'demo.block', params: {} });
  await started;
  try {
    await withKernelServer(session, { kernel, l2 }, async (base) => {
      for (const action of actions.filter((name) => name !== 'observe')) {
        const res = await postJson(base, '/l2/run', { action, params: {} });
        assert.equal(res.status, 409, `${action} 应返回 409`);
        assert.equal(res.body.error, 'busy');
        assert.equal(res.body.reason, 'busy');
        assert.deepEqual(res.body.active, {
          run_id: 'run-1',
          task: 'demo.block',
          priority: PRIORITY_BANDS.user,
        });
      }
      assert.deepEqual(l2Calls, [], '写动作被拒时不应调用 l2.run');

      const observed = await postJson(base, '/l2/run', { action: 'observe', params: {} });
      assert.equal(observed.status, 200);
      assert.deepEqual(l2Calls.map((call) => call[0]), ['observe']);
    });
  } finally {
    release();
    await running;
  }
});

test('日志文件：带 ISO 时间戳追加写入，超过上限轮转到 .1，默认路径与 env 覆盖', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcagent-log-'));
  const file = path.join(dir, 'nested', 'body.log');
  const printed = [];
  const logger = createFileLogger({
    filePath: file,
    maxBytes: 200,
    console: { log: (m) => printed.push(m) },
  });
  logger.log('first line');
  logger.log('second line');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] first line$/);
  assert.ok(printed.includes('[body] first line'), '仍保留终端输出');

  logger.log('x'.repeat(150));
  logger.log('after rotation');
  const current = fs.readFileSync(file, 'utf8');
  assert.ok(fs.existsSync(`${file}.1`), '超过上限应轮转到 .1');
  assert.ok(current.includes('after rotation'));
  assert.ok(!current.includes('first line'), '轮转后新文件不含旧内容');
  const backup = fs.readFileSync(`${file}.1`, 'utf8');
  assert.ok(backup.includes('x'.repeat(150)));

  // 默认路径：启动目录下 logs/body.log；env 可覆盖
  const defaultLogger = createFileLogger({ env: {}, cwd: dir, console: { log() {} } });
  assert.equal(defaultLogger.filePath, path.join(dir, 'logs', 'body.log'));
  const envPath = path.join(dir, 'custom.log');
  const envLogger = createFileLogger({
    env: { MCAGENT_LOG_FILE: envPath },
    cwd: dir,
    console: { log() {} },
  });
  assert.equal(envLogger.filePath, envPath);
  envLogger.log('env line');
  assert.ok(fs.readFileSync(envPath, 'utf8').includes('env line'));

  // 文件不可写时不影响调用方
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'not a dir');
  const badLogger = createFileLogger({
    filePath: path.join(blocker, 'body.log'),
    console: { log() {} },
  });
  assert.doesNotThrow(() => badLogger.log('unwritable'));
});

test('HTTP 失败响应与 tasks/run、tasks/cancel 记入日志，不记录 token 或请求体', async () => {
  const logs = [];
  const { kernel, release } = blockingKernel();
  const session = writeSession();
  await withKernelServer(session, { kernel, log: (m) => logs.push(m) }, async (base) => {
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    const rejected = await postJson(base, '/tasks/run', {
      run_id: 'bad1', task: 'no.such', token: 'secret-token', params: { secret: 'body-secret' },
    });
    assert.equal(rejected.status, 400);
    assert.equal((await postJson(base, '/tasks/cancel', { run_id: 'missing' })).status, 404);
    const accepted = await postJson(base, '/tasks/run', { run_id: 'log-1', task: 'demo.block', params: {} });
    assert.equal(accepted.status, 200);
    const cancelled = await postJson(base, '/tasks/cancel', { run_id: 'log-1', reason: '测试' });
    assert.equal(cancelled.status, 200);
  });
  release();

  const joined = logs.join('\n');
  assert.ok(logs.includes('GET /nope 404 unknown_path'));
  assert.ok(logs.includes('POST /tasks/run 400 unknown_task'));
  assert.ok(logs.includes('POST /tasks/cancel 404 not_found'));
  assert.ok(logs.some((l) => l.includes('POST /tasks/run rejected task=no.such run_id=bad1')));
  assert.ok(logs.some((l) => l.includes('POST /tasks/run accepted task=demo.block run_id=log-1')));
  assert.ok(logs.some((l) => l.includes('POST /tasks/cancel run_id=log-1 cancelled=true')));
  assert.ok(!joined.includes('secret-token'), '日志不得记录 token');
  assert.ok(!joined.includes('body-secret'), '日志不得记录请求体');
});

test('写占用：单步写执行期间第二个写路由与任务提交都返回 409，结束后恢复', async () => {
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let releaseMove;
  const gate = new Promise((resolve) => { releaseMove = resolve; });
  const session = writeSession({
    move: async () => {
      markStarted();
      await gate;
      return { result: 'arrived' };
    },
  });
  const { kernel } = blockingKernel();
  await withKernelServer(session, { kernel }, async (base) => {
    const first = postJson(base, '/move', { x: 1, y: 64, z: 1 });
    await started;

    const second = await postJson(base, '/turn', { yaw: 0, pitch: 0 });
    assert.equal(second.status, 409);
    assert.equal(second.body.error, 'busy');
    assert.equal(second.body.reason, 'write_in_progress');
    assert.deepEqual(second.body.active, { run_id: null, task: 'move', priority: null });

    const task = await postJson(base, '/tasks/run', { run_id: 'w-1', task: 'demo.block', params: {} });
    assert.equal(task.status, 409);
    assert.equal(task.body.error, 'busy');
    assert.match(String(task.body.detail || ''), /move/);

    releaseMove();
    assert.equal((await first).status, 200);
    assert.equal((await postJson(base, '/turn', { yaw: 0, pitch: 0 })).status, 200);
  });
});

test('L1 写路由成功回执统一为 {ok, reason, state}', async () => {
  const session = writeSession();
  const { kernel } = blockingKernel();
  await withKernelServer(session, { kernel }, async (base) => {
    for (const [path, body] of L1_WRITES) {
      const res = await postJson(base, path, body);
      assert.equal(res.status, 200, `${path} 应成功`);
      assert.equal(res.body.ok, true, `${path} 应有 ok:true`);
      assert.equal(res.body.reason, null, `${path} 应有 reason:null`);
      assert.equal(typeof res.body.state, 'object', `${path} 应有 state 对象`);
      assert.ok(res.body.state !== null, `${path} state 不能为空`);
    }
  });
});
