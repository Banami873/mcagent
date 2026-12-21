'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { createServer } = require('../src/server');

function fakeSession() {
  return {
    state: 'connected',
    bot: { entity: { position: { x: 0, y: 64, z: 0 } }, entities: {} },
    status() { return { state: 'connected', self: { x: 0, y: 64, z: 0 } }; },
    inventory() { return { items: [], total_count: 0 }; },
    stop() { return { stopped: true }; },
  };
}

test('任务状态暴露 result_reason，便于上层按统一原因决策', async () => {
  const session = fakeSession();
  const runtime = createTaskRuntime({ session, capabilities: new Set(['inventory']) });
  runtime.registry.define({
    name: 'demo.fail', version: 1, title: '失败原因演示', priority: 500,
    requires: ['inventory'],
    async run() { return { status: 'failed', reason: 'no_path' }; },
  });
  const server = createServer(session, { kernel: runtime.kernel, l2: runtime.l2 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const run = await fetch(`${base}/tasks/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: 'rf1', task: 'demo.fail', params: {} }),
    });
    assert.equal(run.status, 200);
    const deadline = Date.now() + 1000;
    let entry = null;
    while (Date.now() < deadline) {
      const st = await (await fetch(`${base}/tasks/status`)).json();
      entry = st.runs.find((r) => r.run_id === 'rf1');
      if (entry && entry.finished_at) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(entry, '应能找到运行记录');
    assert.equal(entry.result_status, 'failed');
    assert.equal(entry.result_reason, 'no_path');

    // 同一个运行时也自动带 l2 路由
    const cat = await (await fetch(`${base}/l2/actions`)).json();
    assert.equal(cat.actions.length, 11);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('任务状态暴露 result_data，供上层把报价等结构化结果转给 LLM', async () => {
  const session = fakeSession();
  const runtime = createTaskRuntime({ session, capabilities: new Set(['inventory']) });
  runtime.registry.define({
    name: 'demo.quote', version: 1, title: '报价演示', priority: 500,
    requires: ['inventory'],
    async run() {
      return { status: 'blocked', reason: 'missing_materials', data: { quote_text: 'gravel(砂砾): dirt 0/1(缺 1)', options: [{ id: 'gravel' }] } };
    },
  });
  const server = createServer(session, { kernel: runtime.kernel, l2: runtime.l2 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const run = await fetch(`${base}/tasks/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: 'rd1', task: 'demo.quote', params: {} }),
    });
    assert.equal(run.status, 200);
    const deadline = Date.now() + 1000;
    let entry = null;
    while (Date.now() < deadline) {
      const st = await (await fetch(`${base}/tasks/status`)).json();
      entry = st.runs.find((r) => r.run_id === 'rd1');
      if (entry && entry.finished_at) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(entry, '应能找到运行记录');
    assert.equal(entry.result_reason, 'missing_materials');
    assert.equal(entry.result_data.quote_text, 'gravel(砂砾): dirt 0/1(缺 1)');
    assert.equal(entry.result_data.options[0].id, 'gravel');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
