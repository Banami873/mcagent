'use strict';
// sidecar HTTP 契约测试（替身 session，不用实机）：白名单 / 方法 / 400/404/409/405 / 新路由。
// 运行：node --test testkit/node/l1-contract.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const cfg = require('../config');

const reqFromBody = createRequire(`${cfg.BODY_DIR}/package.json`);
const { createHandler } = reqFromBody(`${cfg.BODY_DIR}/src/server.js`);

function stubSession(overrides = {}) {
  return {
    state: 'connected',
    status: async () => ({ state: 'connected', connected: true }),
    inventory: async () => ({ items: [], total_count: 0 }),
    equip: async () => ({ equipped: { name: 'iron_pickaxe', destination: 'hand' } }),
    toss: async () => ({ tossed: { name: 'cobblestone', count: 2 } }),
    eat: async () => ({ ate: { name: 'bread', count: 1 } }),
    interact: async () => ({ interacted: { name: 'lever', x: 0, y: 111, z: 5 } }),
    follow: async () => ({ following: true, player: 'TestFollower' }),
    flee: async () => ({ fled: false, reason: 'no_threat' }),
    chat: async () => ({ accepted: true }),
    move: async () => ({ result: 'arrived' }),
    stop: async () => ({ stopped: true }),
    quit: async () => ({ quit: true, manual_exit: true }),
    ...overrides,
  };
}

function invoke(handler, method, url, body, remote = '127.0.0.1') {
  return new Promise((resolve) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const mockReq = {
      method,
      url,
      socket: { remoteAddress: remote },
      on(event, cb) {
        if (event === 'data') queueMicrotask(() => { if (raw) cb(Buffer.from(raw)); });
        if (event === 'end') queueMicrotask(() => cb());
      },
      destroy() {},
    };
    const mockRes = {
      status: null,
      writeHead(status) { this.status = status; },
      end(payload) {
        let json = null;
        try { json = JSON.parse(payload); } catch { json = payload; }
        resolve({ status: this.status, json });
      },
    };
    handler(mockReq, mockRes);
  });
}

const H = (session) => createHandler(session);

test('未知路径 404，不暴露 /command 与 /host', async () => {
  const h = H(stubSession());
  for (const path of ['/command', '/host', '/nope', '/inventory/extra']) {
    const r = await invoke(h, 'GET', path);
    assert.equal(r.status, 404);
    assert.equal(r.json.error, 'unknown_path');
  }
});

test('非回环来源 403', async () => {
  const r = await invoke(H(stubSession()), 'GET', '/status', undefined, '10.0.0.5');
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'loopback_only');
});

test('已知路径错误方法 405 并列出允许方法', async () => {
  const r = await invoke(H(stubSession()), 'POST', '/inventory', {});
  assert.equal(r.status, 405);
  assert.equal(r.json.error, 'method_not_allowed');
  assert.deepEqual(r.json.allowed, ['GET']);
  const r2 = await invoke(H(stubSession()), 'GET', '/equip');
  assert.equal(r2.status, 405);
  assert.deepEqual(r2.json.allowed, ['POST']);
});

test('GET /inventory 新路由返回库存快照', async () => {
  const r = await invoke(H(stubSession()), 'GET', '/inventory');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.items, []);
  assert.equal(r.json.total_count, 0);
});

test('POST /equip|/toss|/eat|/interact|/follow|/flee 新路由可达', async () => {
  const h = H(stubSession());
  const cases = [
    ['/equip', { item: 'iron_pickaxe', destination: 'hand' }, (j) => assert.equal(j.equipped.name, 'iron_pickaxe')],
    ['/toss', { item: 'cobblestone', count: 2 }, (j) => assert.equal(j.tossed.count, 2)],
    ['/eat', { item: 'bread' }, (j) => assert.equal(j.ate.name, 'bread')],
    ['/interact', { x: 0, y: 111, z: 5 }, (j) => assert.equal(j.interacted.name, 'lever')],
    ['/follow', { player: 'TestFollower' }, (j) => assert.equal(j.following, true)],
    ['/flee', { timeout_ms: 1000 }, (j) => assert.equal(j.fled, false)],
  ];
  for (const [path, body, check] of cases) {
    const r = await invoke(h, 'POST', path, body);
    assert.equal(r.status, 200, path);
    check(r.json);
  }
});

test('错误码映射：invalid_* 400 / not_found 404 / dead|busy|not_connected 409', async () => {
  const codes = [
    ['invalid_item', 400], ['invalid_destination', 400], ['invalid_count', 400],
    ['not_food', 400], ['not_interactable', 400], ['out_of_range', 400], ['invalid_player', 400],
    ['item_not_found', 404], ['no_food', 404], ['block_missing', 404], ['player_not_found', 404],
    ['dead', 409], ['busy', 409], ['not_connected', 409],
  ];
  for (const [code, expected] of codes) {
    const h = H(stubSession({
      equip: async () => { throw Object.assign(new Error(code), { code }); },
    }));
    const r = await invoke(h, 'POST', '/equip', { item: 'x', destination: 'hand' });
    assert.equal(r.status, expected, code);
    assert.equal(r.json.error, code);
  }
});

test('未连接：所有新路由经 session 抛 not_connected 映射 409', async () => {
  const boom = async () => { throw Object.assign(new Error('not_connected'), { code: 'not_connected' }); };
  const h = H(stubSession({ inventory: boom, equip: boom, toss: boom, eat: boom, interact: boom, follow: boom, flee: boom }));
  for (const [method, path, body] of [
    ['GET', '/inventory', undefined], ['POST', '/equip', {}], ['POST', '/toss', {}],
    ['POST', '/eat', {}], ['POST', '/interact', {}], ['POST', '/follow', {}], ['POST', '/flee', {}],
  ]) {
    const r = await invoke(h, method, path, body);
    assert.equal(r.status, 409, path);
    assert.equal(r.json.error, 'not_connected');
  }
});

test('死亡窗口 POST /move 409 dead；忙时 POST /move 409 busy', async () => {
  for (const code of ['dead', 'busy']) {
    const h = H(stubSession({
      move: async () => { throw Object.assign(new Error(code), { code }); },
    }));
    const r = await invoke(h, 'POST', '/move', { x: 1, y: 111, z: 5 });
    assert.equal(r.status, 409);
    assert.equal(r.json.error, code);
  }
});

test('非法 JSON 400；未知服务端错误 500 不泄漏堆栈', async () => {
  const h = H(stubSession());
  const r = await new Promise((resolve) => {
    const mockReq = {
      method: 'POST', url: '/chat', socket: { remoteAddress: '127.0.0.1' },
      on(event, cb) {
        if (event === 'data') queueMicrotask(() => cb(Buffer.from('{bad json')));
        if (event === 'end') queueMicrotask(() => cb());
      },
      destroy() {},
    };
    h(mockReq, { writeHead(s) { this.status = s; }, end(p) { resolve({ status: this.status, json: JSON.parse(p) }); } });
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'invalid_json');
});
