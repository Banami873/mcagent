'use strict';

// 动作契约测试：前置拦截不调用 impl、写后谓词失败、状态读不到按不成立、
// 旧能力行为不变、写前日志记录与恢复、checkContracts 缺契约检测。

const test = require('node:test');
const assert = require('node:assert');
const { createCapabilityExecutor } = require('../src/capabilities');
const {
  CONTRACTS,
  WRITE_CAPABILITIES,
  LEGACY_PENDING,
  checkContracts,
} = require('../src/capabilities/contract');
const journal = require('../src/capabilities/journal');

const SCOPE = {
  regions: [{ id: 'work', min: { x: -5, y: 60, z: -5 }, max: { x: 5, y: 70, z: 5 } }],
};

const key = (x, y, z) => `${x},${y},${z}`;
const meta = (extra = {}, scope = SCOPE) => ({ scope, ...extra });

function block(name, x, y, z) {
  return { name, position: { x, y, z }, boundingBox: name === 'air' ? 'empty' : 'block' };
}

function makeHarness() {
  const blocks = new Map();
  const calls = [];
  const set = (x, y, z, name) => blocks.set(key(x, y, z), block(name, x, y, z));
  set(0, 63, 0, 'stone');
  set(0, 64, 0, 'air');
  set(1, 64, 0, 'oak_log');
  set(2, 64, 0, 'dirt');
  set(3, 64, 0, 'bedrock');
  const items = [
    { name: 'dirt', count: 5 },
    { name: 'iron_axe', count: 1 },
    { name: 'stone', count: 3 },
  ];
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    heldItem: null,
    entities: {},
    blockAt(p) {
      return blocks.get(key(p.x, p.y, p.z)) || null;
    },
    async dig(b) {
      calls.push(['dig', b.position.x, b.position.y, b.position.z]);
      set(b.position.x, b.position.y, b.position.z, 'air');
    },
    async placeBlock(ref, face) {
      const x = ref.position.x + face.x;
      const y = ref.position.y + face.y;
      const z = ref.position.z + face.z;
      calls.push(['place', x, y, z]);
      set(x, y, z, bot.heldItem ? bot.heldItem.name : 'unknown');
    },
    pathfinder: {
      bestHarvestTool(b) {
        return b.name === 'oak_log' ? { name: 'iron_axe', count: 1 } : null;
      },
      stop() {},
    },
  };
  const session = {
    bot,
    state: 'connected',
    async move(opts) {
      calls.push(['move', opts]);
      return { result: 'arrived', request_id: opts.request_id || null };
    },
    inventory() {
      return { items: items.map((it) => ({ ...it })), food: 18 };
    },
    async equip(item) {
      calls.push(['equip', item]);
      bot.heldItem = { name: item, count: 1 };
      return { equipped: { name: item, destination: 'hand' }, inventory: { items: items.map((it) => ({ ...it })) } };
    },
    async interact(x, y, z) {
      calls.push(['interact', x, y, z]);
      return { interacted: { x, y, z } };
    },
    stop() {
      calls.push(['stop']);
      return { stopped: true };
    },
    status() {
      return { state: 'connected', self: { x: 0, y: 64, z: 0 } };
    },
  };
  const exec = createCapabilityExecutor({ session, attackIntervalMs: 5 });
  return { bot, session, exec, set, blocks, calls, items };
}

test('checkContracts 默认通过；未声明契约的新写能力报 missing，豁免清单不报', () => {
  const base = checkContracts();
  assert.equal(base.ok, true);
  assert.deepEqual(base.missing, []);
  assert.ok(WRITE_CAPABILITIES.includes('dig'));
  assert.deepEqual(LEGACY_PENDING, []);

  const missing = checkContracts({ writeCapabilities: [...WRITE_CAPABILITIES, 'brand_new_write'] });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ['brand_new_write']);

  const exempt = checkContracts({
    writeCapabilities: ['brand_new_write'],
    contracts: CONTRACTS,
    legacyPending: ['brand_new_write'],
  });
  assert.equal(exempt.ok, true);
  assert.deepEqual(exempt.missing, []);
});

