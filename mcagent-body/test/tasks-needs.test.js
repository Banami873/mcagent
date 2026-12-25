'use strict';

// 缺料请求接口测试：material_request 结构、内核 materials_needed 事件、请求板与 /tasks/needs 路由。

const test = require('node:test');
const assert = require('node:assert');
const { createServer } = require('../src/server');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { createMaterialRequest, formatNeedSummary } = require('../src/tasks/provision');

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

async function post(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('createMaterialRequest 归一化缺口并生成可直接播报的 summary', () => {
  const req = createMaterialRequest({
    task: 'terrain.flatten',
    region: 'pad',
    option: 'gravel',
    missing: [
      { item: 'dirt', need: 64, have: 12, shortfall: 52 },
      { item: 'dirt', need: 2, have: 0 },
    ],
    options: [
      { id: 'gravel', applicable: true, shortfall_total: 52, needs: [] },
      { id: 'sponge', applicable: true, shortfall_total: 8, needs: [] },
      { id: 'hand', applicable: false, shortfall_total: 0, needs: [] },
    ],
    quote_text: 'gravel(砂砾/沙子填深水 + 普通方块手填（优先）): dirt 12/66(缺 54)',
  });
  assert.equal(req.kind, 'material_request');
  assert.equal(req.task, 'terrain.flatten');
  assert.equal(req.region, 'pad');
  assert.equal(req.reason, 'missing_materials');
  assert.equal(req.option, 'gravel');
  assert.deepEqual(req.items.map((n) => [n.item, n.need, n.have, n.shortfall]), [['dirt', 64, 12, 52], ['dirt', 2, 0, 2]]);
  assert.equal(req.quote_text.includes('dirt 12/66'), true);
  assert.equal(req.recommended, null);
  assert.equal(req.closest, null);
  assert.match(req.summary, /^缺料（terrain\.flatten，方案 gravel）：dirt 需 64 有 12 缺 52；dirt 需 2 有 0 缺 2/);
  assert.match(req.summary, /可换方案 sponge（缺口 8）/);

  const bare = createMaterialRequest({ task: 'craft.item', missing: [{ item: 'oak_planks', need: 4, have: 1 }] });
  assert.deepEqual(bare.items, [{ item: 'oak_planks', need: 4, have: 1, shortfall: 3 }]);
  assert.equal('option' in bare, false);
  assert.equal('options' in bare, false);
  assert.equal(bare.summary, '缺料（craft.item）：oak_planks 需 4 有 1 缺 3');
  assert.equal(formatNeedSummary({ task: 'x', items: [] }), '缺料（x）：物料不足');
});

test('缺料任务发出 materials_needed 事件并进入请求板，HTTP 路由可查询/确认/清空', async () => {
  const session = fakeSession();
  const runtime = createTaskRuntime({ session, capabilities: new Set(['inventory']) });
  runtime.registry.define({
    name: 'demo.need', version: 1, title: '演示缺料', params: {}, priority: 500,
    requires: ['inventory'],
    async run() {
      const missing = [{ item: 'dirt', need: 10, have: 4, shortfall: 6 }];
      return {
        status: 'blocked',
        reason: 'missing_materials',
        data: {
          missing,
          material_request: createMaterialRequest({ task: 'demo.need', region: 'pad', missing }),
        },
      };
    },
  });
  const events = [];
  runtime.kernel.onEvent((ev) => events.push(ev));
  const server = createServer(session, { kernel: runtime.kernel, needs: runtime.needs });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const accepted = await post(base, '/tasks/run', { run_id: 'need-1', task: 'demo.need', params: {} });
    assert.equal(accepted.body.accepted, true);
    await wait(120);

    // 事件：materials_needed 先于 task_done，request 带 run_id/task/at
    const needEv = events.find((e) => e.type === 'materials_needed');
    assert.ok(needEv, '应发出 materials_needed 事件');
    assert.equal(needEv.run_id, 'need-1');
    assert.equal(needEv.task, 'demo.need');
    assert.equal(needEv.request.items[0].item, 'dirt');
    assert.equal(needEv.request.items[0].shortfall, 6);
    assert.ok(needEv.request.at);
    const doneEv = events.find((e) => e.type === 'task_done' && e.run_id === 'need-1');
    assert.ok(doneEv && needEv.seq < doneEv.seq, 'materials_needed 应在 task_done 之前');
    assert.equal(doneEv.status, 'blocked');
    assert.equal(doneEv.reason, 'missing_materials');

    // 结果里也带 run_id/task
    const statusRes = await fetch(`${base}/tasks/status`);
    const status = await statusRes.json();
    const run = status.runs.find((r) => r.run_id === 'need-1');
    assert.equal(run.result_data.material_request.run_id, 'need-1');
    assert.equal(run.result_data.material_request.task, 'demo.need');
    assert.ok(Array.isArray(status.needs) && status.needs.length === 1);

    // GET /tasks/needs：待处理列表
    const listRes = await fetch(`${base}/tasks/needs`);
    const list = await listRes.json();
    assert.equal(list.ok, true);
    assert.equal(list.requests.length, 1);
    const req = list.requests[0];
    assert.match(req.id, /^need-\d+$/);
    assert.equal(req.run_id, 'need-1');
    assert.equal(req.status, 'pending');
    assert.match(req.summary, /缺料（demo\.need）：dirt 需 10 有 4 缺 6/);
    assert.ok(req.created_at > 0);

    // ack：参数缺失 400，未知 id 404，正常确认后不再出现在待处理里
    const bad = await post(base, '/tasks/needs/ack', {});
    assert.equal(bad.status, 400);
    const unknown = await post(base, '/tasks/needs/ack', { id: 'need-999' });
    assert.equal(unknown.status, 404);
    const acked = await post(base, '/tasks/needs/ack', { id: req.id, by: 'gather-script', note: '已备 dirt 6' });
    assert.equal(acked.status, 200);
    assert.equal(acked.body.request.status, 'acked');
    assert.equal(acked.body.request.acked_by, 'gather-script');
    assert.equal(acked.body.request.acked_note, '已备 dirt 6');

    const pendingAfter = await (await fetch(`${base}/tasks/needs`)).json();
    assert.equal(pendingAfter.requests.length, 0);
    const allAfter = await (await fetch(`${base}/tasks/needs?all=1`)).json();
    assert.equal(allAfter.requests.length, 1);
    assert.equal(allAfter.requests[0].status, 'acked');

    // 再次提交一条后 clear 只清空
    await post(base, '/tasks/run', { run_id: 'need-2', task: 'demo.need', params: {} });
    await wait(120);
    const cleared = await post(base, '/tasks/needs/clear', {});
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.cleared, 1);
    const afterClear = await (await fetch(`${base}/tasks/needs?all=1`)).json();
    assert.equal(afterClear.requests.length, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('没有缺料的任务不产生 materials_needed 事件', async () => {
  const session = fakeSession();
  const runtime = createTaskRuntime({ session, capabilities: new Set(['inventory']) });
  runtime.registry.define({
    name: 'demo.ok', version: 1, title: '演示成功', params: {}, priority: 500,
    requires: ['inventory'],
    async run() { return { status: 'succeeded', data: { ok: true } }; },
  });
  const events = [];
  runtime.kernel.onEvent((ev) => events.push(ev));
  await runtime.kernel.submit({ run_id: 'ok-1', task: 'demo.ok', params: {} });
  assert.equal(events.filter((e) => e.type === 'materials_needed').length, 0);
  assert.equal(runtime.needs.list().length, 0);
});
