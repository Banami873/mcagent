'use strict';
// L2 实机批量冒烟（隔离测试服 127.0.0.1:25575 / 控制台回环 25576 / sidecar 8765）。
// 一次 node 进程顺序跑完全部用例，每条服务端结果用控制台 data get 核对，逐条写 JSONL。
// 字段：case/action/params/scope/http_status/response/reason/server_verify/result/notes。
// 约束：不重试超过 1 次（本脚本全程 0 重试）；失败只记录请求/响应/服务端证据；
//       say 仅开始/结束各一条；只操作 Mono_official，绝不 tp/攻击/影响 Banami873。
//
// 运行： node E:/mcagent/testkit/cases/l2.js
const fs = require('node:fs');
const path = require('node:path');
const cfg = require('../config');
const {
  log, sleep, status, side, consoleCmd, tail, markLog, linesSince,
  waitFor, request, appendJsonl, nowIso,
} = require('../lib');

const OUT = path.join(cfg.REPO, 'docs/features/mono-gameplay/evidence/l2-smoke-2026-12-20/results.jsonl');
const PLAYER = 'Mono_official';
const SCOPE = { regions: [{ id: 'test_platform', min: [-10, 110, -6], max: [160, 116, 16] }] };
const TASK_SCOPE = {
  regions: [{ id: 'test_platform', min: [-10, 110, -6], max: [160, 116, 16] }],
  places: [{ id: 'sandbox', x: 6, y: 111, z: 8, range: 1 }],
};
const HOME = { x: 6, y: 111, z: 8 };          // 角色站位（沙盒内）
const T = { x: 6, y: 111, z: 7 };             // 测试方块/容器位（角色北侧一格）

const V = (ok, notes) => ({ ok: Boolean(ok), notes: notes || '' });
// 每次运行生成唯一 run_id，避免同一 sidecar 进程内重跑时 duplicate_run_id（任务其实已成功）。
const RUN_TAG = Date.now() + '_' + process.pid;

// ---------- 控制台基础工具 ----------
async function ctl(line) {
  const r = await consoleCmd(line);
  await sleep(170);
  return r;
}
async function set(x, y, z, block) { return ctl(`setblock ${x} ${y} ${z} ${block} replace`); }
async function give(item, n = 1) { return ctl(`give ${PLAYER} ${item} ${n}`); }
async function clearInv() { return ctl(`clear ${PLAYER}`); }

// 执行命令并抓取其后新增的 System chat 行，作为服务端证据。
async function capture(line) {
  const mark = await markLog();
  const r = await consoleCmd(line);
  await sleep(280);
  const added = await linesSince(mark);
  const out = added.filter((l) => /System chat/.test(l)).map((l) => l.replace(/^.*System chat: /, ''));
  return { cmd: line, http: r.status, out: out.slice(-3) };
}
function lastEntity(sv) {
  for (let i = ((sv && sv.out) || []).length - 1; i >= 0; i -= 1) {
    const m = sv.out[i].match(/entity data: (.*)$/);
    if (m) return m[1];
  }
  return null;
}
function lastBlock(sv) {
  for (let i = ((sv && sv.out) || []).length - 1; i >= 0; i -= 1) {
    const m = sv.out[i].match(/block data: (.*)$/);
    if (m) return m[1];
  }
  return null;
}
function parsePos(str) {
  const m = str && str.match(/\[\s*(-?[\d.]+)d?,\s*(-?[\d.]+)d?,\s*(-?[\d.]+)d?/);
  return m ? { x: +m[1], y: +m[2], z: +m[3] } : null;
}
function countItem(str, id) {
  if (!str) return null;
  let sum = 0;
  let found = false;
  const re = /\{[^{}]*\}/g;
  let m;
  while ((m = re.exec(str))) {
    if (new RegExp('id:\\s*"minecraft:' + id + '"').test(m[0])) {
      const c = m[0].match(/count:\s*(\d+)/);
      if (c) { sum += +c[1]; found = true; }
    }
  }
  return found ? sum : null;
}
// MC 26.3 的 `data get block <pos>` 对普通方块返回 "not a block entity"，无法读方块状态。
// 改用 execute if block <pos> <state> run data get entity <player> Health：
// 匹配则捕获到 Health 行，不匹配则无输出；has 布尔值即核对结果。
async function captureBlockState(x, y, z, state) {
  return capture(`execute if block ${x} ${y} ${z} ${state} run data get entity ${PLAYER} Health`);
}
const blockStateHas = (sv) => Array.isArray(sv && sv.out) && sv.out.some((l) => /entity data:/.test(l));
const dist = (a, b) => (a && b ? Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2) : null);

// 统一调用 L2 动作
function runAction(action, params, extra = {}) {
  const body = { action, params, scope: SCOPE, ...extra };
  return request('POST', cfg.SIDE + '/l2/run', body, 9000);
}

