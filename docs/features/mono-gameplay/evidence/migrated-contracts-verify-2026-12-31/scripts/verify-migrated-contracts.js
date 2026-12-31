'use strict';
// 实机验证：动作契约迁移后的 14 个写能力（till/plant/interact/toss/equip/eat/sort/craft/smelt/容器/feed_animal/shear/give_item）。
// 只连隔离测试服 127.0.0.1:25575，直接在本进程建会话与能力执行器，不启动 sidecar/AstrBot。

const fs = require('node:fs');
const BODY = 'E:/mcagent/mcagent-body';
const { createSession } = require(`${BODY}/src/session`);
const { createTaskRuntime } = require(`${BODY}/src/tasks/runtime`);
const { ALL_CAPABILITIES } = require(`${BODY}/src/capabilities`);
const journal = require(`${BODY}/src/capabilities/journal`);
const { createBot } = require(`${BODY}/node_modules/@wp2508/mineflayer`);
const { Vec3 } = require(`${BODY}/node_modules/vec3`);
const tk = require('E:/mcagent/testkit/lib');
const follower = require('E:/mcagent/testkit/lib/follower');

const SCOPE = { regions: [{ id: 'farm', min: { x: 295, y: 119, z: 295 }, max: { x: 309, y: 124, z: 309 } }] };
const SCOPE_DISCARD = { ...SCOPE, allow_discard: true };
const OUT = 'E:/tmp/mcagent-testkit/results.json';

