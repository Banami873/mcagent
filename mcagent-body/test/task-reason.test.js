'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { createServer } = require('../src/server');
const { loadResultTextConfig, CONFIG_ENV_KEY } = require('../src/tasks/result-text');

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

async function waitForRow(base, runId) {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    const st = await (await fetch(`${base}/tasks/status`)).json();
    const row = st.runs.find((r) => r.run_id === runId);
    if (row && row.finished_at) return row;
    await new Promise((r) => setTimeout(r, 10));
  }
  return null;
}

test('任务结果带 summary 与 verified：任务自报摘要优先，成功默认算核实，显式未核实才不算', async () => {
  const session = fakeSession();
  const runtime = createTaskRuntime({ session, capabilities: new Set(['inventory']) });
  runtime.registry.define({
    name: 'demo.ok', version: 1, title: '演示完成', priority: 500,
    requires: ['inventory'],
    async run() {
      return { status: 'succeeded', data: { verified: true, summary: '自己报的一句完成话' } };
    },
  });
  runtime.registry.define({
    name: 'demo.unverified', version: 1, title: '尽力而为', priority: 500,
    requires: ['inventory'],
    async run() {
      return { status: 'succeeded', data: { verified: false, note: '尽力了' } };
    },
  });
  runtime.registry.define({
    name: 'demo.default', version: 1, title: '默认核实', priority: 500,
    requires: ['inventory'],
    async run() {
      return { status: 'succeeded', data: { cut: 3 } };
    },
  });
  const server = createServer(session, { kernel: runtime.kernel, l2: runtime.l2 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fetch(`${base}/tasks/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: 'ok1', task: 'demo.ok', params: {} }),
    });
    const okRow = await waitForRow(base, 'ok1');
    assert.equal(okRow.summary, '自己报的一句完成话');
    assert.equal(okRow.verified, true);
    assert.equal(okRow.failure_category, null);
    assert.equal(okRow.say, null);

    await fetch(`${base}/tasks/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: 'unv1', task: 'demo.unverified', params: {} }),
    });
    const unvRow = await waitForRow(base, 'unv1');
    assert.equal(unvRow.verified, false);
    assert.equal(unvRow.summary, '尽力而为已经完成。');
    assert.equal(unvRow.failure_category, null);
    assert.equal(unvRow.say, null);

    await fetch(`${base}/tasks/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: 'def1', task: 'demo.default', params: {} }),
    });
    const defRow = await waitForRow(base, 'def1');
    assert.equal(defRow.verified, true);
    assert.equal(defRow.summary, '默认核实已经完成。');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('失败与暂停结果按配置给出 failure_category、say 与任务模板 summary', async () => {
  const session = fakeSession();
  const runtime = createTaskRuntime({ session, capabilities: new Set(['inventory']), builtins: false });
  runtime.registry.define({
    name: 'demo.fail', version: 1, title: '赶路演示', priority: 500,
    requires: ['inventory'],
    async run() { return { status: 'failed', reason: 'no_path' }; },
  });
  runtime.registry.define({
    name: 'demo.pause', version: 1, title: '暂停演示', priority: 500,
    requires: ['inventory'],
    async run() { return { status: 'blocked', reason: 'preempted' }; },
  });
  runtime.registry.define({
    name: 'woodcut.gather', version: 1, title: '砍树', priority: 500,
    requires: ['inventory'],
    async run() { return { status: 'succeeded', data: { cut: 3, target: 3 } }; },
  });
  const server = createServer(session, { kernel: runtime.kernel, l2: runtime.l2 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const fail = await (await fetch(`${base}/tasks/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: 'f1', task: 'demo.fail', params: {} }),
    })).json();
    assert.equal(fail.accepted, true);
    const failRow = await waitForRow(base, 'f1');
    assert.equal(failRow.result_status, 'failed');
    assert.equal(failRow.result_reason, 'no_path');
    assert.equal(failRow.failure_category, 'no_path');
    assert.equal(failRow.say, '赶路演示找不到能走的路，暂时过不去。');
    assert.equal(failRow.summary, '赶路演示没有做成。');
    assert.equal(failRow.verified, false);

    await fetch(`${base}/tasks/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: 'p1', task: 'demo.pause', params: {} }),
    });
    const pauseRow = await waitForRow(base, 'p1');
    assert.equal(pauseRow.result_status, 'blocked');
    assert.equal(pauseRow.result_reason, 'preempted');
    assert.equal(pauseRow.failure_category, 'paused');
    assert.equal(pauseRow.say, '暂停演示暂时停下来了，等安全了再继续。');
    assert.equal(pauseRow.summary, '暂停演示暂时停下来了。');

    await fetch(`${base}/tasks/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: 'w1', task: 'woodcut.gather', params: {} }),
    });
    const woodRow = await waitForRow(base, 'w1');
    assert.equal(woodRow.summary, '砍到了 3 根原木。');
    assert.equal(woodRow.verified, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('结果文案由配置驱动：模板、长度阈值、失败类别与对外句均从配置读取', async () => {
  const custom = {
    max_summary_length: 10,
    max_say_length: 20,
    status_keys: {
      succeeded: 'completed', failed: 'failed', blocked: 'blocked',
      cancelled: 'cancelled', preempted: 'paused', paused: 'paused',
    },
    paused_reasons: ['preempted'],
    summary: {
      fallback: {
        completed: '完成-{task}', failed: '失败-{task}', blocked: '阻塞-{task}',
        paused: '暂停-{task}', cancelled: '取消-{task}', default: '兜底',
      },
      tasks: {
        'demo.custom': { completed: '自定义完成-{cut}' },
      },
    },
    failure: {
      default_category: 'other',
      categories: {
        custom_cat: { say: '自定义对外句' },
        other: { say: '其他句' },
      },
      reasons: { no_path: 'custom_cat' },
      status_categories: {},
    },
  };
  const session = fakeSession();
  const runtime = createTaskRuntime({ session, capabilities: new Set(['inventory']), resultText: custom });
  runtime.registry.define({
    name: 'demo.custom', version: 1, title: '自定义任务', priority: 500,
    requires: ['inventory'],
    async run() { return { status: 'succeeded', data: { cut: 3 } }; },
  });
  runtime.registry.define({
    name: 'demo.long', version: 1, title: '长摘要', priority: 500,
    requires: ['inventory'],
    async run() { return { status: 'succeeded', data: { summary: '1234567890abcdef' } }; },
  });
  runtime.registry.define({
    name: 'demo.cat', version: 1, title: '类别任务', priority: 500,
    requires: ['inventory'],
    async run() { return { status: 'failed', reason: 'no_path' }; },
  });
  const server = createServer(session, { kernel: runtime.kernel, l2: runtime.l2, resultText: custom });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fetch(`${base}/tasks/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: 'c1', task: 'demo.custom', params: {} }),
    });
    assert.equal((await waitForRow(base, 'c1')).summary, '自定义完成-3');

    await fetch(`${base}/tasks/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: 'c2', task: 'demo.long', params: {} }),
    });
    const longRow = await waitForRow(base, 'c2');
    assert.equal(longRow.summary.length, 10);
    assert.equal(longRow.summary, '123456789…');

    await fetch(`${base}/tasks/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: 'c3', task: 'demo.cat', params: {} }),
    });
    const catRow = await waitForRow(base, 'c3');
    assert.equal(catRow.failure_category, 'custom_cat');
    assert.equal(catRow.say, '自定义对外句');
    assert.equal(catRow.summary, '失败-类别任务');

    const errRes = await fetch(`${base}/tasks/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: 'c4', task: 'no.such', params: {} }),
    });
    assert.equal(errRes.status, 400);
    const errBody = await errRes.json();
    assert.equal(errBody.error, 'unknown_task');
    assert.equal(typeof errBody.detail, 'string');
    assert.equal(errBody.failure_category, 'other');
    assert.equal(errBody.say, '其他句');
    assert.ok(!errBody.say.includes(errBody.detail), '对外句不得包含内部错误原文');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // 配置文件路径可用环境变量覆盖。
  const tmp = path.join(os.tmpdir(), `result-text-${process.pid}.json`);
  fs.writeFileSync(tmp, JSON.stringify(custom));
  const prev = process.env[CONFIG_ENV_KEY];
  process.env[CONFIG_ENV_KEY] = tmp;
  try {
    const loaded = loadResultTextConfig();
    assert.equal(loaded.max_summary_length, 10);
    assert.equal(loaded.failure.categories.custom_cat.say, '自定义对外句');
  } finally {
    if (prev === undefined) delete process.env[CONFIG_ENV_KEY];
    else process.env[CONFIG_ENV_KEY] = prev;
    fs.rmSync(tmp, { force: true });
  }
});