test('前置谓词不成立直接拒绝且不调用 impl', async () => {
  const { exec, bot, blocks, calls } = makeHarness();
  const stone = blocks.get(key(0, 63, 0));
  stone.harvestTools = { 100: true };
  stone.canHarvest = (type) => Boolean(stone.harvestTools[type]);

  await assert.rejects(
    () => exec.act('dig', { x: 0, y: 63, z: 0 }, meta({ run_id: 'pre-no-tool' })),
    (e) => e.code === 'no_tool' && e.detail && e.detail.required === 'pickaxe',
  );
  assert.equal(calls.filter((c) => c[0] === 'dig').length, 0, '前置不成立不得调用 impl');
  assert.equal(blocks.get(key(0, 63, 0)).name, 'stone');

  await assert.rejects(
    () => exec.act('dig', { x: 1, y: 64, z: 0 }, meta({ run_id: 'pre-scope' }, null)),
    (e) => e.code === 'out_of_scope',
  );
  await assert.rejects(
    () => exec.act('dig', { x: 3, y: 64, z: 0 }, meta({ run_id: 'pre-protected' })),
    (e) => e.code === 'protected_block',
  );
  assert.equal(calls.filter((c) => c[0] === 'dig').length, 0);

  bot.heldItem = { name: 'dirt', count: 5 };
  await assert.rejects(
    () => exec.act('place', { x: 0, y: 64, z: 0, against: 'down', item: 'stone' }, meta({ run_id: 'pre-wrong' })),
    (e) => e.code === 'wrong_item',
  );
  assert.equal(calls.filter((c) => c[0] === 'place').length, 0);
});

test('状态读不到按不成立处理：读取抛错或未连接均拒绝', async () => {
  const { exec, bot, session, calls } = makeHarness();
  const original = bot.blockAt;
  bot.blockAt = () => {
    throw new Error('read failed');
  };
  await assert.rejects(
    () => exec.act('dig', { x: 1, y: 64, z: 0 }, meta({ run_id: 'read-fail' })),
    (e) => e.code === 'block_missing',
  );
  assert.equal(calls.filter((c) => c[0] === 'dig').length, 0);
  bot.blockAt = original;

  session.bot = null;
  await assert.rejects(
    () => exec.act('dig', { x: 1, y: 64, z: 0 }, meta({ run_id: 'no-bot' })),
    (e) => e.code === 'not_connected',
  );
  assert.equal(calls.filter((c) => c[0] === 'dig').length, 0);
});

