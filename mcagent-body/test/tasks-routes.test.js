'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createServer } = require('../src/server');
const { createTaskRuntime } = require('../src/tasks/runtime');

function fakeSession() {
  return {
    state: 'connected',
    bot: { entity: { position: { x: 0, y: 64, z: 0 } } },
    status() { return { state: 'connected', self: { x: 0, y: 64, z: 0 } }; },
    inventory() { return { items: [], total_count: 0 }; },
    stop() { return { stopped: true }; },
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTasks(fn) {
  const session = fakeSession();
  const runtime = createTaskRuntime({ session, capabilities: new Set(['inventory']) });
  runtime.registry.define({
    name: 'demo.path', version: 1, title: '演示完成', params: { n: 'int>=1' }, priority: 500,
    requires: ['inventory'], async run(_ctx, params) { return { status: 'succeeded', data: { n: params.n } }; },
  });
  runtime.registry.define({
    name: 'demo.long', version: 1, title: '演示长任务', params: { ms: 'int>=1' }, priority: 500,
    requires: ['inventory'],
    async run(ctx, params) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, params.ms);
        ctx.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (ctx.signal.aborted) return { status: 'cancelled', reason: 'cancelled' };
      return { status: 'succeeded' };
    },
  });
  runtime.registry.define({
    name: 'demo.missing', version: 1, title: '缺少原语', priority: 500,
    requires: ['dig'], async run() { return { status: 'succeeded' }; },
  });
  runtime.registry.define({
    name: 'demo.experimental', version: 1, title: '实验任务', priority: 500,
    requires: ['inventory'], experimental: true, async run() { return { status: 'succeeded' }; },
  });
  const server = createServer(session, { kernel: runtime.kernel });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, runtime);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function post(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('任务白名单路由：目录只含可用非实验任务，提交/状态/取消可闭环', async () => {
  await withTasks(async (base) => {
    const catalogRes = await fetch(`${base}/tasks/catalog`);
    assert.equal(catalogRes.status, 200);
    const catalog = await catalogRes.json();
    const names = catalog.tasks.map((t) => t.name).sort();
    assert.deepEqual(names, ['demo.long', 'demo.path']);

    const accepted = await post(base, '/tasks/run', { run_id: 'r1', task: 'demo.path', params: { n: 2 } });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.ok, true);
    assert.equal(accepted.body.accepted, true);
    assert.equal(accepted.body.run_id, 'r1');

    let status = null;
    let done = null;
    for (let i = 0; i < 50; i += 1) {
      const statusRes = await fetch(`${base}/tasks/status`);
      assert.equal(statusRes.status, 200);
      status = await statusRes.json();
      done = status.runs.find((r) => r.run_id === 'r1');
      if (done && done.state === 'finished') break;
      await wait(10);
    }
    assert.equal(done.state, 'finished');
    assert.equal(done.result_status, 'succeeded');
    assert.equal(status.lease, null);
  });
});

test('任务提交校验：非法任务/参数/坐标/缺能力/重复编号被拒绝，忙碌时无隐藏队列', async () => {
  await withTasks(async (base) => {
    const unknown = await post(base, '/tasks/run', { run_id: 'u1', task: 'no.such' });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, 'unknown_task');

    const raw = await post(base, '/tasks/run', { run_id: 'u2', task: 'demo.path', params: { n: 1, cells: [[1, 2, 3]] } });
    assert.equal(raw.status, 400);
    assert.equal(raw.body.error, 'raw_coordinates_rejected');

    const bad = await post(base, '/tasks/run', { run_id: 'u3', task: 'demo.path', params: { n: 0 } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'invalid_params');

    const missing = await post(base, '/tasks/run', { run_id: 'u4', task: 'demo.missing' });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, 'missing_capability');

    const hidden = await post(base, '/tasks/run', { run_id: 'u5', task: 'demo.experimental' });
    assert.equal(hidden.status, 400);

    const started = await post(base, '/tasks/run', { run_id: 'r-long', task: 'demo.long', params: { ms: 5000 } });
    assert.equal(started.status, 200);
    const dup = await post(base, '/tasks/run', { run_id: 'r-long', task: 'demo.long', params: { ms: 100 } });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error, 'duplicate_run_id');

    const busy = await post(base, '/tasks/run', { run_id: 'r2', task: 'demo.path', params: { n: 1 } });
    assert.equal(busy.status, 409);
    assert.equal(busy.body.error, 'busy');

    const cancelled = await post(base, '/tasks/cancel', { run_id: 'r-long', reason: '玩家叫停' });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.cancelled, true);
    assert.equal(cancelled.body.status, 'cancelled');

    const status = await (await fetch(`${base}/tasks/status`)).json();
    const row = status.runs.find((r) => r.run_id === 'r-long');
    assert.equal(row.state, 'finished');
    assert.equal(row.result_status, 'cancelled');
    assert.equal(row.cancelled, '玩家叫停');

    const notFound = await post(base, '/tasks/cancel', { run_id: 'ghost' });
    assert.equal(notFound.status, 404);
    assert.equal(notFound.body.error, 'not_found');
  });
});

test('内置 move.to 经 /tasks/run + scope 闭环，默认目录不暴露未启用原语的任务', async () => {
  const pos = { x: 0, y: 64, z: 0 };
  const session = fakeSession();
  session.bot = { entity: { position: pos } };
  session.status = () => ({ state: 'connected', self: { ...pos } });
  session.move = async (opts) => {
    pos.x = opts.x; pos.y = opts.y; pos.z = opts.z;
    return { result: 'arrived', request_id: opts.request_id || null, elapsed_ms: 1 };
  };
  const runtime = createTaskRuntime({ session, capabilities: new Set(['move', 'inventory', 'toss']) });
  const server = createServer(session, { kernel: runtime.kernel });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const catalog = await (await fetch(`${base}/tasks/catalog`)).json();
    assert.deepEqual(catalog.tasks.map((t) => t.name).sort(), ['inventory.unload', 'move.to']);

    const accepted = await post(base, '/tasks/run', {
      run_id: 'mv1',
      task: 'move.to',
      params: { place: 'station' },
      scope: { places: [{ id: 'station', x: 2, y: 64, z: 1, range: 1 }] },
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.accepted, true);
    let row = null;
    for (let i = 0; i < 50; i += 1) {
      const status = await (await fetch(`${base}/tasks/status`)).json();
      row = status.runs.find((r) => r.run_id === 'mv1');
      if (row && row.state === 'finished') break;
      await wait(10);
    }
    assert.equal(row.state, 'finished');
    assert.equal(row.result_status, 'succeeded');
    assert.deepEqual(pos, { x: 2, y: 64, z: 1 });

    const woodcut = await post(base, '/tasks/run', {
      run_id: 'wc1', task: 'woodcut.gather', params: { region: 'home_yard' },
    });
    assert.equal(woodcut.status, 400);
    assert.equal(woodcut.body.error, 'missing_capability');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('未注入任务内核时 /tasks/* 仍为未知路径', async () => {
  const server = createServer(fakeSession());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/tasks/catalog`);
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, 'unknown_path');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
