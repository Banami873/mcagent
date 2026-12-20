'use strict';
// L1 路由冒烟/验收用例。冒烟默认每路由 1 次；3 轮与硬等待只在正式验收开启。
// 每条用例一行 JSONL：route/case/round/input/http_status/response/state_before/state_after/duration_ms/result/notes。
const cfg = require('../config');
const { sleep, status, consoleCmd, waitFor } = require('../lib');

const sumItem = (inv, name) => (inv && Array.isArray(inv.items)
  ? inv.items.filter((i) => i && i.name === name).reduce((a, i) => a + (Number(i.count) || 0), 0)
  : null);

// 死亡用例之后角色可能尚未重生；需要真实 motion 的用例先等复活并回起点。
async function waitAliveAndGoHome() {
  const alive = await waitFor(async () => {
    const s = await status();
    return s && s.dead === false && s.self && Number(s.self.health) > 0 ? true : null;
  }, 10000, 'respawn', 150);
  if (!alive.ok) throw new Error('角色未在 10 秒内复活');
  await consoleCmd(`tp ${cfg.PLAYER} ${cfg.HOME.x} ${cfg.HOME.y} ${cfg.HOME.z}`);
  await sleep(300);
}

const verdict = (ok, notes) => ({ ok: Boolean(ok), notes });