test('写后谓词不成立返回 verification_failed，保留 state 字段', async () => {
  const { exec, bot, session, calls } = makeHarness();
  bot.entities = {
    30: {
      id: 30,
      name: 'item',
      position: { x: 1, y: 64, z: 0 },
      getDroppedItem: () => ({ name: 'dirt', count: 1 }),
    },
  };
  session.move = async (opts) => {
    calls.push(['move', opts]);
    delete bot.entities[30];
    return { result: 'arrived', request_id: opts.request_id || null };
  };
  const res = await exec.act(
    'collect',
    { x: 0, y: 64, z: 0, radius: 4, count: 1, timeout_ms: 200 },
    meta({ run_id: 'post-fail' }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'verification_failed');
  assert.deepEqual(res.state.collected, [30]);
  assert.equal(res.state.confirmed, false);
  assert.ok(calls.filter((c) => c[0] === 'move').length > 0, 'impl 应已执行');
});

test('未声明契约的旧能力行为保持不变且不写日志', async () => {
  const { exec, blocks, session, calls } = makeHarness();
  const lever = {
    name: 'lever',
    position: { x: 0, y: 65, z: 0 },
    powered: false,
    getProperties() {
      return { powered: this.powered };
    },
  };
  blocks.set(key(0, 65, 0), lever);
  session.interact = async (x, y, z) => {
    calls.push(['interact', x, y, z]);
    setTimeout(() => { lever.powered = true; }, 60);
    return { interacted: { x, y, z } };
  };
  const res = await exec.act('interact', { x: 0, y: 65, z: 0 }, meta({ run_id: 'undeclared' }));
  assert.deepEqual(Object.keys(res).sort(), ['ok', 'reason', 'state']);
  assert.equal(res.ok, true);
  assert.equal(res.reason, null);
  assert.equal(res.state.changed, true);
  assert.equal(res.state.confirmed, true);
  assert.deepEqual(journal.list('undeclared'), []);

  assert.throws(() => exec.act('no_such_cap', {}, meta()), (e) => e.code === 'capability_unavailable');
});

test('dig/place 成功变化时按 run_id 写 journal，无 run_id 不记', async () => {
  journal.clear('act-journal');
  const { exec, bot } = makeHarness();
  const m = meta({ run_id: 'act-journal', task: 'mine.collect' });
  const dug = await exec.act('dig', { x: 1, y: 64, z: 0 }, m);
  assert.equal(dug.ok, true);
  bot.heldItem = { name: 'dirt', count: 5 };
  bot.entity.position = { x: 0, y: 64, z: -2 };
  const placed = await exec.act('place', { x: 0, y: 64, z: 0, against: 'down', item: 'dirt' }, m);
  assert.equal(placed.ok, true);

  const entries = journal.list('act-journal');
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], {
    pos: { x: 1, y: 64, z: 0 },
    before: 'oak_log',
    after: 'air',
    capability: 'dig',
    task: 'mine.collect',
  });
  assert.deepEqual(entries[1], {
    pos: { x: 0, y: 64, z: 0 },
    before: 'air',
    after: 'dirt',
    capability: 'place',
    task: 'mine.collect',
  });
  assert.deepEqual(journal.summary('act-journal'), { changed: 2, restorable: 2 });

  // 没有 run_id 不记录；换方块后仍能成功
  const { exec: exec2, set } = makeHarness();
  set(1, 64, 0, 'oak_log');
  await exec2.act('dig', { x: 1, y: 64, z: 0 }, meta({}));
  assert.deepEqual(journal.list(''), []);
  assert.deepEqual(journal.list(undefined), []);
  journal.clear('act-journal');
});

test('journal summary 只把前后都是具体方块名且不同的条目算可恢复', () => {
  journal.clear('sum-run');
  journal.record('sum-run', { pos: { x: 0, y: 64, z: 0 }, before: 'stone', after: 'air', capability: 'dig', task: 't' });
  journal.record('sum-run', { pos: { x: 1, y: 64, z: 0 }, before: 'air', after: 'dirt', capability: 'place', task: 't' });
  journal.record('sum-run', { pos: { x: 2, y: 64, z: 0 }, before: null, after: 'dirt', capability: 'place', task: 't' });
  journal.record('sum-run', { pos: { x: 3, y: 64, z: 0 }, before: 'stone', after: 'stone', capability: 'place', task: 't' });
  assert.deepEqual(journal.summary('sum-run'), { changed: 4, restorable: 2 });
  assert.equal(journal.list('sum-run').length, 4);
  assert.equal(journal.clear('sum-run'), true);
  assert.deepEqual(journal.summary('sum-run'), { changed: 0, restorable: 0 });
});

