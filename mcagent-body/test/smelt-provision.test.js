'use strict';

// 共享能力层新增项测试：smelt（熔炉烧炼）与 provision（备货报价）。
const test = require('node:test');
const assert = require('node:assert');
const { createCapabilityExecutor } = require('../src/capabilities');
const { quoteOptions, missingOf, formatQuote, normalizeNeeds } = require('../src/tasks/provision');

const SCOPE = { regions: [{ id: 'work', min: { x: -5, y: 60, z: -5 }, max: { x: 5, y: 70, z: 5 } }] };
const meta = () => ({ scope: SCOPE, run_id: 'r-smelt' });

function makeSmeltHarness(initial) {
  const items = initial.map((it) => ({ ...it }));
  const blocks = new Map();
  const key = (x, y, z) => `${x},${y},${z}`;
  const set = (x, y, z, name) => blocks.set(key(x, y, z), { name, position: { x, y, z }, boundingBox: name === 'air' ? 'empty' : 'block' });
  set(0, 64, 1, 'furnace');
  set(4, 64, 4, 'furnace');
  set(2, 64, 2, 'stone');
  const count = (name) => items.filter((it) => it.name === name).reduce((sum, it) => sum + it.count, 0);
  const take = (name, n) => {
    let left = n;
    for (const it of items) {
      if (it.name !== name || left <= 0) continue;
      const used = Math.min(it.count, left);
      it.count -= used;
      left -= used;
    }
  };
  const add = (name, n) => {
    const found = items.find((it) => it.name === name);
    if (found) found.count += n;
    else items.push({ name, count: n, type: 99, metadata: 0 });
  };
  const state = { input: null, fuel: 0, output: 0, closed: 0, opened: 0 };
  const furnace = {
    slots: [],
    async putInput(type, metadata, n) {
      const name = (items.find((it) => it.type === type) || {}).name;
      take(name, n);
      state.input = { type, name, count: n };
    },
    async putFuel(type, metadata, n) {
      const name = (items.find((it) => it.type === type) || {}).name;
      take(name, n);
      state.fuel += n;
      setTimeout(() => {
        if (!state.input || state.fuel <= 0) return;
        const capacity = state.fuel * 8;
        const produced = Math.min(capacity, state.input.count);
        state.output += produced;
        state.input.count -= produced;
      }, 20);
    },
    outputItem() {
      return state.output > 0 ? { slot: 2, name: 'sponge', count: state.output } : null;
    },
    async takeOutput() {
      const n = state.output;
      state.output = 0;
      add('sponge', n);
    },
    async close() {
      state.closed += 1;
    },
  };
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    inventory: { items: () => items.filter((it) => it.count > 0) },
    blockAt(p) {
      return blocks.get(key(p.x, p.y, p.z)) || null;
    },
    async openFurnace() {
      state.opened += 1;
      return furnace;
    },
  };
  const session = { bot, state: 'connected', inventory: () => ({ items: items.filter((it) => it.count > 0) }) };
  const exec = createCapabilityExecutor({ session });
  return { exec, items, count, state, bot };
}

test('smelt 用熔炉把湿海绵烧成海绵，按产出核对并关窗', async () => {
  const { exec, count, state } = makeSmeltHarness([
    { name: 'wet_sponge', count: 3, type: 1, metadata: 0 },
    { name: 'coal', count: 1, type: 2, metadata: 0 },
  ]);
  const res = await exec.act('smelt', { x: 0, y: 64, z: 1, item: 'wet_sponge', count: 2 }, meta());
  assert.equal(res.ok, true);
  assert.equal(res.state.smelted, 2);
  assert.equal(res.state.output, 'sponge');
  assert.equal(res.state.fuel, 'coal');
  assert.equal(res.state.fuel_used, 1);
  assert.equal(count('sponge'), 2);
  assert.equal(count('wet_sponge'), 1);
  assert.equal(count('coal'), 0);
  assert.equal(state.closed, 1);
});

test('smelt 缺燃料、目标不是熔炉、超出触及范围时给出对应错误码', async () => {
  const noFuel = makeSmeltHarness([{ name: 'wet_sponge', count: 1, type: 1, metadata: 0 }]);
  await assert.rejects(
    () => noFuel.exec.act('smelt', { x: 0, y: 64, z: 1, item: 'wet_sponge' }, meta()),
    (e) => e.code === 'missing_fuel',
  );
  assert.equal(noFuel.state.opened, 0);

  const withFuel = makeSmeltHarness([
    { name: 'wet_sponge', count: 1, type: 1, metadata: 0 },
    { name: 'coal', count: 1, type: 2, metadata: 0 },
  ]);
  await assert.rejects(
    () => withFuel.exec.act('smelt', { x: 2, y: 64, z: 2, item: 'wet_sponge' }, meta()),
    (e) => e.code === 'invalid_support',
  );
  await assert.rejects(
    () => withFuel.exec.act('smelt', { x: 4, y: 64, z: 4, item: 'wet_sponge' }, meta()),
    (e) => e.code === 'out_of_range',
  );
  await assert.rejects(
    () => withFuel.exec.act('smelt', { x: 0, y: 64, z: 1 }, meta()),
    (e) => e.code === 'invalid_params',
  );
});

test('provision.quoteOptions 按 accepts 合并候选并给出缺口与推荐', () => {
  const options = [
    {
      id: 'gravel',
      label: '砂砾/沙子 + 普通方块',
      needs: [
        { item: 'gravel', accepts: ['gravel', 'sand', 'red_sand'], count: 4 },
        { item: 'dirt', accepts: ['dirt', 'cobblestone'], count: 3 },
      ],
    },
    { id: 'sponge', label: '海绵', needs: [{ item: 'sponge', count: 1 }] },
    { id: 'hand', label: '手填', applicable: false, note: '水深 6', needs: [] },
  ];

  const short = quoteOptions(options, { items: [{ name: 'sand', count: 2 }, { name: 'cobblestone', count: 3 }] });
  assert.equal(short.options[0].satisfied, false);
  assert.equal(short.options[0].needs[0].have, 2);
  assert.equal(short.options[0].needs[0].shortfall, 2);
  assert.equal(short.options[0].needs[1].shortfall, 0);
  assert.equal(short.recommended, null);
  // 都没满足时 closest 取缺口总数最少的方案：海绵缺 1，砂砾方案缺 2
  assert.equal(short.closest, 'sponge');
  assert.deepEqual(missingOf(short.options[0]), [{ item: 'gravel', need: 4, have: 2, shortfall: 2 }]);
  assert.equal(short.options[2].applicable, false);
  assert.equal(short.options[2].satisfied, false);

  const ready = quoteOptions(options, {
    items: [{ name: 'sand', count: 4 }, { name: 'cobblestone', count: 3 }, { name: 'sponge', count: 1 }],
  });
  assert.equal(ready.recommended, 'gravel');
  assert.deepEqual(ready.satisfied, ['gravel', 'sponge']);
  assert.equal(ready.closest, 'gravel');
  const text = formatQuote(ready);
  assert.ok(text.includes('[可开工]'));
  assert.ok(text.includes('不适用'));
  assert.deepEqual(normalizeNeeds([{ item: 'dirt', count: 2 }, { item: 'dirt', count: 1 }]), [{ item: 'dirt', count: 3 }]);
});