async function waitTask(runId, timeoutMs = 9000) {
  return waitFor(async () => {
    const r = await side('GET', '/tasks/status', undefined, 3000);
    const runs = r.json && Array.isArray(r.json.runs) ? r.json.runs : [];
    const e = runs.find((x) => x.run_id === runId && x.result_status);
    return e || null;
  }, timeoutMs, 'task ' + runId, 200);
}

// ---------- 用例定义 ----------
function cases() {
  const list = [];
  const add = (c) => { list.push(c); return c; };

  // 1) observe
  add({
    case: 'observe_basic', group: 'observe', action: 'observe',
    params: { radius: 8 }, scope: SCOPE,
    verify: async () => capture('data get entity ' + PLAYER + ' Pos'),
    expect: (res, sv) => {
      const d = res.json && res.json.data;
      const pos = parsePos(lastEntity(sv));
      const self = d && d.status && d.status.self;
      const ok = res.status === 200 && res.json.ok === true
        && self && Number.isFinite(self.x)
        && Array.isArray(d.entities) && d.inventory && Array.isArray(d.inventory.items)
        && pos && dist(self, pos) !== null && dist(self, pos) < 1.5;
      return V(ok, `ok=${res.json && res.json.ok}；self=${JSON.stringify(self)}；NBT Pos=${JSON.stringify(pos)}；实体数=${d && d.entities && d.entities.length}`);
    },
  });

  // 2) go_to：两点成功、越界、不可达、超时
  add({
    case: 'go_to_point_a', group: 'go_to', action: 'go_to',
    params: { x: 4, y: 111, z: 8, range: 1 }, scope: SCOPE,
    verify: async () => capture('data get entity ' + PLAYER + ' Pos'),
    expect: (res, sv) => {
      const pos = parsePos(lastEntity(sv));
      const ok = res.status === 200 && res.json.ok === true && pos && dist(pos, { x: 4, y: 111, z: 8 }) <= 2.2;
      return V(ok, `ok=${res.json && res.json.ok}；到位 NBT=${JSON.stringify(pos)}（目标 4,111,8）`);
    },
  });
  add({
    case: 'go_to_point_b', group: 'go_to', action: 'go_to',
    params: { x: 9, y: 111, z: 8, range: 1 }, scope: SCOPE,
    verify: async () => capture('data get entity ' + PLAYER + ' Pos'),
    expect: (res, sv) => {
      const pos = parsePos(lastEntity(sv));
      const ok = res.status === 200 && res.json.ok === true && pos && dist(pos, { x: 9, y: 111, z: 8 }) <= 2.2;
      return V(ok, `ok=${res.json && res.json.ok}；到位 NBT=${JSON.stringify(pos)}（目标 9,111,8）`);
    },
  });
  add({
    case: 'go_to_out_of_scope', group: 'go_to', action: 'go_to',
    params: { x: 200, y: 111, z: 5, range: 1 }, scope: SCOPE,
    verify: async () => capture('data get entity ' + PLAYER + ' Pos'),
    expect: (res, sv) => {
      const pos = parsePos(lastEntity(sv));
      const ok = res.status === 200 && res.json.ok === false && res.json.reason === 'out_of_scope'
        && pos && dist(pos, { x: 200, y: 111, z: 5 }) > 50;
      return V(ok, `reason=${res.json && res.json.reason}；角色仍在 NBT=${JSON.stringify(pos)}（未越界移动）`);
    },
  });
  add({
    case: 'go_to_unreachable', group: 'go_to', action: 'go_to',
    params: { x: 6, y: 116, z: 6, range: 1 }, scope: SCOPE,
    extra: { timeout_ms: 6000 },
    verify: async () => capture('data get entity ' + PLAYER + ' Pos'),
    expect: (res, sv) => {
      const r = res.json || {};
      const pos = parsePos(lastEntity(sv));
      const ok = res.status === 200 && r.ok === false && (r.reason === 'no_path' || r.reason === 'timeout');
      return V(ok, `reason=${r.reason}（期望 no_path 或 timeout）；角色 NBT=${JSON.stringify(pos)}`);
    },
  });
  add({
    case: 'go_to_timeout_stops', group: 'go_to', action: 'go_to',
    params: { x: 9, y: 111, z: 8, range: 1 }, scope: SCOPE,
    prepare: async () => { await ctl(`tp ${PLAYER} 2 111 8`); await sleep(300); },
    extra: { timeout_ms: 400 },
    verify: async () => {
      const s1 = await status();
      await sleep(1200);
      const s2 = await status();
      const nbt = await capture('data get entity ' + PLAYER + ' Pos');
      return { p1: s1.self && { x: s1.self.x, y: s1.self.y, z: s1.self.z }, p2: s2.self && { x: s2.self.x, y: s2.self.y, z: s2.self.z }, nbt, motion: s2.motion || null };
    },
    expect: (res, sv) => {
      const r = res.json || {};
      const drift = dist(sv.p1, sv.p2);
      const ok = res.status === 200 && r.ok === false && r.reason === 'timeout'
        && drift !== null && drift < 0.6;
      return V(ok, `reason=${r.reason}；超时后 1.2s 位移=${drift === null ? 'N/A' : drift.toFixed(3)} 格（<0.6 视为停止）；motion=${JSON.stringify(sv.motion)}`);
    },
  });

  // 3) dig_block / place_block
  add({
    case: 'dig_block_ok', group: 'block', action: 'dig_block',
    params: { x: T.x, y: T.y, z: T.z }, scope: SCOPE,
    prepare: async () => {
      await ctl(`tp ${PLAYER} ${HOME.x} ${HOME.y} ${HOME.z}`); await sleep(300);
      await set(T.x, T.y, T.z, 'dirt');
    },
    verify: async () => captureBlockState(T.x, T.y, T.z, 'air'),
    expect: (res, sv) => {
      const ok = res.status === 200 && res.json.ok === true && blockStateHas(sv);
      return V(ok, `ok=${res.json && res.json.ok}；execute if block ... air 命中=${blockStateHas(sv)}（期望 true）；回执 data.block.after=${res.json && res.json.data && res.json.data.block && res.json.data.block.after}`);
    },
  });
  add({
    case: 'place_block_ok', group: 'block', action: 'place_block',
    params: { x: T.x, y: T.y, z: T.z, item: 'birch_log' }, scope: SCOPE,
    prepare: async () => { await set(T.x, T.y, T.z, 'air'); await give('birch_log', 1); },
    verify: async () => captureBlockState(T.x, T.y, T.z, 'birch_log'),
    expect: (res, sv) => {
      const ok = res.status === 200 && res.json.ok === true && blockStateHas(sv);
      return V(ok, `ok=${res.json && res.json.ok}；execute if block ... birch_log 命中=${blockStateHas(sv)}（期望 true）`);
    },
  });
  add({
    case: 'place_block_occupied', group: 'block', action: 'place_block',
    params: { x: T.x, y: T.y, z: T.z, item: 'oak_planks' }, scope: SCOPE,
    prepare: async () => { await give('oak_planks', 1); },
    verify: async () => captureBlockState(T.x, T.y, T.z, 'birch_log'),
    expect: (res, sv) => {
      const ok = res.status === 200 && res.json.ok === false && res.json.reason === 'target_occupied' && blockStateHas(sv);
      return V(ok, `reason=${res.json && res.json.reason}；execute if block ... birch_log 命中=${blockStateHas(sv)}（原方块未被覆盖，期望 true）`);
    },
  });
  add({
    case: 'dig_block_out_of_scope', group: 'block', action: 'dig_block',
    params: { x: 200, y: 111, z: 5 }, scope: SCOPE,
    verify: async () => capture('data get entity ' + PLAYER + ' Pos'),
    expect: (res, sv) => {
      const pos = parsePos(lastEntity(sv));
      const ok = res.status === 200 && res.json.ok === false && res.json.reason === 'out_of_scope';
      return V(ok, `reason=${res.json && res.json.reason}；角色 NBT=${JSON.stringify(pos)}（未移动到越界点）`);
    },
  });
  add({
    case: 'dig_block_protected', group: 'block', action: 'dig_block',
    params: { x: T.x, y: T.y, z: T.z }, scope: SCOPE,
    prepare: async () => { await set(T.x, T.y, T.z, 'bedrock'); },
    verify: async () => captureBlockState(T.x, T.y, T.z, 'bedrock'),
    expect: (res, sv) => {
      const ok = res.status === 200 && res.json.ok === false && res.json.reason === 'protected_block' && blockStateHas(sv);
      return V(ok, `reason=${res.json && res.json.reason}；execute if block ... bedrock 命中=${blockStateHas(sv)}（期望 true）`);
    },
  });

  // 4) open / take / put / close
  add({
    case: 'container_open', group: 'container', action: 'open',
    params: { x: T.x, y: T.y, z: T.z }, scope: SCOPE,
    prepare: async () => {
      await set(T.x, T.y, T.z, 'air');
      await set(T.x, T.y, T.z, 'chest');
      await ctl(`data merge block ${T.x} ${T.y} ${T.z} {Items:[{Slot:0b,id:"minecraft:apple",count:2b},{Slot:1b,id:"minecraft:bread",count:3b}]}`);
    },
    verify: async () => capture(`data get block ${T.x} ${T.y} ${T.z} Items`),
    expect: (res, sv) => {
      const d = lastBlock(sv) || '';
      const items = res.json && res.json.data && res.json.data.window && res.json.data.window.items;
      const ok = res.status === 200 && res.json.ok === true && Array.isArray(items)
        && items.some((i) => i.name === 'apple') && items.some((i) => i.name === 'bread')
        && /apple/.test(d) && /bread/.test(d);
      return V(ok, `ok=${res.json && res.json.ok}；窗口=${JSON.stringify(items)}；NBT Items=${d || '(无输出)'}`);
    },
  });
  add({
    case: 'container_take_2', group: 'container', action: 'take',
    params: { item: 'apple', count: 2 }, scope: SCOPE,
    verify: async () => {
      const box = await capture(`data get block ${T.x} ${T.y} ${T.z} Items`);
      const inv = await capture('data get entity ' + PLAYER + ' Inventory');
      return { box, inv };
    },
    expect: (res, sv) => {
      const bd = lastBlock(sv.box) || '';
      const ivd = lastEntity(sv.inv) || '';
      const boxApple = countItem(bd, 'apple') ?? 0; // 箱内无 apple 项 → 视为 0
      const invApple = countItem(ivd, 'apple') ?? 0;
      const ok = res.status === 200 && res.json.ok === true && res.json.data.taken === 2
        && boxApple === 0 && invApple >= 2;
      return V(ok, `taken=${res.json && res.json.data && res.json.data.taken}；箱内 apple=${boxApple}（期望0）；背包 apple=${invApple}（期望≥2）；箱内NBT=${bd || '(无输出)'}`);
    },
  });
  add({
    case: 'container_put_1', group: 'container', action: 'put',
    params: { item: 'apple', count: 1 }, scope: SCOPE,
    // 上一步 take 2 apple 后箱内 apple=0、背包 apple=2；这里放回 1 个 apple 形成闭环。
    verify: async () => {
      const box = await capture(`data get block ${T.x} ${T.y} ${T.z} Items`);
      const inv = await capture('data get entity ' + PLAYER + ' Inventory');
      return { box, inv };
    },
    expect: (res, sv) => {
      const boxApple = countItem(lastBlock(sv.box), 'apple');
      const invApple = countItem(lastEntity(sv.inv), 'apple');
      const ok = res.status === 200 && res.json.ok === true && res.json.data.put === 1
        && boxApple === 1 && invApple === 1;
      return V(ok, `put=${res.json && res.json.data && res.json.data.put}；箱内 apple=${boxApple}（期望1）；背包 apple=${invApple}（期望1）`);
    },
  });
  add({
    case: 'container_take_missing', group: 'container', action: 'take',
    params: { item: 'diamond', count: 1 }, scope: SCOPE,
    verify: async () => capture(`data get block ${T.x} ${T.y} ${T.z} Items`),
    expect: (res, sv) => {
      const bd = lastBlock(sv) || '';
      const ok = res.status === 200 && res.json.ok === false && res.json.reason === 'target_not_found'
        && /apple|bread/.test(bd);
      return V(ok, `reason=${res.json && res.json.reason}；箱内仍有 ${bd || '(无输出)'}（未被误取）`);
    },
  });
  add({
    case: 'container_close', group: 'container', action: 'close',
    params: {}, scope: SCOPE,
    verify: async () => capture(`data get block ${T.x} ${T.y} ${T.z} Items`),
    expect: (res, sv) => {
      const bd = lastBlock(sv) || '';
      const ok = res.status === 200 && res.json.ok === true && res.json.data.closed === true && /bread/.test(bd);
      return V(ok, `closed=${res.json && res.json.data && res.json.data.closed}；箱内存留 ${bd || '(无输出)'}`);
    },
  });
  add({
    case: 'container_take_no_window', group: 'container', action: 'take',
    params: { item: 'apple', count: 1 }, scope: SCOPE,
    verify: async () => capture(`data get block ${T.x} ${T.y} ${T.z} Items`),
    expect: (res, sv) => {
      const ok = res.status === 200 && res.json.ok === false && res.json.reason === 'no_open_window';
      return V(ok, `reason=${res.json && res.json.reason}；箱内 ${lastBlock(sv) || '(无输出)'} 未被取出`);
    },
  });

  // 5) craft（顺序：先测无台/缺料，再放工作台测 station）
  add({
    case: 'craft_birch_planks_no_table', group: 'craft', action: 'craft',
    params: { item: 'birch_planks' }, scope: SCOPE,
    prepare: async () => { await clearInv(); await set(T.x, T.y, T.z, 'air'); await give('birch_log', 2); },
    verify: async () => capture('data get entity ' + PLAYER + ' Inventory'),
    expect: (res, sv) => {
      const n = countItem(lastEntity(sv), 'birch_planks');
      const ok = res.status === 200 && res.json.ok === true && res.json.data.crafted >= 1 && n >= 4;
      return V(ok, `crafted=${res.json && res.json.data && res.json.data.crafted}；背包 birch_planks=${n}（期望≥4）`);
    },
  });
  add({
    case: 'craft_stick_no_table', group: 'craft', action: 'craft',
    params: { item: 'stick' }, scope: SCOPE,
    prepare: async () => { await clearInv(); await give('oak_planks', 2); },
    verify: async () => capture('data get entity ' + PLAYER + ' Inventory'),
    expect: (res, sv) => {
      const n = countItem(lastEntity(sv), 'stick');
      const ok = res.status === 200 && res.json.ok === true && res.json.data.crafted >= 1 && n >= 4;
      return V(ok, `crafted=${res.json && res.json.data && res.json.data.crafted}；背包 stick=${n}（期望≥4）`);
    },
  });
  add({
    case: 'craft_station_required', group: 'craft', action: 'craft',
    params: { item: 'wooden_pickaxe' }, scope: SCOPE,
    prepare: async () => { await clearInv(); await set(T.x, T.y, T.z, 'air'); },
    verify: async () => captureBlockState(T.x, T.y, T.z, 'air'),
    expect: (res, sv) => {
      const ok = res.status === 200 && res.json.ok === false && res.json.reason === 'station_required';
      return V(ok, `reason=${res.json && res.json.reason}（期望 station_required，附近无工作台）；测试位 air 命中=${blockStateHas(sv)}`);
    },
  });
  add({
    case: 'craft_missing_materials', group: 'craft', action: 'craft',
    params: { item: 'birch_planks' }, scope: SCOPE,
    prepare: async () => { await clearInv(); },
    verify: async () => capture('data get entity ' + PLAYER + ' Inventory'),
    expect: (res, sv) => {
      const r = res.json || {};
      const missing = r.data && r.data.extra && r.data.extra.missing;
      const ivd = lastEntity(sv) || '';
      const ok = res.status === 200 && r.ok === false && r.reason === 'missing_materials'
        && Array.isArray(missing) && missing.length > 0 && !/birch_log/.test(ivd);
      return V(ok, `reason=${r.reason}；缺料清单=${JSON.stringify(missing)}；背包无 birch_log`);
    },
  });
  add({
    case: 'craft_crafting_table', group: 'craft', action: 'craft',
    params: { item: 'crafting_table' }, scope: SCOPE,
    prepare: async () => { await clearInv(); await give('oak_planks', 4); },
    verify: async () => capture('data get entity ' + PLAYER + ' Inventory'),
    expect: (res, sv) => {
      const n = countItem(lastEntity(sv), 'crafting_table');
      const ok = res.status === 200 && res.json.ok === true && res.json.data.crafted >= 1 && n >= 1;
      return V(ok, `crafted=${res.json && res.json.data && res.json.data.crafted}；背包 crafting_table=${n}`);
    },
  });
  add({
    case: 'craft_place_table', group: 'craft', action: 'place_block',
    params: { x: T.x, y: T.y, z: T.z, item: 'crafting_table' }, scope: SCOPE,
    prepare: async () => { /* 沿用上一例产出的工作台 */ },
    verify: async () => captureBlockState(T.x, T.y, T.z, 'crafting_table'),
    expect: (res, sv) => {
      const ok = res.status === 200 && res.json.ok === true && blockStateHas(sv);
      return V(ok, `ok=${res.json && res.json.ok}；execute if block ... crafting_table 命中=${blockStateHas(sv)}（期望 true）`);
    },
  });
  add({
    case: 'craft_with_station_pickaxe', group: 'craft', action: 'craft',
    params: { item: 'wooden_pickaxe', station: { x: T.x, y: T.y, z: T.z } }, scope: SCOPE,
    prepare: async () => { await clearInv(); await give('oak_planks', 3); await give('stick', 2); },
    verify: async () => capture('data get entity ' + PLAYER + ' Inventory'),
    expect: (res, sv) => {
      const n = countItem(lastEntity(sv), 'wooden_pickaxe');
      const ok = res.status === 200 && res.json.ok === true && res.json.data.crafted >= 1 && n >= 1;
      return V(ok, `crafted=${res.json && res.json.data && res.json.data.crafted}；背包 wooden_pickaxe=${n}`);
    },
  });
  add({
    case: 'craft_count_2', group: 'craft', action: 'craft',
    params: { item: 'birch_planks', count: 2 }, scope: SCOPE,
    prepare: async () => { await clearInv(); await give('birch_log', 2); },
    verify: async () => capture('data get entity ' + PLAYER + ' Inventory'),
    expect: (res, sv) => {
      const n = countItem(lastEntity(sv), 'birch_planks');
      const ok = res.status === 200 && res.json.ok === true && res.json.data.crafted === 2 && n >= 8;
      return V(ok, `crafted=${res.json && res.json.data && res.json.data.crafted}（期望2）；背包 birch_planks=${n}（期望≥8）`);
    },
  });

  // 6) equip
  add({
    case: 'equip_helmet_head', group: 'equip', action: 'equip',
    params: { item: 'diamond_helmet', destination: 'head' }, scope: SCOPE,
    prepare: async () => { await clearInv(); await give('diamond_helmet', 1); },
    verify: async () => capture('data get entity ' + PLAYER + ' equipment'),
    expect: (res, sv) => {
      const d = lastEntity(sv) || '';
      const ok = res.status === 200 && res.json.ok === true && /head:\s*\{[^}]*diamond_helmet/.test(d);
      return V(ok, `ok=${res.json && res.json.ok}；NBT equipment=${d || '(无输出)'}（期望 head=diamond_helmet）`);
    },
  });
  add({
    case: 'equip_axe_hand', group: 'equip', action: 'equip',
    params: { item: 'diamond_axe', destination: 'hand' }, scope: SCOPE,
    prepare: async () => { await give('diamond_axe', 1); },
    verify: async () => capture('data get entity ' + PLAYER + ' SelectedItem'),
    expect: (res, sv) => {
      const d = lastEntity(sv) || '';
      const ok = res.status === 200 && res.json.ok === true && /diamond_axe/.test(d);
      return V(ok, `ok=${res.json && res.json.ok}；NBT SelectedItem=${d || '(无输出)'}（期望 diamond_axe）`);
    },
  });
  add({
    case: 'equip_wrong_item_head', group: 'equip', action: 'equip',
    params: { item: 'cobblestone', destination: 'head' }, scope: SCOPE,
    prepare: async () => { await give('cobblestone', 1); },
    verify: async () => capture('data get entity ' + PLAYER + ' equipment'),
    expect: (res, sv) => {
      const ok = res.status === 200 && res.json.ok === false && res.json.reason === 'wrong_item';
      return V(ok, `reason=${res.json && res.json.reason}（期望 wrong_item）；NBT equipment=${lastEntity(sv) || '(无输出)'}`);
    },
  });
  add({
    case: 'equip_all_head', group: 'equip', action: 'equip',
    params: { destination: 'head' }, scope: SCOPE,
    prepare: async () => {
      await clearInv();
      await give('diamond_helmet', 1); await give('diamond_chestplate', 1);
      await give('diamond_leggings', 1); await give('diamond_boots', 1);
    },
    verify: async () => capture('data get entity ' + PLAYER + ' equipment'),
    expect: (res, sv) => {
      const d = lastEntity(sv) || '';
      const ok = res.status === 200 && res.json.ok === true && /head:\s*\{[^}]*diamond_helmet/.test(d);
      return V(ok, `ok=${res.json && res.json.ok}；via=${res.json && res.json.data && res.json.data.via}；NBT equipment=${d || '(无输出)'}（一键穿甲期望 head 有护甲）`);
    },
  });

  // 7) eat
  add({
    case: 'eat_food_full', group: 'eat', action: 'eat',
    params: { item: 'bread' }, scope: SCOPE,
    prepare: async () => { await clearInv(); await give('bread', 2); },
    verify: async () => { const s = await status(); return { food: s.self && s.self.food }; },
    expect: (res, sv) => {
      const ok = res.status === 200 && res.json.ok === false && res.json.reason === 'food_full';
      return V(ok, `reason=${res.json && res.json.reason}（期望 food_full）；sidecar food=${sv.food}`);
    },
  });
  add({
    case: 'eat_success', group: 'eat', action: 'eat',
    params: { item: 'bread' }, scope: SCOPE,
    prepare: async () => {
      await clearInv();
      // 谨慎尝试降低饱食度：仅 data merge + hunger，不改 difficulty 以免影响旁观玩家 Banami873。
      await ctl(`data merge entity ${PLAYER} {foodLevel:10,foodSaturationLevel:0}`);
      await ctl(`effect give ${PLAYER} minecraft:hunger 20 3`);
      await sleep(1200);
      await give('bread', 2);
    },
    verify: async () => {
      const sBefore = await status();
      const inv = await capture('data get entity ' + PLAYER + ' Inventory');
      return { foodBefore: sBefore.self && sBefore.self.food, inv };
    },
    expect: (res, sv) => {
      const r = res.json || {};
      const ok = res.status === 200 && r.ok === true && Number(sv.foodBefore) < 20
        && r.data && r.data.food_after > r.data.food_before;
      return V(ok, `foodBefore=${sv.foodBefore}；reason=${r.reason || 'null'}；回执 food_before/after=${r.data && r.data.food_before}/${r.data && r.data.food_after}；背包 bread=${countItem(lastEntity(sv.inv), 'bread')}。注：26.3 实测 data merge foodLevel 被服务端 tick 重置、hunger 效果无效，很可能无法构造非满饱食前提，判失败如实记录。`);
    },
    after: async () => {
      await ctl(`effect clear ${PLAYER}`);
      await ctl(`data merge entity ${PLAYER} {foodLevel:20}`);
    },
  });
  add({
    case: 'eat_item_not_found', group: 'eat', action: 'eat',
    params: { item: 'bread' }, scope: SCOPE,
    prepare: async () => { await clearInv(); },
    verify: async () => capture('data get entity ' + PLAYER + ' Inventory'),
    expect: (res, sv) => {
      const ok = res.status === 200 && res.json.ok === false && res.json.reason === 'target_not_found';
      return V(ok, `reason=${res.json && res.json.reason}（背包无 bread，item_not_found→target_not_found）；背包=${lastEntity(sv) || '(空)'}`);
    },
  });
  add({
    case: 'eat_not_food', group: 'eat', action: 'eat',
    params: { item: 'cobblestone' }, scope: SCOPE,
    prepare: async () => { await clearInv(); await give('cobblestone', 1); },
    verify: async () => capture('data get entity ' + PLAYER + ' Inventory'),
    expect: (res, sv) => {
      const ok = res.status === 200 && res.json.ok === false && res.json.reason === 'not_food';
      return V(ok, `reason=${res.json && res.json.reason}（期望 not_food）；背包含 cobblestone=${/cobblestone/.test(lastEntity(sv) || '')}`);
    },
  });

  // 8) 错误路径（HTTP 层 400）
  add({
    case: 'error_unknown_action', group: 'error', action: '__no_such_action__',
    params: {}, scope: SCOPE, raw: true,
    verify: async () => capture('data get entity ' + PLAYER + ' Pos'),
    expect: (res) => {
      const ok = res.status === 400 && res.json && res.json.error === 'unknown_action';
      return V(ok, `http=${res.status}；error=${res.json && res.json.error}（期望 400 unknown_action）`);
    },
  });
  add({
    case: 'error_invalid_timeout', group: 'error', action: 'observe',
    params: { radius: 4 }, scope: SCOPE, raw: true, timeout_ms: -1,
    verify: async () => capture('data get entity ' + PLAYER + ' Pos'),
    expect: (res) => {
      const ok = res.status === 400 && res.json && res.json.error === 'invalid_params';
      return V(ok, `http=${res.status}；error=${res.json && res.json.error}（timeout_ms=-1，期望 400 invalid_params）`);
    },
  });
  add({
    case: 'error_missing_params', group: 'error', action: 'dig_block',
    params: {}, scope: SCOPE,
    verify: async () => capture('data get entity ' + PLAYER + ' Pos'),
    expect: (res) => {
      const ok = res.status === 200 && res.json.ok === false && res.json.reason === 'invalid_params';
      return V(ok, `reason=${res.json && res.json.reason}（dig_block 缺坐标，期望 invalid_params）`);
    },
  });

  // 9) L1 任务面
  add({
    case: 'task_move_to', group: 'task', action: 'POST /tasks/run',
    params: { place: 'sandbox' }, scope: TASK_SCOPE, raw: true, task: 'move.to', runId: 'l2-move-to-' + RUN_TAG,
    verify: async (sv) => sv && sv.task === true ? capture('data get entity ' + PLAYER + ' Pos') : null,
    expect: async (res, sv) => {
      const entry = sv && sv.taskEntry;
      const pos = parsePos(sv && sv.pos && lastEntity(sv.pos));
      const ok = res.status === 200 && res.json && res.json.accepted === true
        && entry && entry.result_status === 'succeeded'
        && pos && dist(pos, { x: 6, y: 111, z: 8 }) <= 2.2;
      return V(ok, `受理=${res.json && res.json.accepted}；任务结果=${entry && entry.result_status}/${entry && entry.result_reason}；到位 NBT=${JSON.stringify(pos)}`);
    },
    custom: async (spec) => {
      const res = await request('POST', cfg.SIDE + '/tasks/run', {
        run_id: spec.runId, task: spec.task, params: spec.params, scope: TASK_SCOPE,
      }, 9000);
      const w = await waitTask(spec.runId, 9000);
      const entry = w.ok ? w.value : null;
      const pos = await capture('data get entity ' + PLAYER + ' Pos');
      return { res, sv: { task: true, taskEntry: entry, pos } };
    },
  });
  add({
    case: 'task_inventory_unload', group: 'task', action: 'POST /tasks/run',
    params: {}, scope: TASK_SCOPE, raw: true, task: 'inventory.unload', runId: 'l2-unload-' + RUN_TAG,
    verify: async (sv) => sv && sv.task === true ? capture('data get entity ' + PLAYER + ' Inventory') : null,
    expect: async (res, sv) => {
      const entry = sv && sv.taskEntry;
      const ok = res.status === 200 && res.json && res.json.accepted === true
        && entry && entry.result_status === 'succeeded';
      return V(ok, `受理=${res.json && res.json.accepted}；任务结果=${entry && entry.result_status}/${entry && entry.result_reason}；进度=${JSON.stringify(entry && entry.progress)}`);
    },
    custom: async (spec) => {
      const res = await request('POST', cfg.SIDE + '/tasks/run', {
        run_id: spec.runId, task: spec.task, params: {}, scope: TASK_SCOPE,
      }, 9000);
      const w = await waitTask(spec.runId, 9000);
      const entry = w.ok ? w.value : null;
      const inv = await capture('data get entity ' + PLAYER + ' Inventory');
      return { res, sv: { task: true, taskEntry: entry, inv } };
    },
  });

  // attack/collect/select_tool/look_at：无 HTTP 入口 → 未验证
  for (const actName of ['attack', 'collect', 'select_tool', 'look_at']) {
    add({
      case: 'unexposed_' + actName, group: 'unexposed', action: actName,
      params: {}, scope: SCOPE, unverified: true,
      verify: async () => null,
      expect: () => V(true, '未验证（接口未暴露）：GET /l2/actions 的 11 个动作不含此动作，GET /tasks/catalog 也无对应任务；未新增路由。'),
    });
  }

  return list;
}

