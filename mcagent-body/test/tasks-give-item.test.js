'use strict';

// 交付任务 item.give 与 give_item 原子能力的定向测试：
// 注册与目录可见性、参数校验、授权区域、玩家不可见/超出距离/物品不足/写后核对，
// 以及任务靠近玩家后交付成功、阻塞与失败收口。

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');
const {
  createCapabilityExecutor,
  NEW_CAPABILITIES,
  ALL_CAPABILITIES,
  DEFAULT_ENABLED_CAPABILITIES,
} = require('../src/capabilities');
const { validateGive, MAX_GIVE_COUNT } = require('../src/tasks/builtins/give');

const CAPS = ['move', 'give_item', 'inventory'];
const REGION = { id: 'yard', min: { x: -5, y: 63, z: -5 }, max: { x: 12, y: 67, z: 5 } };
const SCOPE = { regions: [REGION] };
const PLAYER = 'Mono_probe_pal';

function createWorld(options = {}) {
  const calls = [];
  const stacks = [{ name: 'dirt', count: options.dirt === undefined ? 5 : options.dirt }];
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    players: {
      [PLAYER]: { entity: { position: { x: 2, y: 64, z: 0 } } },
    },
    inventory: {
      items: () => stacks.filter((it) => it.count > 0).map((it) => ({ ...it })),
    },
    async lookAt(p, force) {
      calls.push(['lookAt', p.x, p.y, p.z, force]);
    },
  };
  const world = {
    calls,
    bot,
    stacks,
    noOpToss: false,
    onMove: null,
    playerEntity: bot.players[PLAYER].entity,
    invCount(name) {
      return stacks.filter((it) => it.name === name).reduce((sum, it) => sum + it.count, 0);
    },
  };
  const session = {
    bot,
    state: 'connected',
    calls,
    inventory() {
      const items = stacks.filter((it) => it.count > 0).map((it) => ({ name: it.name, count: it.count }));
      return { items, total_count: items.reduce((sum, it) => sum + it.count, 0), food: 20, health: 20 };
    },
    status() {
      const p = bot.entity.position;
      return {
        state: 'connected',
        connected: true,
        dead: false,
        self: { x: p.x, y: p.y, z: p.z, health: 20, food: 20 },
      };
    },
    async move(opts) {
      calls.push(['move', { ...opts }]);
      if (typeof world.onMove === 'function') world.onMove(opts);
      bot.entity.position = { x: opts.x, y: opts.y, z: opts.z };
      return { result: 'arrived', request_id: opts.request_id || null };
    },
    async toss(item, count) {
      calls.push(['toss', item, count]);
      if (world.noOpToss) return { tossed: { name: item, count }, inventory: { items: bot.inventory.items() } };
      const stack = stacks.find((it) => it.name === item && it.count > 0);
      if (!stack) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
      if (count > stack.count) throw Object.assign(new Error('invalid_count'), { code: 'invalid_count' });
      stack.count -= count;
      return { tossed: { name: item, count }, inventory: { items: bot.inventory.items() } };
    },
    stop() {
      calls.push(['stop']);
      return { stopped: true };
    },
  };
  return { world, bot, session, stacks, calls };
}

function transport(world, caps = CAPS) {
  return createTaskRuntime({ session: world.session, capabilities: new Set(caps), settleMs: 5 });
}

test('item.give 注册、目录可见性与缺能力隐藏；give_item 默认关闭', () => {
  const w = createWorld();
  const runtime = transport(w);
  const names = runtime.kernel.catalog().map((t) => t.name);
  assert.ok(names.includes('item.give'));
  const def = runtime.registry.get('item.give');
  assert.equal(def.version, 1);
  assert.equal(def.priority, 500);
  assert.equal(def.preempt, 'restart-step');
  assert.deepEqual([...def.requires].sort(), ['give_item', 'inventory', 'move']);
  assert.deepEqual(Object.keys(def.params), ['player', 'item', 'count', 'region']);

  const partial = transport(w, CAPS.filter((c) => c !== 'give_item'));
  assert.ok(!partial.kernel.catalog().some((t) => t.name === 'item.give'));

  assert.ok(NEW_CAPABILITIES.includes('give_item'));
  assert.ok(ALL_CAPABILITIES.includes('give_item'));
  assert.ok(!DEFAULT_ENABLED_CAPABILITIES.includes('give_item'));
  assert.equal(MAX_GIVE_COUNT, 64);
});