const results = [];
function summarize(state) {
  if (!state || typeof state !== 'object') return state;
  try { return JSON.parse(JSON.stringify(state).slice(0, 500)); } catch (_) { return String(state).slice(0, 500); }
}
function record(name, pass, detail) {
  results.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`);
}
async function expectOk(name, fn, check) {
  try {
    const r = await fn();
    const ok = Boolean(r && r.ok === true && (!check || check(r)));
    record(name, ok, { ok: r && r.ok, reason: r && r.reason, state: summarize(r && r.state) });
    return r;
  } catch (err) {
    record(name, false, { thrown: err && (err.code || err.message), detail: err && err.detail });
    return null;
  }
}
async function expectReject(name, fn, code) {
  try {
    const r = await fn();
    record(name, false, { expected: code, got: { ok: r && r.ok, reason: r && r.reason } });
  } catch (err) {
    record(name, Boolean(err && err.code === code), { expected: code, got: err && (err.code || err.message), detail: err && err.detail });
  }
}

async function main() {
  const logs = [];
  const session = createSession({
    host: '127.0.0.1', port: 25575, username: 'Mono_official', auth: 'offline', version: '26.3',
    autoReconnect: false, selfDefenseCounterAttack: false, createBot, log: (m) => logs.push(String(m)),
  });
  const runtime = createTaskRuntime({ session, capabilities: ALL_CAPABILITIES });
  const act = runtime.executor.act;
  const cmd = async (line, waitMs = 150) => { await tk.consoleCmd(line); await tk.sleep(waitMs); };
  const blockName = (x, y, z) => {
    const b = session.bot && typeof session.bot.blockAt === 'function' ? session.bot.blockAt(new Vec3(x, y, z)) : null;
    return b ? b.name : null;
  };
  const invCount = (item) => {
    const inv = session.inventory();
    return (inv.items || []).filter((it) => it.name === item).reduce((s, it) => s + (Number(it.count) || 0), 0);
  };
  const meta = (extra = {}) => ({ scope: SCOPE, ...extra });

  session.start();
  const conn = await tk.waitFor(() => {
    const s = session.status();
    return s && s.state === 'connected' && s.connected === true ? true : null;
  }, 45000, 'connected', 250);
  if (!conn.ok) throw new Error(`session not connected: ${JSON.stringify(session.status().state)}`);
  await tk.sleep(800);

  // 布置平台与物品（缺料项稍后再给）
  await cmd('forceload add 295 295 309 309', 300);
  await cmd('fill 297 120 297 303 120 303 stone', 200);
  await cmd('fill 297 121 297 303 124 303 air', 200);
  await cmd('setblock 299 120 300 dirt', 150);
  await cmd('setblock 300 120 302 dirt', 150);
  await cmd('setblock 300 120 301 farmland[moisture=7]', 150);
  await cmd('setblock 301 121 300 crafting_table', 150);
  await cmd('setblock 302 121 300 chest', 150);
  await cmd('setblock 303 121 300 furnace', 150);
  await cmd('setblock 299 121 300 lever[face=floor,facing=north]', 150);
  await cmd('tp Mono_official 300 121 300 0 0', 400);
  await cmd('clear Mono_official', 200);
  for (const item of ['dirt 8', 'iron_hoe 1', 'wheat 4', 'stone 8', 'oak_log 6', 'sand 3', 'iron_sword 1', 'golden_apple 1', 'bread 2']) {
    await cmd(`give Mono_official ${item}`, 120);
  }
  await cmd('kill @e[type=cow]', 150);
  await cmd('kill @e[type=sheep]', 150);
  await cmd('kill @e[type=item]', 150);
  await cmd('summon cow 298 121 302 {NoAI:1b}', 150);
  await cmd('summon sheep 298 121 301 {NoAI:1b}', 150);
  await cmd('gamemode survival Mono_official', 200);
  await cmd('effect clear Mono_official', 150);
  await tk.sleep(1500);

  record('setup: 角色位置与场景方块', blockName(299, 120, 300) === 'dirt' && blockName(300, 120, 302) === 'dirt' && blockName(300, 120, 301) === 'farmland' && blockName(301, 121, 300) === 'crafting_table' && blockName(302, 121, 300) === 'chest' && blockName(303, 121, 300) === 'furnace', {
    pos: session.status().self, till: blockName(299, 120, 300), soil: blockName(300, 120, 301), table: blockName(301, 121, 300), chest: blockName(302, 121, 300), furnace: blockName(303, 121, 300), lever: blockName(299, 121, 300), dirt: invCount('dirt'),
  });

  // A. till
  await expectReject('till 越权（无授权区域）', () => act('till', { x: 299, y: 120, z: 300 }, { scope: null, run_id: 'v-till-scope' }), 'out_of_scope');
  await expectReject('till 不可耕方块（石头）', () => act('till', { x: 300, y: 120, z: 300 }, meta({ run_id: 'v-till-bad' })), 'unsupported_target');
  await expectOk('equip 准备（主手锄头）', () => act('equip', { item: 'iron_hoe' }, meta({ run_id: 'v-equip-hoe' })));
  await expectOk('till 成功（泥土→耕地）', () => act('till', { x: 300, y: 120, z: 302 }, meta({ run_id: 'v-till' })), (r) => r.state && r.state.confirmed === true && blockName(300, 120, 302) === 'farmland');

  // B. plant
  await cmd('setblock 300 120 301 farmland[moisture=7]', 200);
  await expectReject('plant 越权（无授权区域）', () => act('plant', { x: 300, y: 121, z: 301, item: 'wheat_seeds' }, { scope: null, run_id: 'v-plant-scope' }), 'out_of_scope');
  await expectReject('plant 土壤不符（下方石头）', () => act('plant', { x: 300, y: 121, z: 303, item: 'wheat_seeds' }, meta({ run_id: 'v-plant-soil' })), 'invalid_support');
  await expectReject('plant 非种子物品', () => act('plant', { x: 300, y: 121, z: 301, item: 'stone' }, meta({ run_id: 'v-plant-item' })), 'invalid_params');
  await expectReject('plant 缺种子', () => act('plant', { x: 300, y: 121, z: 301, item: 'wheat_seeds' }, meta({ run_id: 'v-plant-seed' })), 'missing_materials');
  await cmd('give Mono_official wheat_seeds 4', 200);
  await tk.sleep(400);
  journal.clear('v-plant');
  await expectOk('plant 成功（播种小麦）', () => act('plant', { x: 300, y: 121, z: 301, item: 'wheat_seeds' }, meta({ run_id: 'v-plant' })), (r) => blockName(300, 121, 301) === 'wheat');
  const plantEntries = journal.list('v-plant');
  record('plant 写前日志（air→wheat）', plantEntries.length === 1 && plantEntries[0].before === 'air' && plantEntries[0].after === 'wheat' && plantEntries[0].capability === 'plant', plantEntries);
  let restoreRes = null;
  try { restoreRes = await journal.restore('v-plant', session); } catch (err) { restoreRes = [{ error: err && (err.code || err.message) }]; }
  record('plant 写前日志恢复（挖回空气）', Array.isArray(restoreRes) && restoreRes[0] && restoreRes[0].ok === true && blockName(300, 121, 301) === 'air', { restoreRes, block: blockName(300, 121, 301) });
  journal.clear('v-plant');

  // C. equip
  await expectReject('equip 缺物品', () => act('equip', { item: 'diamond_sword' }, meta({ run_id: 'v-equip-miss' })), 'item_not_found');
  await expectReject('equip 非法 destination', () => act('equip', { item: 'iron_sword', destination: 'tail' }, meta({ run_id: 'v-equip-dest' })), 'invalid_params');
  await expectOk('equip 成功（主手铁剑）', () => act('equip', { item: 'iron_sword' }, meta({ run_id: 'v-equip' })), (r) => session.bot.heldItem && session.bot.heldItem.name === 'iron_sword');

  // D. eat
  const foodBefore = session.status().self && session.status().self.food;
  if (typeof foodBefore === 'number' && foodBefore >= 20) {
    await expectReject('eat 饱食度已满', () => act('eat', { item: 'bread' }, meta({ run_id: 'v-eat-full' })), 'food_full');
    await cmd('effect give Mono_official minecraft:hunger 6 8', 200);
    const lowered = await tk.waitFor(() => {
      const f = session.status().self && session.status().self.food;
      return typeof f === 'number' && f < 20 ? true : null;
    }, 10000, 'food lowered', 300);
    console.log('INFO eat 准备：饥饿效果降低饱食度', JSON.stringify({ food: session.status().self && session.status().self.food, lowered }));
  }
  await expectReject('eat 背包没有指定食物', () => act('eat', { item: 'apple' }, meta({ run_id: 'v-eat-miss' })), 'item_not_found');
  const foodNow = session.status().self && session.status().self.food;
  if (typeof foodNow === 'number' && foodNow < 20) {
    await expectOk('eat 成功（吃面包）', () => act('eat', { item: 'bread' }, meta({ run_id: 'v-eat' })), (r) => r.state && r.state.confirmed === true);
  } else {
    await expectOk('eat 成功（金苹果，不依赖饱食度）', () => act('eat', { item: 'golden_apple' }, meta({ run_id: 'v-eat' })), (r) => r.state && r.state.confirmed === true);
  }
  await cmd('effect clear Mono_official', 200);

  // E. sort
  await expectOk('sort 成功（整理背包并回读确认）', () => act('sort', {}, meta({ run_id: 'v-sort' })), (r) => r.state && r.state.confirmed === true);

  // F. toss
  await expectReject('toss 未授权丢弃', () => act('toss', { item: 'dirt', count: 1 }, meta({ run_id: 'v-toss-no' })), 'discard_not_allowed');
  const dirtBeforeToss = invCount('dirt');
  await expectOk('toss 成功（丢弃 1 个泥土）', () => act('toss', { item: 'dirt', count: 1 }, { scope: SCOPE_DISCARD, run_id: 'v-toss' }), () => invCount('dirt') === dirtBeforeToss - 1);

  // G. give_item
  await expectReject('give_item 玩家不存在', () => act('give_item', { player: 'GhostPlayer', item: 'dirt' }, meta({ run_id: 'v-give-miss' })), 'player_not_found');
  let followHandle = null;
  let followerOnline = false;
  try {
    followHandle = await follower.start();
    await cmd('tp TestFollower 300 121 302 0 0', 400);
    const seen = await tk.waitFor(() => (session.bot && session.bot.players && session.bot.players.TestFollower && session.bot.players.TestFollower.entity ? true : null), 8000, 'follower visible', 200);
    followerOnline = seen.ok === true;
  } catch (err) {
    record('give_item 准备：辅助角色上线', false, { error: err && (err.code || err.message) });
  }
  record('give_item 准备：辅助角色可见', followerOnline, { players: session.bot && session.bot.players ? Object.keys(session.bot.players) : [] });
  if (followerOnline) {
    const dirtBeforeGive = invCount('dirt');
    await expectOk('give_item 成功（面向玩家丢出泥土）', () => act('give_item', { player: 'TestFollower', item: 'dirt', count: 1 }, meta({ run_id: 'v-give' })), (r) => invCount('dirt') === dirtBeforeGive - 1);
  }
  if (followHandle) await follower.stop(followHandle);

  // H. craft
  await expectReject('craft station 不是工作台', () => act('craft', { item: 'oak_planks', count: 1, station: { x: 300, y: 120, z: 300 } }, meta({ run_id: 'v-craft-bad' })), 'station_not_found');
  await expectOk('craft 成功（手搓木板）', () => act('craft', { item: 'oak_planks', count: 1 }, meta({ run_id: 'v-craft' })), (r) => r.state && r.state.produced >= 4);
  await expectOk('craft 成功（工作台合成木板）', () => act('craft', { item: 'oak_planks', count: 1, station: { x: 301, y: 121, z: 300 } }, meta({ run_id: 'v-craft-table' })), (r) => r.state && r.state.produced >= 4);

  // I. smelt
  await expectReject('smelt 目标不是熔炉', () => act('smelt', { x: 300, y: 120, z: 300, item: 'sand', count: 1 }, meta({ run_id: 'v-smelt-bad' })), 'invalid_support');
  await expectReject('smelt 缺燃料', () => act('smelt', { x: 303, y: 121, z: 300, item: 'sand', count: 1, fuel: 'charcoal' }, meta({ run_id: 'v-smelt-fuel' })), 'missing_fuel');
  await cmd('give Mono_official coal 4', 200);
  await tk.sleep(400);
  const glassBefore = invCount('glass');
  await expectOk('smelt 成功（沙子→玻璃）', () => act('smelt', { x: 303, y: 121, z: 300, item: 'sand', count: 1 }, meta({ run_id: 'v-smelt' })), (r) => r.state && r.state.output === 'glass' && invCount('glass') >= glassBefore + 1);

  // J. container
  await expectReject('container_take 无打开窗口', () => act('container_take', { window_id: 'w1', item: 'dirt', count: 1 }, meta({ run_id: 'v-ctake-nowin' })), 'no_open_window');
  const opened = await expectOk('container_open 成功', () => act('container_open', { x: 302, y: 121, z: 300 }, meta({ run_id: 'v-copen' })), (r) => Boolean(r.state && r.state.window_id));
  const wid = opened && opened.state ? opened.state.window_id : null;
  if (wid) {
    await expectOk('container_put 成功', () => act('container_put', { window_id: wid, item: 'dirt', count: 1 }, meta({ run_id: 'v-cput' })), (r) => r.state && r.state.put >= 1);
    await expectOk('container_take 成功', () => act('container_take', { window_id: wid, item: 'dirt', count: 1 }, meta({ run_id: 'v-ctake' })), (r) => r.state && r.state.taken >= 1);
    await expectOk('container_close 成功', () => act('container_close', { window_id: wid }, meta({ run_id: 'v-cclose' })), (r) => r.state && r.state.closed === true);
  }

  // K. feed_animal / shear
  const listed = await expectOk('entities 读取区域内实体', () => act('entities', { region: 'farm' }, { scope: SCOPE, run_id: 'v-entities' }));
  const ents = listed && listed.state && Array.isArray(listed.state.entities) ? listed.state.entities : [];
  const cow = ents.find((e) => e && e.species === 'cow' && !e.baby);
  const sheep = ents.find((e) => e && e.species === 'sheep' && !e.baby && !e.sheared);
  await expectReject('feed_animal 实体不存在', () => act('feed_animal', { entity_id: 99999, item: 'wheat' }, meta({ run_id: 'v-feed-miss' })), 'target_not_found');
  if (cow) {
    await expectOk('feed_animal 成功（喂牛小麦）', () => act('feed_animal', { entity_id: cow.id, item: 'wheat', timeout_ms: 1500 }, meta({ run_id: 'v-feed' })), (r) => r.state && (r.state.confirmed === true || r.state.consumed >= 1));
  } else {
    record('feed_animal 成功（喂牛小麦）', false, { error: 'no cow entity found', entities: ents });
  }
  if (sheep) {
    await expectReject('shear 缺剪刀', () => act('shear', { entity_id: sheep.id, timeout_ms: 1500 }, meta({ run_id: 'v-shear-no' })), 'no_tool');
    await cmd('give Mono_official shears 1', 200);
    await tk.sleep(400);
    await expectOk('shear 成功（剪羊毛）', () => act('shear', { entity_id: sheep.id, timeout_ms: 2000 }, meta({ run_id: 'v-shear' })), (r) => r.state && (r.state.confirmed === true || r.state.sheared_after === true));
    await expectReject('shear 已剪过再剪', () => act('shear', { entity_id: sheep.id, timeout_ms: 1000 }, meta({ run_id: 'v-shear-again' })), 'unsupported_target');
  } else {
    record('shear 成功（剪羊毛）', false, { error: 'no sheep entity found', entities: ents });
  }

  // L. interact
  await expectReject('interact 越权（无授权区域）', () => act('interact', { x: 299, y: 121, z: 300 }, { scope: null, run_id: 'v-interact-scope' }), 'out_of_scope');
  await expectOk('interact 成功（拉杆）', () => act('interact', { x: 299, y: 121, z: 300 }, meta({ run_id: 'v-interact' })));

  // 汇总
  const passed = results.filter((r) => r.pass).length;
  const summary = { total: results.length, passed, failed: results.length - passed, results };
  fs.writeFileSync(OUT, JSON.stringify(summary, null, 2));
  console.log(`SUMMARY total=${summary.total} passed=${passed} failed=${summary.failed}`);
  try { session.quit(); } catch (_) { /* ignore */ }
  await tk.sleep(500);
  process.exit(0);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  try { fs.writeFileSync(OUT, JSON.stringify({ fatal: String(err && err.stack || err), results }, null, 2)); } catch (_) { /* ignore */ }
  process.exit(1);
});