function makeRestoreHarness() {
  const blocks = new Map();
  const calls = [];
  const set = (x, y, z, name) => blocks.set(key(x, y, z), block(name, x, y, z));
  set(0, 64, 0, 'air');
  set(0, 63, 0, 'stone');
  set(1, 64, 0, 'dirt');
  set(1, 63, 0, 'stone');
  set(2, 64, 0, 'stone');
  const items = [{ name: 'stone', count: 1 }];
  const bot = {
    heldItem: null,
    blockAt(p) {
      return blocks.get(key(p.x, p.y, p.z)) || block('air', p.x, p.y, p.z);
    },
    async dig(b) {
      calls.push(['dig', b.position.x, b.position.y, b.position.z]);
      set(b.position.x, b.position.y, b.position.z, 'air');
    },
    async placeBlock(ref, face) {
      const x = ref.position.x + face.x;
      const y = ref.position.y + face.y;
      const z = ref.position.z + face.z;
      calls.push(['place', x, y, z, bot.heldItem ? bot.heldItem.name : null]);
      set(x, y, z, bot.heldItem ? bot.heldItem.name : 'unknown');
    },
  };
  const session = {
    bot,
    async equip(name) {
      calls.push(['equip', name]);
      const found = items.find((it) => it.name === name);
      if (!found) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
      bot.heldItem = { name, count: 1 };
      return { equipped: { name, destination: 'hand' } };
    },
  };
  return { bot, session, set, calls, blocks };
}

test('journal restore 按倒序逐条恢复并返回逐条结果；失败不抛错', async () => {
  journal.clear('restore-ok');
  journal.record('restore-ok', {
    pos: { x: 0, y: 64, z: 0 }, before: 'stone', after: 'air', capability: 'dig', task: 't',
  });
  journal.record('restore-ok', {
    pos: { x: 1, y: 64, z: 0 }, before: 'air', after: 'dirt', capability: 'place', task: 't',
  });
  const { session, calls, blocks } = makeRestoreHarness();
  const results = await journal.restore('restore-ok', session);
  assert.equal(results.length, 2);
  assert.deepEqual(results[0], { pos: { x: 1, y: 64, z: 0 }, ok: true, error: null });
  assert.deepEqual(results[1], { pos: { x: 0, y: 64, z: 0 }, ok: true, error: null });
  assert.equal(blocks.get(key(1, 64, 0)).name, 'air');
  assert.equal(blocks.get(key(0, 64, 0)).name, 'stone');
  assert.deepEqual(calls.map((c) => c[0]), ['dig', 'equip', 'place']);

  // 世界状态已变：不覆盖，逐条报 state_changed
  journal.clear('restore-fail');
  journal.record('restore-fail', {
    pos: { x: 2, y: 64, z: 0 }, before: 'air', after: 'dirt', capability: 'place', task: 't',
  });
  journal.record('restore-fail', {
    pos: { x: 0, y: 64, z: 0 }, before: 'stone', after: 'air', capability: 'dig', task: 't',
  });
  const failedHarness = makeRestoreHarness();
  const failed = await journal.restore('restore-fail', failedHarness.session);
  assert.deepEqual(failed[0], { pos: { x: 0, y: 64, z: 0 }, ok: true, error: null });
  assert.equal(failed[1].ok, false);
  assert.equal(failed[1].error, 'state_changed');

  // 无会话或缺少可用方法：逐条报错不抛错
  const noSession = await journal.restore('restore-fail', null);
  assert.equal(noSession[0].ok, false);
  assert.equal(noSession[0].error, 'not_connected');
  const noMethods = await journal.restore('restore-fail', {
    bot: {
      blockAt(p) {
        if (p.x === 0 && p.y === 64 && p.z === 0) return block('air', 0, 64, 0);
        return null;
      },
    },
  });
  assert.equal(noMethods[0].ok, false);
  assert.equal(noMethods[0].error, 'restore_unavailable');
  journal.clear('restore-ok');
  journal.clear('restore-fail');
});

test('写入世界后才被叫停打断的 place 仍记录写前日志', async () => {
  const { exec, bot, blocks, set } = makeHarness();
  set(1, 65, 0, 'air');
  bot.heldItem = { name: 'dirt', count: 1 };
  const controller = new AbortController();
  const originalPlace = bot.placeBlock.bind(bot);
  bot.placeBlock = async (ref, face) => {
    await originalPlace(ref, face);
    controller.abort('cancelled');
  };
  journal.clear('abort-place');
  await assert.rejects(
    () => exec.act('place', { x: 1, y: 65, z: 0, item: 'dirt', against: 'down' }, meta({ run_id: 'abort-place', signal: controller.signal })),
    (err) => err && err.code === 'cancelled',
  );
  assert.equal(blocks.get(key(1, 65, 0)).name, 'dirt');
  const entries = journal.list('abort-place');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].before, 'air');
  assert.equal(entries[0].after, 'dirt');
  journal.clear('abort-place');
});