test('item.give 参数校验拒绝非法玩家名、物品名、超界数量与原始坐标列表', async () => {
  const w = createWorld();
  const runtime = transport(w);
  const submit = (runId, params) => runtime.kernel.submit({
    run_id: runId, task: 'item.give', params, scope: SCOPE,
  });

  await assert.rejects(() => submit('p1', { item: 'dirt' }), (e) => e.code === 'invalid_params');
  await assert.rejects(() => submit('p2', { player: 'bad name', item: 'dirt' }), (e) => e.code === 'invalid_params');
  await assert.rejects(() => submit('p3', { player: PLAYER, item: 'Dirt' }), (e) => e.code === 'invalid_params');
  await assert.rejects(() => submit('p4', { player: PLAYER, item: 'dirt', count: 0 }), (e) => e.code === 'invalid_params');
  await assert.rejects(() => submit('p5', { player: PLAYER, item: 'dirt', count: 65 }), (e) => e.code === 'invalid_params');
  await assert.rejects(
    () => submit('p6', { player: PLAYER, item: 'dirt', coords: [[1, 64, 0]] }),
    (e) => e.code === 'raw_coordinates_rejected',
  );

  assert.throws(() => validateGive({ player: '', item: 'dirt' }), (e) => e.code === 'invalid_params');
  assert.throws(() => validateGive({ player: PLAYER, item: 'bad name' }), (e) => e.code === 'invalid_params');
  assert.throws(() => validateGive({ player: PLAYER, item: 'dirt', count: 65 }), (e) => e.code === 'invalid_params');
  assert.doesNotThrow(() => validateGive({ player: PLAYER, item: 'dirt', count: 64 }));
});

test('give_item 能力：玩家不可见、超出距离、物品不足、授权区域与写后核对', async () => {
  const w = createWorld();
  const exec = createCapabilityExecutor({ session: w.session });
  const meta = (signal, scope = SCOPE) => ({ signal, scope, run_id: 'g1' });

  await assert.rejects(
    () => exec.act('give_item', { player: 'ghost', item: 'dirt' }, meta()),
    (e) => e.code === 'player_not_found',
  );
  await assert.rejects(
    () => exec.act('give_item', { player: PLAYER, item: 'dirt', count: 65 }, meta()),
    (e) => e.code === 'invalid_params',
  );
  await assert.rejects(
    () => exec.act('give_item', { player: PLAYER, item: 'dirt', count: 6 }, meta()),
    (e) => e.code === 'item_not_found',
  );
  await assert.rejects(
    () => exec.act('give_item', { player: PLAYER, item: 'dirt', region: 'ghost' }, meta()),
    (e) => e.code === 'region_not_authorized',
  );

  // 玩家在区域外：即使距离很近也拒绝
  w.world.playerEntity.position = { x: 2, y: 64, z: 0 };
  const narrow = {
    regions: [{ id: 'yard', min: { x: -5, y: 63, z: -5 }, max: { x: 1, y: 67, z: 5 } }],
  };
  await assert.rejects(
    () => exec.act('give_item', { player: PLAYER, item: 'dirt', region: 'yard' }, meta(undefined, narrow)),
    (e) => e.code === 'out_of_scope',
  );

  // 玩家超出可交付距离：错误里带当前位置供任务靠近
  w.world.playerEntity.position = { x: 10, y: 64, z: 0 };
  await assert.rejects(
    () => exec.act('give_item', { player: PLAYER, item: 'dirt' }, meta()),
    (e) => e.code === 'out_of_range' && e.detail.position.x === 10 && e.detail.distance === 10,
  );

  // 回到可交付距离：默认数量 1，面向玩家丢出并核对背包减少
  w.world.playerEntity.position = { x: 2, y: 64, z: 0 };
  const ok = await exec.act('give_item', { player: PLAYER, item: 'dirt' }, meta());
  assert.equal(ok.ok, true);
  assert.equal('verified' in ok.state, false);
  assert.deepEqual(ok.state.tossed, { name: 'dirt', count: 1 });
  assert.equal(ok.state.player.name, PLAYER);
  assert.equal(w.world.invCount('dirt'), 4);
  assert.ok(w.calls.some((c) => c[0] === 'lookAt' && c[1] === 2 && c[4] === true));
  assert.ok(w.calls.some((c) => c[0] === 'toss' && c[1] === 'dirt' && c[2] === 1));

  // 授权区域内可交付
  const scoped = await exec.act('give_item', { player: PLAYER, item: 'dirt', count: 2, region: 'yard' }, meta());
  assert.equal(scoped.ok, true);
  assert.equal(w.world.invCount('dirt'), 2);

  // 上游丢出未生效：能力回读背包数量不符报 verification_failed
  w.world.noOpToss = true;
  await assert.rejects(
    () => exec.act('give_item', { player: PLAYER, item: 'dirt', count: 1 }, meta()),
    (e) => e.code === 'verification_failed',
  );
});

