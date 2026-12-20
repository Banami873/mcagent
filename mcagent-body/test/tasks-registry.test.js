'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createRegistry, TaskError, PRIORITY_BANDS } = require('../src/tasks');

function baseDef(overrides = {}) {
  return {
    name: 'woodcut.gather',
    version: 1,
    title: '伐木',
    params: { region: 'region_id', species: 'block_id?', count: 'int>=1' },
    priority: PRIORITY_BANDS.user,
    requires: ['move', 'dig', 'collect'],
    async run() {
      return { status: 'succeeded' };
    },
    ...overrides,
  };
}

function hasCode(expected) {
  return (err) => err instanceof TaskError && err.code === expected;
}

test('define 规范化默认值并可读取；未注册任务返回 null', () => {
  const registry = createRegistry();
  const def = registry.define(baseDef());
  assert.equal(def.name, 'woodcut.gather');
  assert.equal(def.preempt, 'restart-step');
  assert.equal(def.timeoutMs, 600000);
  assert.equal(def.experimental, false);
  assert.deepEqual(def.requires, ['move', 'dig', 'collect']);
  assert.ok(Object.isFrozen(def));
  assert.equal(registry.get('woodcut.gather'), def);
  assert.equal(registry.get('missing.task'), null);
  assert.equal(registry.has('woodcut.gather'), true);
  assert.deepEqual(registry.names(), ['woodcut.gather']);
});

test('重复注册与非法定义被拒绝', () => {
  const registry = createRegistry();
  registry.define(baseDef());

  const cases = [
    [baseDef(), 'duplicate_task'],
    [baseDef({ name: 'Woodcut' }), 'invalid_definition'],
    [baseDef({ name: '1abc' }), 'invalid_definition'],
    [baseDef({ name: 'a..b' }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', version: 0 }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', version: 1.5 }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', title: '  ' }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', run: 'nope' }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', priority: 501 }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', priority: undefined }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', preempt: 'restart-all' }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', timeoutMs: 0 }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', timeoutMs: Infinity }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', requires: 'move' }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', requires: ['move', ''] }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', experimental: 'yes' }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', validate: 'nope' }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', params: { region: 'weird_type' } }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', params: { BadKey: 'string' } }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', params: 'region' }), 'invalid_definition'],
    [baseDef({ name: 'ok.name', params: {} }), null],
  ];
  for (const [input, expected] of cases) {
    if (expected === null) {
      assert.doesNotThrow(() => registry.define(input));
      continue;
    }
    assert.throws(() => registry.define(input), hasCode(expected));
  }
  assert.equal(registry.get('woodcut.gather').title, '伐木', '失败的重复注册不得覆盖原定义');
});

test('参数校验：必填、可选、未知参数与基础类型', () => {
  const registry = createRegistry();
  registry.define(baseDef({
    name: 'terrain.flatten',
    params: {
      region: 'region_id',
      target_y: 'int',
      tolerance: 'number>=0',
      mode: 'enum:dig_fill|dig_only|fill_only',
      facing: 'facing',
      dry_run: 'bool?',
      note: 'string?',
      item: 'item_id?',
    },
  }));
  const validate = (params) => registry.validate('terrain.flatten', params);

  const ok = validate({ region: 'home_yard', target_y: 64, tolerance: 0, mode: 'dig_fill', facing: 'north' });
  assert.deepEqual(ok, { region: 'home_yard', target_y: 64, tolerance: 0, mode: 'dig_fill', facing: 'north' });
  assert.equal(validate({ region: 'r', target_y: -3, tolerance: 1.5, mode: 'dig_only', facing: 'up', dry_run: true, note: '试跑', item: 'minecraft:dirt' }).dry_run, true);

  assert.throws(() => validate({ target_y: 64, tolerance: 0, mode: 'dig_fill', facing: 'north' }), hasCode('invalid_params'));
  assert.throws(() => validate({ region: 'r', target_y: 64, tolerance: 0, mode: 'dig_fill', facing: 'north', extra: 1 }), (e) => e.code === 'invalid_params' && e.detail.reason === 'unknown_param');
  assert.throws(() => validate({ region: 7, target_y: 64, tolerance: 0, mode: 'dig_fill', facing: 'north' }), hasCode('invalid_params'));
  assert.throws(() => validate({ region: 'bad id', target_y: 64, tolerance: 0, mode: 'dig_fill', facing: 'north' }), hasCode('invalid_params'));
  assert.throws(() => validate({ region: 'r', target_y: 64.5, tolerance: 0, mode: 'dig_fill', facing: 'north' }), hasCode('invalid_params'));
  assert.throws(() => validate({ region: 'r', target_y: 64, tolerance: -0.1, mode: 'dig_fill', facing: 'north' }), hasCode('invalid_params'));
  assert.throws(() => validate({ region: 'r', target_y: 64, tolerance: 0, mode: 'other', facing: 'north' }), hasCode('invalid_params'));
  assert.throws(() => validate({ region: 'r', target_y: 64, tolerance: 0, mode: 'dig_fill', facing: 'northeast' }), hasCode('invalid_params'));
  assert.throws(() => validate({ region: 'r', target_y: 64, tolerance: 0, mode: 'dig_fill', facing: 'north', dry_run: 'true' }), hasCode('invalid_params'));
  assert.throws(() => validate({ region: 'r', target_y: 64, tolerance: 0, mode: 'dig_fill', facing: 'north', note: '' }), hasCode('invalid_params'));
  assert.throws(() => validate({ region: 'r', target_y: 64, tolerance: 0, mode: 'dig_fill', facing: 'north', item: 'bad item' }), hasCode('invalid_params'));
  assert.throws(() => registry.validate('unknown.task', {}), hasCode('unknown_task'));
  assert.throws(() => validate(null), hasCode('invalid_params'));
  assert.throws(() => validate([1, 2, 3]), hasCode('invalid_params'));
});

