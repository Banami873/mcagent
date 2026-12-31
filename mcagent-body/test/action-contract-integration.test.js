'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createServer } = require('../src/server');
const { createRegistry, createKernel, PRIORITY_BANDS } = require('../src/tasks');
const journal = require('../src/capabilities/journal');

function demoRegistry() {
  const registry = createRegistry();
  registry.define({
    name: 'demo.fail',
    version: 1,
    title: '失败任务',
    params: {},
    priority: PRIORITY_BANDS.user,
    requires: ['dig'],
    async run(ctx) {
      journal.record(ctx.run_id, { pos: { x: 1, y: 2, z: 3 }, before: 'stone', after: 'air', capability: 'dig', task: 'demo.fail' });
      return { status: 'failed', reason: 'verification_failed' };
    },
  });
  registry.define({
    name: 'demo.ok',
    version: 1,
    title: '成功任务',
    params: {},
    priority: PRIORITY_BANDS.user,
    requires: ['dig'],
    async run(ctx) {
      journal.record(ctx.run_id, { pos: { x: 4, y: 5, z: 6 }, before: 'dirt', after: 'air', capability: 'dig', task: 'demo.ok' });
      return { status: 'succeeded' };
    },
  });
  return registry;
}

test('任务失败时结果附带写前日志改动摘要，成功时不附带', async () => {
  const kernel = createKernel({
    registry: demoRegistry(),
    capabilities: new Set(['dig']),
    act: async () => ({}),
    observe: async () => ({}),
    settleMs: 1,
  });
  const failed = await kernel.submit({ run_id: 'journal-fail-1', task: 'demo.fail', params: {} });
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.changes, { changed: 1, restorable: 1, sample: [{ x: 1, y: 2, z: 3 }] });
  const failedView = kernel.status().runs.find((r) => r.run_id === 'journal-fail-1');
  assert.deepEqual(failedView.changes, { changed: 1, restorable: 1, sample: [{ x: 1, y: 2, z: 3 }] });
  journal.record('journal-fail-1', { pos: { x: 7, y: 8, z: 9 }, before: 'air', after: 'dirt', capability: 'place', task: 'demo.fail' });
  assert.equal(kernel.status().runs.find((r) => r.run_id === 'journal-fail-1').changes.changed, 2);
  journal.clear('journal-fail-1');
  const ok = await kernel.submit({ run_id: 'journal-ok-1', task: 'demo.ok', params: {} });
  assert.equal(ok.status, 'succeeded');
  assert.equal(ok.changes, undefined);
  assert.equal(kernel.status().runs.find((r) => r.run_id === 'journal-ok-1').changes, null);
});

test('POST /tasks/restore 按 run_id 恢复方块改动并逐条报告', async () => {
  const blocks = new Map([['1,2,3', { name: 'dirt', boundingBox: 'block', position: { x: 1, y: 2, z: 3 } }]]);
  const bot = {
    blockAt(pos) {
      return blocks.get(`${pos.x},${pos.y},${pos.z}`) || null;
    },
    async dig(block) {
      blocks.set(`${block.position.x},${block.position.y},${block.position.z}`, {
        name: 'air',
        boundingBox: 'empty',
        position: block.position,
      });
    },
    heldItem: null,
  };
  const session = { state: 'connected', bot, status() { return { state: 'connected' }; } };
  journal.record('restore-1', { pos: { x: 1, y: 2, z: 3 }, before: 'air', after: 'dirt', capability: 'place', task: 'demo.ok' });
  const kernel = createKernel({
    registry: createRegistry(),
    capabilities: new Set(),
    act: async () => ({}),
    observe: async () => ({}),
  });
  const server = createServer(session, { kernel });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const missing = await fetch(`${base}/tasks/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missing.status, 400);
    const res = await fetch(`${base}/tasks/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ run_id: 'restore-1' }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.summary, { total: 1, restored: 1 });
    assert.equal(body.results[0].ok, true);
    assert.equal(blocks.get('1,2,3').name, 'air');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('叫停等待在途动作收尾，结果摘要包含中止后才落账的写前日志', async () => {
  const registry = createRegistry();
  registry.define({
    name: 'demo.slow',
    version: 1,
    title: '慢任务',
    params: {},
    priority: PRIORITY_BANDS.user,
    requires: ['dig'],
    async run(ctx) {
      await ctx.act('dig', { x: 1, y: 2, z: 3 });
      return { status: 'succeeded' };
    },
  });
  let actStarted;
  const started = new Promise((resolve) => { actStarted = resolve; });
  const kernel = createKernel({
    registry,
    capabilities: new Set(['dig']),
    act: async (name, params, meta) => {
      actStarted();
      await new Promise((resolve) => {
        meta.signal.addEventListener('abort', () => {
          setTimeout(() => {
            journal.record('cancel-late', { pos: { x: 1, y: 2, z: 3 }, before: 'stone', after: 'air', capability: 'dig', task: 'demo.slow' });
            resolve();
          }, 30);
        }, { once: true });
      });
      throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
    },
    observe: async () => ({}),
  });
  const runP = kernel.submit({ run_id: 'cancel-late', task: 'demo.slow', params: {} });
  await started;
  const cancelled = await kernel.cancel('cancel-late', 'user_stop');
  assert.equal(cancelled.cancelled, true);
  const result = await runP;
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(result.changes, { changed: 1, restorable: 1, sample: [{ x: 1, y: 2, z: 3 }] });
  journal.clear('cancel-late');
});