function cases() {
  const list = [];
  const add = (c) => { list.push(c); return c; };
  const give = (item, count = 1) => `give ${cfg.PLAYER} ${item} ${count}`;

  // ---------------------------------------------------------------- GET /inventory
  add({
    route: 'GET /inventory', case: 'inventory_empty', method: 'GET', path: '/inventory',
    input: 'reset 后空背包 → GET /inventory',
    expect: (res) => verdict(
      res.status === 200 && res.json && Array.isArray(res.json.items) && res.json.items.length === 0
        && res.json.total_count === 0 && res.json.held_item === null,
      `空背包 items=[], total_count=${res.json && res.json.total_count}`
    ),
  });
  add({
    route: 'GET /inventory', case: 'inventory_with_items', method: 'GET', path: '/inventory',
    input: 'clear; give cobblestone 2; iron_pickaxe 1; bread 1 → GET /inventory',
    prepare: [`clear ${cfg.PLAYER}`, give('cobblestone', 2), give('iron_pickaxe', 1), give('bread', 1)],
    expect: (res) => verdict(
      res.status === 200 && res.json && sumItem(res.json, 'cobblestone') === 2
        && sumItem(res.json, 'iron_pickaxe') === 1 && typeof res.json.total_count === 'number',
      `圆石 ${sumItem(res.json, 'cobblestone')}，镐 ${sumItem(res.json, 'iron_pickaxe')}，total=${res.json && res.json.total_count}`
    ),
  });
  add({
    route: 'GET /inventory', case: 'method_not_allowed', method: 'POST', path: '/inventory', body: {},
    input: 'POST /inventory（方法白名单）',
    expect: (res) => verdict(
      res.status === 405 && res.json && res.json.error === 'method_not_allowed',
      `405 method_not_allowed，allowed=${JSON.stringify(res.json && res.json.allowed)}`
    ),
  });

  // ---------------------------------------------------------------- POST /equip
  add({
    route: 'POST /equip', case: 'equip_hand_pickaxe', method: 'POST', path: '/equip',
    body: { item: 'iron_pickaxe', destination: 'hand' },
    input: 'give iron_pickaxe → POST /equip hand',
    prepare: [`clear ${cfg.PLAYER}`, give('iron_pickaxe', 1)],
    expect: (res) => verdict(
      res.status === 200 && res.json && res.json.equipped && res.json.equipped.name === 'iron_pickaxe'
        && res.json.inventory && res.json.inventory.held_item && res.json.inventory.held_item.name === 'iron_pickaxe',
      `hand 装备：${res.json && res.json.equipped && res.json.equipped.name}`
    ),
  });
  add({
    route: 'POST /equip', case: 'equip_item_not_found', method: 'POST', path: '/equip',
    body: { item: 'diamond', destination: 'hand' },
    input: 'POST /equip diamond（背包没有）',
    expect: (res) => verdict(
      res.status === 404 && res.json && res.json.error === 'item_not_found',
      `404 item_not_found`
    ),
  });
  add({
    route: 'POST /equip', case: 'equip_invalid_destination', method: 'POST', path: '/equip',
    body: { item: 'iron_pickaxe', destination: 'tail' },
    input: 'POST /equip destination=tail',
    expect: (res) => verdict(
      res.status === 400 && res.json && res.json.error === 'invalid_destination',
      `400 invalid_destination`
    ),
  });
  add({
    route: 'POST /equip', case: 'equip_invalid_item', method: 'POST', path: '/equip',
    body: { item: '', destination: 'hand' },
    input: 'POST /equip item 为空',
    expect: (res) => verdict(
      res.status === 400 && res.json && res.json.error === 'invalid_item',
      `400 invalid_item`
    ),
  });

  // ---------------------------------------------------------------- POST /toss
  add({
    route: 'POST /toss', case: 'toss_cobblestone_2', method: 'POST', path: '/toss',
    body: { item: 'cobblestone', count: 2 },
    input: 'give cobblestone 2 → POST /toss 2',
    prepare: [`clear ${cfg.PLAYER}`, give('cobblestone', 2)],
    expect: (res) => verdict(
      res.status === 200 && res.json && res.json.tossed && res.json.tossed.count === 2
        && sumItem(res.json.inventory, 'cobblestone') === 0,
      `tossed=${JSON.stringify(res.json && res.json.tossed)}，剩余圆石 ${sumItem(res.json && res.json.inventory, 'cobblestone')}`
    ),
  });
  add({
    route: 'POST /toss', case: 'toss_invalid_count', method: 'POST', path: '/toss',
    body: { item: 'cobblestone', count: 0 },
    input: 'POST /toss count=0',
    expect: (res) => verdict(
      res.status === 400 && res.json && res.json.error === 'invalid_count',
      `400 invalid_count`
    ),
  });
  add({
    route: 'POST /toss', case: 'toss_item_not_found', method: 'POST', path: '/toss',
    body: { item: 'diamond', count: 1 },
    input: 'POST /toss diamond（背包没有）',
    expect: (res) => verdict(
      res.status === 404 && res.json && res.json.error === 'item_not_found',
      `404 item_not_found`
    ),
  });

  // ---------------------------------------------------------------- POST /eat
  add({
    route: 'POST /eat', case: 'eat_food_full', method: 'POST', path: '/eat',
    body: { item: 'bread' },
    // 26.3 无法可靠降低饥饿（foodLevel/food 组件均无效），故在满腹态验证修复后的正确行为：
    // 饱食度满时对普通食物返回 400 food_full，而非旧的 500 "Food is full"。
    // 成功进食（food 14→18）由 node 单测 l1-routes.test.js 覆盖。
    input: '满腹（food=20）; give bread 1 → POST /eat bread（400 food_full，非 500）',
    prepare: [`clear ${cfg.PLAYER}`, give('bread', 1)],
    expect: (res) => verdict(
      res.status === 400 && res.json && res.json.error === 'food_full',
      `400 food_full=${res.status === 400 && res.json && res.json.error === 'food_full'}；detail=${JSON.stringify(res.json && res.json.detail)}`
    ),
  });
  add({
    route: 'POST /eat', case: 'eat_no_food', method: 'POST', path: '/eat', body: {},
    input: 'clear 背包 → POST /eat（未指定物品、无食物）',
    prepare: [`clear ${cfg.PLAYER}`],
    expect: (res) => verdict(
      res.status === 404 && res.json && res.json.error === 'no_food',
      `404 no_food`
    ),
  });

  // ---------------------------------------------------------------- POST /interact
  add({
    route: 'POST /interact', case: 'interact_lever', method: 'POST', path: '/interact',
    body: { x: cfg.LEVER.x, y: cfg.LEVER.y, z: cfg.LEVER.z },
    input: 'reset 放拉杆 → POST /interact 授权坐标',
    expect: (res) => verdict(
      res.status === 200 && res.json && res.json.interacted && res.json.interacted.name === 'lever',
      `interacted=${JSON.stringify(res.json && res.json.interacted)}`
    ),
  });
  add({
    route: 'POST /interact', case: 'interact_not_interactable', method: 'POST', path: '/interact',
    body: { x: 0, y: 110, z: 5 },
    input: 'POST /interact 平台石头（非交互方块）',
    expect: (res) => verdict(
      res.status === 400 && res.json && res.json.error === 'not_interactable',
      `400 not_interactable`
    ),
  });
  add({
    route: 'POST /interact', case: 'interact_invalid_target', method: 'POST', path: '/interact', body: {},
    input: 'POST /interact 缺坐标',
    expect: (res) => verdict(
      res.status === 400 && res.json && res.json.error === 'invalid_target',
      `400 invalid_target`
    ),
  });
  add({
    route: 'POST /interact', case: 'interact_block_missing', method: 'POST', path: '/interact',
    body: { x: 5000, y: 111, z: 5000 },
    input: 'POST /interact 未加载区块（方块数据缺失）',
    expect: (res) => verdict(
      res.status === 404 && res.json && res.json.error === 'block_missing',
      `404 block_missing`
    ),
  });

  // ---------------------------------------------------------------- POST /sort
  add({
    route: 'POST /sort', case: 'sort_merge_partial_stacks', method: 'POST', path: '/sort', body: {},
    input: 'clear; item replace hotbar.0 cobblestone 40; hotbar.1 cobblestone 30; hotbar.2 iron_pickaxe 1 → POST /sort',
    prepare: [
      `clear ${cfg.PLAYER}`,
      `item replace entity ${cfg.PLAYER} hotbar.0 with minecraft:cobblestone 40`,
      `item replace entity ${cfg.PLAYER} hotbar.1 with minecraft:cobblestone 30`,
      `item replace entity ${cfg.PLAYER} hotbar.2 with minecraft:iron_pickaxe 1`,
    ],
    prepareDelayMs: 1000,
    expect: (res) => {
      const inv = res.json && res.json.inventory;
      const stacks = (inv && Array.isArray(inv.items) ? inv.items : [])
        .filter((i) => i && i.name === 'cobblestone').map((i) => i.count).sort((a, b) => a - b);
      const ok = res.status === 200 && res.json && res.json.sorted && res.json.sorted.merges === 1
        && stacks.length === 2 && stacks[0] === 6 && stacks[1] === 64
        && sumItem(inv, 'cobblestone') === 70 && sumItem(inv, 'iron_pickaxe') === 1;
      return verdict(ok, `merges=${res.json && res.json.sorted && res.json.sorted.merges}，圆石叠=${JSON.stringify(stacks)}，镐=${sumItem(inv, 'iron_pickaxe')}`);
    },
  });
  add({
    route: 'POST /sort', case: 'sort_noop_single_full_stack', method: 'POST', path: '/sort', body: {},
    input: 'clear; item replace hotbar.0 cobblestone 64 → POST /sort（无可合并）',
    prepare: [
      `clear ${cfg.PLAYER}`,
      `item replace entity ${cfg.PLAYER} hotbar.0 with minecraft:cobblestone 64`,
    ],
    prepareDelayMs: 600,
    expect: (res) => verdict(
      res.status === 200 && res.json && res.json.sorted && res.json.sorted.merges === 0
        && sumItem(res.json.inventory, 'cobblestone') === 64,
      `merges=${res.json && res.json.sorted && res.json.sorted.merges}，圆石=${sumItem(res.json && res.json.inventory, 'cobblestone')}`
    ),
  });
  add({
    route: 'POST /sort', case: 'sort_method_not_allowed', method: 'GET', path: '/sort',
    input: 'GET /sort（方法白名单）',
    expect: (res) => verdict(
      res.status === 405 && res.json && res.json.error === 'method_not_allowed',
      `405 method_not_allowed，allowed=${JSON.stringify(res.json && res.json.allowed)}`
    ),
  });

  // ---------------------------------------------------------------- POST /follow
  add({
    route: 'POST /follow', case: 'follow_invalid_player', method: 'POST', path: '/follow',
    body: { player: '' },
    input: 'POST /follow 空玩家名',
    expect: (res) => verdict(
      res.status === 400 && res.json && res.json.error === 'invalid_player',
      `400 invalid_player`
    ),
  });
  add({
    route: 'POST /follow', case: 'follow_player_not_found', method: 'POST', path: '/follow',
    body: { player: 'NoSuchPlayer' },
    input: 'POST /follow 不在线玩家',
    expect: (res) => verdict(
      res.status === 404 && res.json && res.json.error === 'player_not_found',
      `404 player_not_found`
    ),
  });
  // ---------------------------------------------------------------- POST /flee
  add({
    route: 'POST /flee', case: 'flee_no_threat', method: 'POST', path: '/flee',
    body: { timeout_ms: 3000 },
    input: 'tp 到干净石台（周边 6 格无危险块）→ POST /flee（无威胁）',
    // 前置隔离：起点下方有世界固有危险块，findBlocks(maxDistance 6) 会命中。
    // 造一个纯石头平台并把玩家放上去，保证 6 格内无危险块。
    prepare: [
      'fill -8 120 1 3 122 10 stone replace',
      `tp ${cfg.PLAYER} -2 122 5`,
    ],
    expect: (res) => verdict(
      res.status === 200 && res.json && res.json.fled === false && res.json.reason === 'no_threat',
      `fled=false, reason=${res.json && res.json.reason}`
    ),
  });
  add({
    route: 'POST /flee', case: 'flee_unknown_path', method: 'POST', path: '/flee/does-not-exist',
    body: {},
    input: 'POST /flee/does-not-exist（未知路径 404）',
    expect: (res) => verdict(
      res.status === 404 && res.json && res.json.error === 'unknown_path',
      `404 unknown_path`
    ),
  });

  // ---------------------------------------------------------------- 跨路由状态
  add({
    route: 'POST /move', case: 'dead_409', method: 'POST', path: '/move',
    body: { x: 10, y: 111, z: 5, range: 1, timeout_ms: 1200, request_id: 'tk-dead' },
    input: '控制台 kill → 死亡窗口内 POST /move（409 dead）',
    prepare: [`kill ${cfg.PLAYER}`],
    prepareDelayMs: 0,
    expect: async (res, ctx) => {
      // 死亡窗口很短（mineflayer 自动重生）；若首拍已重生则重试 kill+立即 /move，最多 3 次。
      let got = res;
      for (let i = 0; i < 3 && !(got.status === 409 && got.json && got.json.error === 'dead'); i += 1) {
        await consoleCmd(`kill ${cfg.PLAYER}`);
        got = await ctx.request('POST', '/move', { x: 10, y: 111, z: 5, range: 1, timeout_ms: 1200, request_id: `tk-dead-${i + 2}` });
      }
      return verdict(
        got.status === 409 && got.json && got.json.error === 'dead',
        `409 dead：${JSON.stringify(got.json)}`
      );
    },
  });
  add({
    route: 'GET /status', case: 'dead_state_recorded', method: 'GET', path: '/status',
    input: '死亡后 GET /status（dead/death_count 记录）',
    expect: (res) => verdict(
      res.status === 200 && res.json && res.json.death_count >= 1,
      `death_count=${res.json && res.json.death_count}，dead=${res.json && res.json.dead}`
    ),
  });
  // 需要真实 motion 的用例放最后：sidecar 危险监测在运动中对普通对象调用 blockAt 会崩（业务缺陷，见 README）。
  add({
    route: 'POST /follow', case: 'follow_start_and_busy', method: 'POST', path: '/follow',
    body: { player: 'TestFollower', range: 3, timeout_ms: 8000, request_id: 'tk-follow-1' },
    input: '等复活并回起点; 辅助角色 TestFollower 在线 → POST /follow；随后同会话再发一次（忙 409）→ /stop',
    needsFollower: true,
    waitBefore: waitAliveAndGoHome,
    expect: async (res, ctx) => {
      if (res.status !== 200 || !res.json || res.json.following !== true) {
        return verdict(false, `启动跟随失败：${res.status} ${JSON.stringify(res.json)}`);
      }
      await sleep(600);
      const mid = await status();
      const motion = mid && mid.motion;
      const busy = await ctx.request('POST', '/follow', { player: 'TestFollower', range: 3, timeout_ms: 8000 });
      const stopped = await ctx.request('POST', '/stop', { request_id: 'tk-follow-stop' });
      await sleep(1200);
      const motionOk = Boolean(motion && motion.type === 'follow');
      const busyOk = busy.status === 409 && busy.json && busy.json.error === 'busy';
      const stopOk = stopped.status === 200 && stopped.json && stopped.json.stopped === true;
      return verdict(
        motionOk && busyOk && stopOk,
        `motion=${JSON.stringify(motion)}；忙=${busy.status}/${busy.json && busy.json.error}；停=${stopped.status}`
      );
    },
  });
  add({
    route: 'POST /follow', case: 'follow_arrives_and_stops', method: 'POST', path: '/follow',
    body: { player: 'TestFollower', range: 3, timeout_ms: 15000, request_id: 'tk-follow-arrive' },
    input: '甲(-4.5,111,8.5)、TestFollower(4.5,111,8.5) 相距 9 格 → POST /follow range=3，等距离 ≤3 后 /stop（成功到位路径）',
    needsFollower: true,
    waitBefore: waitAliveAndGoHome,
    prepare: [
      `tp ${cfg.PLAYER} -4.5 111 8.5`,
      'tp TestFollower 4.5 111 8.5',
    ],
    prepareDelayMs: 900,
    expect: async (res, ctx) => {
      if (res.status !== 200 || !res.json || res.json.following !== true) {
        return verdict(false, `启动跟随失败：${res.status} ${JSON.stringify(res.json)}`);
      }
      const start = await status();
      const startX = start && start.self ? start.self.x : null;
      const t0 = Date.now();
      let min = null;
      let within = null;
      while (Date.now() - t0 < 12000) {
        await sleep(250);
        const s = await status();
        const m = s && s.motion;
        if (!m || m.type !== 'follow') break;
        if (typeof m.distance === 'number') {
          if (min === null || m.distance < min) min = m.distance;
          if (m.distance <= 3) {
            within = { distance: m.distance, elapsed_ms: Date.now() - t0, pos: s.self && { x: s.self.x, y: s.self.y, z: s.self.z } };
            break;
          }
        }
      }
      const stopped = await ctx.request('POST', '/stop', { request_id: 'tk-follow-arrive-stop' });
      await sleep(1200);
      const after = await status();
      const moved = startX !== null && after.self ? Math.abs(after.self.x - startX) : 0;
      const ok = Boolean(within) && moved >= 3 && after.motion === null
        && stopped.status === 200 && stopped.json && stopped.json.stopped === true
        && after.last_follow && after.last_follow.reason === 'stopped';
      return verdict(
        ok,
        `到位=${JSON.stringify(within)}；min_distance=${min}；位移≈${moved.toFixed(2)} 格；stop=${stopped.status}/${stopped.json && stopped.json.stopped}；last_follow=${JSON.stringify(after.last_follow)}；motion_after=${JSON.stringify(after.motion)}`
      );
    },
  });
  add({
    route: 'POST /flee', case: 'flee_with_threat', method: 'POST', path: '/flee',
    body: { timeout_ms: 5000, request_id: 'tk-flee-1' },
    input: '等复活并回起点; 脚下附近放岩浆 → POST /flee（反向移动；最后执行）',
    waitBefore: waitAliveAndGoHome,
    prepare: ['setblock -1 111 5 lava replace'],
    prepareDelayMs: 1200,
    expect: async (res, ctx) => {
      // 测试服偶发 tick 积压时 setblock 生效会滞后；无威胁时 /flee 是只读无操作，可重试等生效。
      let got = res;
      for (let i = 0; i < 8 && !(got.status === 200 && got.json && got.json.fled === true); i += 1) {
        await sleep(500);
        got = await ctx.request('POST', '/flee', { timeout_ms: 5000, request_id: 'tk-flee-1' });
      }
      return verdict(
        got.status === 200 && got.json && got.json.fled === true && Boolean(got.json.target),
        `fled=${got.json && got.json.fled}，threat=${JSON.stringify(got.json && got.json.threat)}，result=${got.json && got.json.result}`
      );
    },
  });

  // ---------------------------------------------------------------- 硬等待（仅正式验收）
  add({
    route: 'GET /status', case: 'online_10m', method: 'GET', path: '/status',
    input: '连续在线 10 分钟（每 60 秒取样）',
    fullWait: true,
    expect: async (res, ctx) => {
      const samples = [];
      const t0 = Date.now();
      while (Date.now() - t0 < 10 * 60 * 1000) {
        await sleep(60000);
        const s = await status();
        samples.push({ t_s: Math.round((Date.now() - t0) / 1000), connected: s && s.connected === true });
      }
      const ok = samples.length >= 9 && samples.every((x) => x.connected);
      return verdict(ok, `10 分钟取样 ${samples.length} 次，断线 ${samples.filter((x) => !x.connected).length} 次`);
    },
  });
  add({
    route: 'POST /quit', case: 'quit_60s_no_reconnect', method: 'POST', path: '/quit', body: {},
    input: '手动退出后 60 秒不自动重连',
    fullWait: true,
    expect: async (res, ctx) => {
      if (res.status !== 200 || !res.json || res.json.manual_exit !== true) {
        return verdict(false, `quit 返回 ${res.status} ${JSON.stringify(res.json)}`);
      }
      const samples = [];
      for (let i = 0; i < 12; i += 1) {
        await sleep(5000);
        const s = await status();
        samples.push({ t_s: (i + 1) * 5, state: s && s.state, connected: s && s.connected });
      }
      const ok = samples.every((x) => x.state === 'quit' && x.connected === false);
      return verdict(ok, `60 秒取样 ${samples.length} 次，异常重连 ${samples.filter((x) => x.connected).length} 次`);
    },
  });

  return list;
}

module.exports = { cases, sumItem };