test('item.give 成功路径：玩家在可交付距离内直接丢出并回读背包', async () => {
  const w = createWorld();
  const runtime = transport(w);
  const res = await runtime.kernel.submit({
    run_id: 'g1', task: 'item.give', params: { player: PLAYER, item: 'dirt', count: 2 }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.verified, true);
  assert.equal(res.data.player, PLAYER);
  assert.equal(res.data.before, 5);
  assert.equal(res.data.after, 3);
  assert.equal(res.data.inventory_delta, -2);
  assert.equal(res.data.recipient.name, PLAYER);
  assert.equal(res.progress.step, 'given');
  assert.equal(w.world.invCount('dirt'), 3);
  assert.equal(w.calls.filter((c) => c[0] === 'move').length, 0);
  assert.ok(w.calls.some((c) => c[0] === 'toss' && c[1] === 'dirt' && c[2] === 2));
});

test('item.give 玩家较远时先靠近再交付，并核对移动目标为玩家位置', async () => {
  const w = createWorld();
  w.world.playerEntity.position = { x: 8, y: 64, z: 0 };
  const runtime = transport(w);
  const res = await runtime.kernel.submit({
    run_id: 'g2', task: 'item.give', params: { player: PLAYER, item: 'dirt', count: 1 }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(w.world.invCount('dirt'), 4);
  const moveCall = w.calls.find((c) => c[0] === 'move');
  assert.ok(moveCall);
  assert.equal(moveCall[1].x, 8);
  assert.equal(moveCall[1].y, 64);
  assert.equal(moveCall[1].z, 0);
  assert.equal(moveCall[1].range, 2);
  const moveIndex = w.calls.findIndex((c) => c[0] === 'move');
  const tossIndex = w.calls.findIndex((c) => c[0] === 'toss');
  assert.ok(moveIndex < tossIndex, '应先靠近再丢出');
});

test('item.give 阻塞与失败：物品不足、玩家消失、未授权区域、区域外玩家与核对失败', async () => {
  // 物品不足：不丢出
  const lack = createWorld({ dirt: 1 });
  const rtLack = transport(lack);
  const resLack = await rtLack.kernel.submit({
    run_id: 'b1', task: 'item.give', params: { player: PLAYER, item: 'dirt', count: 2 }, scope: SCOPE,
  });
  assert.equal(resLack.status, 'blocked');
  assert.equal(resLack.reason, 'missing_materials');
  assert.equal(resLack.data.found, 1);
  assert.equal(lack.calls.filter((c) => c[0] === 'toss').length, 0);

  // 玩家不可见
  const gone = createWorld();
  gone.bot.players[PLAYER].entity = null;
  const rtGone = transport(gone);
  const resGone = await rtGone.kernel.submit({
    run_id: 'b2', task: 'item.give', params: { player: PLAYER, item: 'dirt' }, scope: SCOPE,
  });
  assert.equal(resGone.status, 'blocked');
  assert.equal(resGone.reason, 'player_not_found');

  // 未授权区域：不移动不丢出
  const ghost = createWorld();
  const rtGhost = transport(ghost);
  const resGhost = await rtGhost.kernel.submit({
    run_id: 'b3', task: 'item.give', params: { player: PLAYER, item: 'dirt', region: 'ghost' }, scope: SCOPE,
  });
  assert.equal(resGhost.status, 'blocked');
  assert.equal(resGhost.reason, 'region_not_authorized');
  assert.equal(ghost.calls.filter((c) => c[0] === 'move' || c[0] === 'toss').length, 0);

  // 玩家在授权区域外
  const outside = createWorld();
  outside.world.playerEntity.position = { x: 2, y: 64, z: 9 };
  const rtOutside = transport(outside);
  const resOutside = await rtOutside.kernel.submit({
    run_id: 'b4', task: 'item.give', params: { player: PLAYER, item: 'dirt', region: 'yard' }, scope: SCOPE,
  });
  assert.equal(resOutside.status, 'blocked');
  assert.equal(resOutside.reason, 'out_of_scope');

  // 靠近后玩家消失：blocked player_not_found，不丢出
  const vanish = createWorld();
  vanish.world.playerEntity.position = { x: 8, y: 64, z: 0 };
  vanish.world.onMove = () => { vanish.bot.players[PLAYER].entity = null; };
  const rtVanish = transport(vanish);
  const resVanish = await rtVanish.kernel.submit({
    run_id: 'b5', task: 'item.give', params: { player: PLAYER, item: 'dirt' }, scope: SCOPE,
  });
  assert.equal(resVanish.status, 'blocked');
  assert.equal(resVanish.reason, 'player_not_found');
  assert.equal(vanish.calls.filter((c) => c[0] === 'toss').length, 0);

  // 丢出未生效：failed verification_failed
  const noop = createWorld();
  noop.world.noOpToss = true;
  const rtNoop = transport(noop);
  const resNoop = await rtNoop.kernel.submit({
    run_id: 'b6', task: 'item.give', params: { player: PLAYER, item: 'dirt' }, scope: SCOPE,
  });
  assert.equal(resNoop.status, 'failed');
  assert.equal(resNoop.reason, 'verification_failed');
});