test('迁移后的写能力前置谓词按现有错误码拒绝且不调用 impl', async () => {
  const { exec, bot, session, set, calls, items } = makeHarness();

  // till：缺锄头 / 不可耕方块
  await assert.rejects(
    () => exec.act('till', { x: 2, y: 64, z: 0 }, meta()),
    (e) => e.code === 'no_tool',
  );
  set(2, 64, 0, 'stone');
  await assert.rejects(
    () => exec.act('till', { x: 2, y: 64, z: 0 }, meta()),
    (e) => e.code === 'unsupported_target',
  );

  // plant：土壤不符 / 缺种子 / 非种子物品
  set(0, 63, 0, 'stone');
  set(0, 64, 0, 'air');
  await assert.rejects(
    () => exec.act('plant', { x: 0, y: 64, z: 0, item: 'wheat_seeds' }, meta()),
    (e) => e.code === 'invalid_support',
  );
  set(0, 63, 0, 'farmland');
  await assert.rejects(
    () => exec.act('plant', { x: 0, y: 64, z: 0, item: 'wheat_seeds' }, meta()),
    (e) => e.code === 'missing_materials',
  );
  await assert.rejects(
    () => exec.act('plant', { x: 0, y: 64, z: 0, item: 'stone' }, meta()),
    (e) => e.code === 'invalid_params',
  );

  // toss：未授权 / 数量不足
  await assert.rejects(
    () => exec.act('toss', { item: 'dirt', count: 1 }, meta()),
    (e) => e.code === 'discard_not_allowed',
  );
  await assert.rejects(
    () => exec.act('toss', { item: 'dirt', count: 99 }, meta({}, { ...SCOPE, allow_discard: true })),
    (e) => e.code === 'item_not_found',
  );

  // equip：缺物品 / 非法 destination
  await assert.rejects(
    () => exec.act('equip', { item: 'diamond_sword' }, meta()),
    (e) => e.code === 'item_not_found',
  );
  await assert.rejects(
    () => exec.act('equip', { item: 'dirt', destination: 'tail' }, meta()),
    (e) => e.code === 'invalid_params',
  );

  // eat：背包没有指定食物 / 饱食度已满
  await assert.rejects(
    () => exec.act('eat', { item: 'apple' }, meta()),
    (e) => e.code === 'item_not_found',
  );
  items.push({ name: 'bread', count: 1 });
  bot.food = 20;
  await assert.rejects(
    () => exec.act('eat', { item: 'bread' }, meta()),
    (e) => e.code === 'food_full',
  );
  bot.food = 18;

  // give_item：玩家不存在 / 超距 / 物品不足
  bot.players = {};
  await assert.rejects(
    () => exec.act('give_item', { player: 'Alex', item: 'dirt' }, meta()),
    (e) => e.code === 'player_not_found',
  );
  bot.players = { Alex: { entity: { position: { x: 10, y: 64, z: 0 } } } };
  await assert.rejects(
    () => exec.act('give_item', { player: 'Alex', item: 'dirt' }, meta()),
    (e) => e.code === 'out_of_range',
  );
  bot.players = { Alex: { entity: { position: { x: 1, y: 64, z: 0 } } } };
  await assert.rejects(
    () => exec.act('give_item', { player: 'Alex', item: 'dirt', count: 99 }, meta()),
    (e) => e.code === 'invalid_params',
  );
  await assert.rejects(
    () => exec.act('give_item', { player: 'Alex', item: 'diamond', count: 1 }, meta()),
    (e) => e.code === 'item_not_found',
  );

  // craft：station 不是工作台
  set(4, 63, 0, 'stone');
  await assert.rejects(
    () => exec.act('craft', { item: 'stick', station: { x: 4, y: 63, z: 0 } }, meta()),
    (e) => e.code === 'station_not_found',
  );

  // smelt：非熔炉 / 缺燃料
  set(2, 63, 0, 'stone');
  await assert.rejects(
    () => exec.act('smelt', { x: 2, y: 63, z: 0, item: 'iron_ore' }, meta()),
    (e) => e.code === 'invalid_support',
  );
  set(2, 63, 0, 'furnace');
  items.push({ name: 'iron_ore', count: 1 });
  await assert.rejects(
    () => exec.act('smelt', { x: 2, y: 63, z: 0, item: 'iron_ore' }, meta()),
    (e) => e.code === 'missing_fuel',
  );

  // 容器：无已打开窗口
  await assert.rejects(
    () => exec.act('container_take', { window_id: 'w1', item: 'dirt', count: 1 }, meta()),
    (e) => e.code === 'no_open_window',
  );

  // 畜牧：实体不存在 / 缺剪刀
  await assert.rejects(
    () => exec.act('feed_animal', { entity_id: 1, item: 'wheat' }, meta()),
    (e) => e.code === 'target_not_found',
  );
  bot.entities = { 5: { id: 5, name: 'sheep', type: 'mob', position: { x: 1, y: 64, z: 0 } } };
  await assert.rejects(
    () => exec.act('shear', { entity_id: 5 }, meta()),
    (e) => e.code === 'no_tool',
  );

  // interact：越权直接拒绝
  await assert.rejects(
    () => exec.act('interact', { x: 1, y: 64, z: 0 }, meta({}, null)),
    (e) => e.code === 'out_of_scope',
  );

  assert.equal(calls.filter((c) => ['dig', 'place', 'interact', 'equip', 'toss'].includes(c[0])).length, 0);
});