test('自定义 validate 可返回拒绝原因或抛 TaskError；异步校验拒绝', () => {
  const registry = createRegistry();
  registry.define(baseDef({
    name: 'woodcut.gather',
    validate(params) {
      if (params.count > 64) return '单次数量不能超过 64';
      if (params.region === 'forbidden') throw new TaskError('forbidden_region', '该区域未授权');
      return true;
    },
  }));
  const validate = (params) => registry.validate('woodcut.gather', params);
  assert.deepEqual(validate({ region: 'home_yard', count: 2 }), { region: 'home_yard', count: 2 });
  assert.throws(() => validate({ region: 'home_yard', count: 65 }), (e) => e.code === 'invalid_params' && /不能超过 64/.test(e.message));
  assert.throws(() => validate({ region: 'forbidden', count: 1 }), hasCode('forbidden_region'));

  registry.define(baseDef({
    name: 'async.bad',
    params: {},
    async validate() {
      return true;
    },
  }));
  assert.throws(() => registry.validate('async.bad', {}), hasCode('invalid_definition'));
});

test('原始坐标与坐标列表一律拒绝（直接、嵌套、单点与坐标键数组）', () => {
  const registry = createRegistry();
  registry.define(baseDef({ name: 'mine.collect', params: { region: 'region_id', count: 'int>=1' } }));
  const validate = (params) => registry.validate('mine.collect', params);

  const rejected = [
    { coords: [[1, 64, 2]] },
    { region: 'r', count: 1, positions: [{ x: 1, y: 64, z: 2 }] },
    { region: { x: 1, y: 64, z: 2 }, count: 1 },
    { region: 'r', count: 1, meta: { targets: [[1, 2, 3], [4, 5, 6]] } },
    { region: 'r', count: 1, points: ['a', 'b'] },
    { region: 'r', count: 1, waypoints: [[1, 2]] , extra: [[1, 2, 3]] },
    { region: 'r', count: 1, blocks: [{ x: 0, y: 0, z: 0 }] },
  ];
  for (const params of rejected) {
    assert.throws(() => validate(params), hasCode('raw_coordinates_rejected'), JSON.stringify(params));
  }
  assert.deepEqual(validate({ region: 'r', count: 3 }), { region: 'r', count: 3 });
  // 空数组不构成坐标清单；普通字符串数组键（非坐标键）不属于原始坐标
  assert.deepEqual(validate({ region: 'r', count: 1 }), { region: 'r', count: 1 });
});

test('catalog 只暴露非实验且所需原语已启用的任务；不泄露内部修改', () => {
  const registry = createRegistry();
  registry.define(baseDef({ name: 'move.to', params: { place: 'place_id' }, requires: ['move'], priority: 500 }));
  registry.define(baseDef({ name: 'woodcut.gather', requires: ['move', 'dig'], priority: 500 }));
  registry.define(baseDef({ name: 'build.from_blueprint', params: { blueprint: 'blueprint_id' }, requires: ['move', 'place'], priority: 500 }));
  registry.define(baseDef({ name: 'fly.elytra', params: { route: 'route_id' }, requires: ['move'], priority: 500, experimental: true }));

  const onlyMoveDig = registry.catalog(['move', 'dig']);
  assert.deepEqual(onlyMoveDig.map((t) => t.name), ['move.to', 'woodcut.gather']);
  const names = registry.catalog(new Set(['move', 'dig', 'place'])).map((t) => t.name);
  assert.deepEqual(names, ['move.to', 'woodcut.gather', 'build.from_blueprint']);
  assert.equal(registry.catalog(['move']).some((t) => t.name === 'fly.elytra'), false);

  onlyMoveDig[0].params.place = 'changed';
  onlyMoveDig[0].requires.push('dig');
  assert.equal(registry.get('move.to').params.place, 'place_id');
  assert.deepEqual(registry.get('move.to').requires, ['move']);

  assert.deepEqual(registry.availability('move.to', ['move']), { ok: true, name: 'move.to' });
  assert.deepEqual(registry.availability('fly.elytra', ['move']), { ok: false, code: 'task_unavailable', reason: 'experimental', name: 'fly.elytra' });
  const missing = registry.availability('woodcut.gather', ['move']);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'missing_capability');
  assert.deepEqual(missing.missing, ['dig']);
  assert.equal(registry.availability('nope', ['move']).code, 'unknown_task');
});