// ---------- setup / teardown ----------
async function setup() {
  const s = await status();
  if (!s || s.state !== 'connected') throw new Error('sidecar 未处于 connected：' + JSON.stringify(s && s.state));
  await ctl('say [验证] L2冒烟开始');
  // 清沙盒：x0..12 z0..10 y111..114
  await ctl('fill 0 111 0 12 114 10 air replace');
  await clearInv();
  await ctl(`tp ${PLAYER} ${HOME.x} ${HOME.y} ${HOME.z}`);
  await sleep(500);
  log('setup 完成：沙盒清空，角色置于', HOME);
}
async function teardown() {
  await ctl('fill 0 111 0 12 114 10 air replace');
  await ctl(`effect clear ${PLAYER}`);
  await ctl(`data merge entity ${PLAYER} {foodLevel:20}`);
  await clearInv();
  await ctl('say [验证] L2冒烟结束');
  log('teardown 完成：测试方块清理，饱食度/效果复位，背包清空');
}

// ---------- 主流程 ----------
async function main() {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, '');
  const specs = cases();
  let passed = 0; let failed = 0; let blocked = 0; let unverified = 0;
  const t0 = Date.now();
  await setup();
  for (const spec of specs) {
    let res = null; let sv = null; let verdict; let rowResult;
    try {
      if (spec.unverified) {
        res = { status: null, json: null, duration_ms: 0 };
        verdict = await spec.expect(res, null);
        rowResult = '未验证';
      } else {
        if (spec.prepare) await spec.prepare();
        if (spec.custom) {
          const out = await spec.custom(spec);
          res = out.res; sv = out.sv;
        } else {
          const body = { action: spec.action, params: spec.params, scope: spec.scope };
          if (spec.extra) Object.assign(body, spec.extra);
          if (spec.timeout_ms !== undefined) body.timeout_ms = spec.timeout_ms;
          res = await request('POST', cfg.SIDE + '/l2/run', body, 9000);
          sv = spec.verify ? await spec.verify(res) : null;
        }
        verdict = await spec.expect(res, sv);
        rowResult = verdict.ok ? '通过' : '失败';
      }
    } catch (err) {
      verdict = V(false, ' runner 异常：' + err.message);
      rowResult = '阻塞';
      res = res || { status: 0, json: { error: 'runner_error', detail: err.message } };
    }
    try { if (spec.after) await spec.after(); } catch (_) { /* 复位失败不掩盖用例结果 */ }

    const row = {
      case: spec.case,
      action: spec.action,
      params: spec.params,
      scope: spec.scope,
      http_status: res ? res.status : null,
      response: res ? res.json : null,
      reason: res && res.json ? (res.json.reason !== undefined ? res.json.reason : res.json.error) : null,
      server_verify: sv,
      result: rowResult,
      notes: verdict.notes,
      duration_ms: res ? res.duration_ms : null,
      at: nowIso(),
    };
    appendJsonl(OUT, row);
    if (rowResult === '通过') passed += 1;
    else if (rowResult === '失败') failed += 1;
    else if (rowResult === '阻塞') blocked += 1;
    else unverified += 1;
    log(`[${spec.group}] ${spec.case} → ${rowResult}（http=${row.status ?? '-'}, ${row.duration_ms ?? '-'}ms）`);
  }
  await teardown();
  const summary = {
    started_at: new Date(t0).toISOString(), finished_at: nowIso(),
    total_ms: Date.now() - t0, total: specs.length,
    passed, failed, blocked, unverified,
  };
  fs.writeFileSync(OUT + '.summary.json', JSON.stringify(summary, null, 2) + '\n');
  log('SUMMARY', JSON.stringify(summary));
}
main().catch((err) => { log('FATAL', err.stack || err.message); process.exit(1); });

module.exports = { cases };