test('迁移后的写后谓词：equip/toss 未落到真实状态报 verification_failed；plant 记录写前日志', async () => {
  const { exec, session, items } = makeHarness();

  session.equip = async (item, destination) => ({
    equipped: { name: 'other', destination },
    inventory: { items: items.map((it) => ({ ...it })) },
  });
  const eq = await exec.act('equip', { item: 'dirt' }, meta());
  assert.equal(eq.ok, false);
  assert.equal(eq.reason, 'verification_failed');

  session.toss = async (item, count) => ({ tossed: { name: item, count } });
  await assert.rejects(
    () => exec.act('toss', { item: 'dirt', count: 1 }, meta({}, { ...SCOPE, allow_discard: true })),
    (e) => e.code === 'verification_failed',
  );

  const h = makeHarness();
  h.set(0, 63, 0, 'farmland');
  h.set(0, 64, 0, 'air');
  h.items.push({ name: 'wheat_seeds', count: 2 });
  h.session.equip = async (item) => {
    h.bot.heldItem = { name: item, count: 1 };
    return { equipped: { name: item, destination: 'hand' } };
  };
  h.bot.placeBlock = async (ref, face) => {
    const pos = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z };
    h.set(pos.x, pos.y, pos.z, 'wheat');
    const stack = h.items.find((it) => it.name === 'wheat_seeds');
    if (stack) stack.count -= 1;
  };
  journal.clear('plant-log');
  const planted = await h.exec.act(
    'plant',
    { x: 0, y: 64, z: 0, item: 'wheat_seeds' },
    meta({ run_id: 'plant-log', task: 'farm.harvest' }),
  );
  assert.equal(planted.ok, true);
  assert.equal(planted.reason, null);
  const entries = journal.list('plant-log');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].before, 'air');
  assert.equal(entries[0].after, 'wheat');
  assert.equal(entries[0].capability, 'plant');
  journal.clear('plant-log');
});
