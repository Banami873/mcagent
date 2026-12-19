'use strict';
// Stage D 逐轮驱动（临时，不入库）：基础项 + G01 绕障/封闭终点 + G08 无位移卡住/重复请求号观察。
// 每轮：冷启动 sidecar -> 登录 -> 发言 -> 移动 -> 途中叫停 -> 断线重连 -> G01 绕障 -> G01 封闭终点
//      -> G08 无位移卡住 -> (轮1)同 request_id 顺序 /move 观察 -> 手动退出 60s -> 停 sidecar 验 8765 释放。
const fs = require('node:fs');
const L = require('./lib.js');

const OUT = 'E:/tmp/hy4-stageD/rounds-detail.jsonl';
const ROUNDS = Number(process.argv[2] || 3);
const START_ROUND = Number(process.argv[3] || 1);

function rec(entry) {
  const line = JSON.stringify({ ts: L.nowIso(), ...entry });
  fs.appendFileSync(OUT, line + '\n');
  L.log('REC', entry.round, entry.check, 'ok=' + entry.ok);
}

async function verifyBlocks(positions, blockId, tagPrefix) {
  const mark = await L.markLog();
  for (const [x, y, z] of positions) {
    await L.consoleCmd(`execute if block ${x} ${y} ${z} minecraft:${blockId} run say ${tagPrefix}_${x}_${y}_${z}`);
  }
  const res = await L.waitForCount(mark, tagPrefix + '_', positions.length, 10000);
  const lines = await L.linesSince(mark);
  const re = new RegExp(tagPrefix + '_(-?\\d+_-?\\d+_-?\\d+)');
  const found = new Set();
  for (const l of lines) {
    const m = l.match(re);
    if (m) found.add(m[1]);
  }
  const missing = positions
    .map(([x, y, z]) => `${x}_${y}_${z}`)
    .filter((k) => !found.has(k));
  return {
    block: blockId,
    expected: positions.length,
    matched: found.size,
    ok: found.size === positions.length,
    missing,
  };
}

function summarizeStatus(s) {
  return {
    state: s.state, connected: s.connected, username: s.username, server: s.server,
    self: s.self, players: s.players, manual_exit: s.manual_exit,
    reconnect_attempt: s.reconnect_attempt, connected_at: s.connected_at,
    motion: s.motion, disconnect_reason: s.disconnect_reason,
  };
}

const WALL = [
  [4, 111, 4], [4, 111, 5], [4, 111, 6],
  [4, 112, 4], [4, 112, 5], [4, 112, 6],
];

function closedBoxPositions() {
  const inside = new Set(['20,111,5', '20,112,5']);
  const shell = [];
  for (let x = 19; x <= 21; x++) for (let y = 111; y <= 113; y++) for (let z = 4; z <= 6; z++) {
    if (!inside.has(`${x},${y},${z}`)) shell.push([x, y, z]);
  }
  return { shell, inside: [[20, 111, 5], [20, 112, 5]] };
}

const START = { x: -4.5, y: 111, z: 5.5 };

async function tpStart(waitMs = 900) {
  await L.consoleCmd(`tp Mono_official ${START.x} ${START.y} ${START.z}`);
  await L.sleep(waitMs);
  return L.posOf(await L.status());
}

async function round(r) {
  const logMarkBeforeStart = await L.markLog();
  const side = L.startSidecar();
  try {
    // ---------- 1. 登录（冷启动 sidecar） ----------
    const tLogin = Date.now();
    const conn = await L.waitFor(async () => {
      const s = await L.status();
      return s.state === 'connected' && s.connected ? s : null;
    }, 20000);
    const loginWaited = Date.now() - tLogin;
    let sLogin = conn.ok ? conn.value : null;
    let listLine = null;
    let joinLines = [];
    if (conn.ok) {
      await L.sleep(500);
      await L.consoleCmd('list');
      await L.sleep(700);
      const newLines = await L.linesSince(logMarkBeforeStart);
      joinLines = newLines.filter((l) => l.includes('Mono_official') && (l.includes('logged in') || l.includes('joined the game')));
      const listLines = newLines.filter((l) => l.includes('players online'));
      listLine = listLines.length ? listLines[listLines.length - 1] : null;
    }
    const loggedIn = joinLines.some((l) => l.includes('logged in'));
    const joined = joinLines.some((l) => l.includes('joined the game'));
    const listOk = !!listLine && /There are 1 of a max of 8 players online: Mono_official\s*$/.test(listLine);
    rec({
      round: r, check: 'login',
      ok: conn.ok && loggedIn && joined && listOk,
      waited_ms: loginWaited,
      before: { server_players_before_login: 0 },
      after: sLogin ? summarizeStatus(sLogin) : null,
      server: { joinLines, listLine },
      sidecar_lines: side.lines.map((x) => x.line).slice(0, 8),
      criteria: { connected: conn.ok, logged_in: loggedIn, joined_the_game: joined, list_only_one_mono: listOk },
    });
    if (!conn.ok) throw new Error('login failed');

    // ---------- 2. 真实玩家发言 ----------
    const chatText = `[stage-d-r${r}] ${L.nowIso()} real player chat`;
    const markChat = await L.markLog();
    const tChat = Date.now();
    const chat = await L.ctlPost('/chat', { text: chatText, request_id: `stage-d-chat-r${r}` });
    const chatLatency = Date.now() - tChat;
    await L.sleep(600);
    const chatLines = (await L.linesSince(markChat)).filter((l) => l.includes(`<Mono_official> ${chatText}`));
    const chatNotSecure = chatLines.filter((l) => l.includes('[Not Secure] <Mono_official> '));
    const serverBroadcast = chatLines.filter((l) => l.includes('[Server]'));
    rec({
      round: r, check: 'chat',
      ok: chat.status === 200 && chat.json.accepted === true && chatNotSecure.length === 1 && serverBroadcast.length === 0,
      input: { text: chatText, request_id: `stage-d-chat-r${r}` },
      before: { chat_count: 0 },
      after: { chat_count: chat.json ? 1 : null },
      http: chat.status, body: chat.json, latency_ms: chatLatency,
      serverLines: chatLines,
      criteria: { player_identity_not_broadcast: chatNotSecure.length === 1 && serverBroadcast.length === 0 },
    });

    // ---------- 3. 移动（到达核对） ----------
    const pMoveStart = await tpStart();
    const sMove0 = await L.status();
    const moveTarget = { x: 8.5, y: 111, z: 5.5, range: 1, timeout_ms: 30000, request_id: `stage-d-move-r${r}` };
    const tMove = Date.now();
    const moveRes = await L.ctlPost('/move', moveTarget, 40000);
    const moveElapsed = Date.now() - tMove;
    const sMove1 = await L.status();
    const moveEndPos = L.posOf(sMove1);
    const moveDist = L.distToPoint(moveEndPos, moveTarget);
    rec({
      round: r, check: 'move',
      ok: moveRes.status === 200 && moveRes.json.result === 'arrived' && moveDist !== null && moveDist <= 1.01,
      input: moveTarget,
      before: { pos: pMoveStart, status: summarizeStatus(sMove0) },
      after: { pos: moveEndPos, status: summarizeStatus(sMove1), distance_to_target_center: moveDist },
      result: moveRes.json, http: moveRes.status, latency_ms: moveElapsed,
      criteria: { arrived: moveRes.json.result === 'arrived', within_1_block: moveDist !== null && moveDist <= 1.01 },
    });

    // ---------- 4. 移动途中叫停（G08 途中叫停 / U06 停止） ----------
    const pStopStart = await tpStart();
    const sStop0 = await L.status();
    const stopTarget = { x: 65.5, y: 111, z: 5.5, range: 2, timeout_ms: 60000, request_id: `stage-d-movestop-r${r}` };
    const startToTarget = L.distToPoint(pStopStart, stopTarget);
    const tMoveStop = Date.now();
    const movePromise = L.ctlPost('/move', stopTarget, 70000);
    await L.sleep(10000);
    const sAt10 = await L.status();
    const walked = L.dist(pStopStart, L.posOf(sAt10));
    const stopT0 = Date.now();
    const stop = await L.ctlPost('/stop', { request_id: `stage-d-stop-r${r}` }, 5000);
    const stopLatency = Date.now() - stopT0;
    const samples = [];
    for (const off of [0, 250, 500, 750, 1000, 1500, 2000, 3000, 5000]) {
      const wait = stopT0 + off - Date.now();
      if (wait > 0) await L.sleep(wait);
      const s = await L.status();
      samples.push({ offset_ms: Date.now() - stopT0, pos: L.posOf(s), motion: s.motion, state: s.state });
    }
    const moveStopResult = await movePromise;
    const stopRef = samples[0].pos;
    const disp = (smp) => L.dist(stopRef, smp.pos);
    const within1s = samples.filter((x) => x.offset_ms <= 1100).map(disp);
    const maxDisp1s = Math.max(...within1s);
    const disp2s = disp(samples.find((x) => x.offset_ms >= 1900));
    const disp5s = disp(samples[samples.length - 1]);
    rec({
      round: r, check: 'move_stop',
      ok: moveStopResult.status === 200 && moveStopResult.json.result === 'stopped'
        && moveStopResult.json.request_id === stopTarget.request_id
        && stop.status === 200 && stop.json.stopped === true && stop.json.had_motion === true
        && stopLatency < 1000 && maxDisp1s <= 0.001 && disp2s <= 0.001 && disp5s <= 0.001
        && walked >= 20 && startToTarget >= 60,
      input: stopTarget,
      before: { pos: pStopStart, start_to_target: startToTarget, status: summarizeStatus(sStop0) },
      after: { pos_at_10s: L.posOf(sAt10), final_pos: samples[samples.length - 1].pos, state_after: samples[samples.length - 1].state, motion_after: samples[samples.length - 1].motion },
      walked_before_stop: walked,
      stop_http: stop, stop_latency_ms: stopLatency,
      move_result: moveStopResult.json, move_http: moveStopResult.status, move_elapsed_ms: Date.now() - tMoveStop,
      samples, max_disp_within_1s: maxDisp1s, disp_at_2s: disp2s, disp_at_5s: disp5s,
    });

    // ---------- 5. 断线重连（控制台 kick） ----------
    const markKick = await L.markLog();
    const kickT0 = Date.now();
    await L.consoleCmd(`kick Mono_official stage-d-r${r}`);
    const sawDisc = await L.waitFor(async () => {
      const s = await L.status();
      return s.state !== 'connected' && s.connected === false && s.manual_exit === false ? s : null;
    }, 8000);
    const sawRe = await L.waitFor(async () => {
      const s = await L.status();
      return s.state === 'connected' && s.connected === true && s.connected_at > kickT0 ? s : null;
    }, 30000);
    await L.sleep(400);
    await L.consoleCmd('list');
    await L.sleep(700);
    const kickLines = (await L.linesSince(markKick)).filter((l) => l.includes('Mono_official') || l.includes('players online'));
    const kickListLine = kickLines.filter((l) => l.includes('players online')).pop() || null;
    rec({
      round: r, check: 'reconnect',
      ok: sawDisc.ok && sawRe.ok && !!kickListLine && /There are 1 of a max of 8 players online: Mono_official\s*$/.test(kickListLine),
      input: { console: `kick Mono_official stage-d-r${r}` },
      before: { state: 'connected', pos: L.posOf(sAt10) },
      after: {
        disconnect_seen: sawDisc.ok ? { waited_ms: sawDisc.waited_ms, state: sawDisc.value.state, reason: sawDisc.value.disconnect_reason, reconnect_attempt: sawDisc.value.reconnect_attempt } : null,
        reconnected: sawRe.ok ? { waited_ms: sawRe.waited_ms, state: sawRe.value.state, connected_at: sawRe.value.connected_at, reconnect_attempt: sawRe.value.reconnect_attempt, pos: L.posOf(sawRe.value) } : null,
        list_line: kickListLine,
      },
      total_ms: Date.now() - kickT0,
      serverLines: kickLines,
    });

    // ---------- 6. G01 绕障（16 格 + 3 宽 2 高墙） ----------
    const pDetStart = await tpStart();
    const markWall = await L.markLog();
    await L.consoleCmd('fill 4 111 4 4 112 6 minecraft:stone');
    const wallBase = await verifyBlocks(WALL, 'stone', 'STAGE_D_WALLBASE_OK');
    const detTarget = { x: 11.5, y: 111, z: 5.5, range: 1, timeout_ms: 60000, request_id: `stage-d-detour-r${r}` };
    const tDet = Date.now();
    const detPromise = L.ctlPost('/move', detTarget, 70000);
    let detDone = false;
    const detPath = [];
    detPromise.then(() => { detDone = true; }).catch(() => { detDone = true; });
    while (!detDone && Date.now() - tDet < 65000) {
      try {
        const s = await L.status();
        detPath.push({ t_ms: Date.now() - tDet, pos: L.posOf(s), state: s.state });
      } catch (err) { /* ignore sample error */ }
      await L.sleep(150);
    }
    const detRes = await detPromise;
    const detElapsed = Date.now() - tDet;
    const sDetEnd = await L.status();
    const detEndPos = L.posOf(sDetEnd);
    const detDist = L.distToPoint(detEndPos, detTarget);
    const wallAfter = await verifyBlocks(WALL, 'stone', 'STAGE_D_WALLAFTER_OK');
    await L.consoleCmd('fill 4 111 4 4 112 6 minecraft:air');
    const wallCleanup = await verifyBlocks(WALL, 'air', 'STAGE_D_WALLCLEAN_OK');
    let maxStep = 0;
    for (let i = 1; i < detPath.length; i++) {
      const step = L.dist(detPath[i - 1].pos, detPath[i].pos);
      if (step !== null && step > maxStep) maxStep = step;
    }
    const zs = detPath.map((p) => p.pos && p.pos.z).filter((z) => typeof z === 'number');
    const detour = {
      round: r, check: 'g01_detour',
      ok: detRes.status === 200 && detRes.json.result === 'arrived' && detElapsed <= 60000
        && detDist !== null && detDist <= 1.01 && wallBase.ok && wallAfter.ok && maxStep <= 3.0,
      input: { start: pDetStart, target: detTarget, wall: { x: 4, z: [4, 5, 6], y: [111, 112], block: 'minecraft:stone' } },
      before: { pos: pDetStart, wall_before: wallBase },
      after: { pos: detEndPos, wall_after: wallAfter, wall_cleanup: wallCleanup, final_state: sDetEnd.state },
      result: detRes.json, http: detRes.status, latency_ms: detElapsed,
      final_distance_to_target_center: detDist,
      path: { samples: detPath.length, z_min: Math.min(...zs), z_max: Math.max(...zs), max_step_between_samples: maxStep, teleport_suspected: maxStep > 3.0 },
      wall_removed_after_test: wallCleanup.ok,
    };
    rec(detour);

    // ---------- 7. G01 封闭终点（3x3x3 石块外壳，目标在内部） ----------
    const pClosedStart = await tpStart();
    const box = closedBoxPositions();
    await L.consoleCmd('fill 19 111 4 21 113 6 minecraft:stone');
    await L.consoleCmd('fill 20 111 5 20 112 5 minecraft:air');
    await L.sleep(300);
    const closedBaseShell = await verifyBlocks(box.shell, 'stone', 'STAGE_D_CLOSEDBASE_OK');
    const closedBaseInside = await verifyBlocks(box.inside, 'air', 'STAGE_D_CLOSEDINSIDE_OK');
    const closedTarget = { x: 20.5, y: 111, z: 5.5, range: 1, timeout_ms: 60000, request_id: `stage-d-closed-r${r}` };
    const tClosed = Date.now();
    const closedPromise = L.ctlPost('/move', closedTarget, 70000);
    let closedDone = false;
    const closedSamples = [];
    closedPromise.then(() => { closedDone = true; }).catch(() => { closedDone = true; });
    while (!closedDone && Date.now() - tClosed < 65000) {
      try {
        const s = await L.status();
        closedSamples.push({ t_ms: Date.now() - tClosed, pos: L.posOf(s), motion: s.motion && s.motion.request_id, state: s.state });
      } catch (err) { /* ignore */ }
      await L.sleep(500);
    }
    const closedRes = await closedPromise;
    const closedElapsed = Date.now() - tClosed;
    const sClosedEnd = await L.status();
    const closedEndPos = L.posOf(sClosedEnd);
    const closedDist = L.distToPoint(closedEndPos, closedTarget);
    const closedAfterShell = await verifyBlocks(box.shell, 'stone', 'STAGE_D_CLOSEDAFTER_OK');
    const closedAfterInside = await verifyBlocks(box.inside, 'air', 'STAGE_D_CLOSEDINSIDEA_OK');
    await L.consoleCmd('fill 19 111 4 21 113 6 minecraft:air');
    const closedCleanup = await verifyBlocks(box.shell.concat(box.inside), 'air', 'STAGE_D_CLOSEDCLEAN_OK');
    const posChanged = L.dist(pClosedStart, closedEndPos);
    rec({
      round: r, check: 'g01_closed_target',
      ok: closedRes.status === 200 && closedRes.json.result !== 'arrived' && closedElapsed <= 60000
        && closedAfterShell.ok && /unreach|no.?path|不可达|无法到达/i.test(JSON.stringify(closedRes.json)),
      input: { start: pClosedStart, target: closedTarget, enclosure: '3x3x3 stone shell x19..21 y111..113 z4..6, interior air (20,111..112,5)' },
      before: { pos: pClosedStart, shell: closedBaseShell, inside_air: closedBaseInside },
      after: { pos: closedEndPos, dist_to_start: posChanged, distance_to_target_center: closedDist, shell_after: closedAfterShell, inside_after: closedAfterInside, cleanup: closedCleanup, final_state: sClosedEnd.state },
      result: closedRes.json, http: closedRes.status, latency_ms: closedElapsed,
      samples_5s: closedSamples.filter((x) => x.t_ms % 5000 < 600).slice(0, 14),
      samples_compact: closedSamples.map((x) => ({ t_ms: x.t_ms, pos: x.pos, motion: x.motion })),
      sample_count: closedSamples.length,
      notes: {
        self_stopped_within_60s: closedElapsed <= 60000,
        result_is_arrived: closedRes.json.result === 'arrived',
        has_unreachable_explanation: /unreach|no.?path|不可达|无法到达/i.test(JSON.stringify(closedRes.json)),
        wall_intact_after: closedAfterShell.ok,
      },
    });

    // ---------- 8. G08 无位移卡住（空中不可达目标，默认 30s 超时） ----------
    const pStuckStart = await tpStart();
    const stuckTarget = { x: 20.5, y: 125, z: 5.5, range: 1, timeout_ms: 30000, request_id: `stage-d-stuck-r${r}` };
    const tStuck = Date.now();
    const stuckPromise = L.ctlPost('/move', stuckTarget, 40000);
    let stuckDone = false;
    const stuckSamples = [];
    stuckPromise.then(() => { stuckDone = true; }).catch(() => { stuckDone = true; });
    while (!stuckDone && Date.now() - tStuck < 35000) {
      try {
        const s = await L.status();
        stuckSamples.push({ t_ms: Date.now() - tStuck, pos: L.posOf(s), motion: s.motion && s.motion.request_id, state: s.state });
      } catch (err) { /* ignore */ }
      await L.sleep(1000);
    }
    const stuckRes = await stuckPromise;
    const stuckElapsed = Date.now() - tStuck;
    const sStuckEnd = await L.status();
    const stuckEndPos = L.posOf(sStuckEnd);
    const samplesWithin5s = stuckSamples.filter((x) => x.t_ms <= 5200);
    const maxMoveFromStart = Math.max(...stuckSamples.map((x) => L.dist(pStuckStart, x.pos) ?? 0));
    rec({
      round: r, check: 'g08_stuck',
      ok: stuckRes.status === 200 && stuckRes.json.result !== 'arrived' && stuckElapsed <= 30000
        && /unreach|no.?path|不可达|无法到达/i.test(JSON.stringify(stuckRes.json)),
      input: { start: pStuckStart, target: stuckTarget, note: '空中目标（y=125，上方平台不可达，无垫脚方块）' },
      before: { pos: pStuckStart },
      after: { pos: stuckEndPos, state: sStuckEnd.state, motion_after: sStuckEnd.motion },
      result: stuckRes.json, http: stuckRes.status, latency_ms: stuckElapsed,
      samples_first_5s: samplesWithin5s,
      samples_compact: stuckSamples.map((x) => ({ t_ms: x.t_ms, pos: x.pos, motion: x.motion })),
      pattern: { max_displacement_from_start: maxMoveFromStart, sample_count: stuckSamples.length, last_samples: stuckSamples.slice(-4) },
      notes: {
        sidecar_has_reroute_attempt_field: false,
        stops_within_30s: stuckElapsed <= 30000,
        has_unreachable_explanation: /unreach|no.?path|不可达|无法到达/i.test(JSON.stringify(stuckRes.json)),
        result_text: stuckRes.json.result,
      },
    });

    // ---------- 9. 补充观察（仅轮 1）：同 request_id 顺序 /move 3 次 ----------
    if (r === 1) {
      const dupStart = await tpStart();
      const seq = [
        { x: 0.5, y: 111, z: 5.5, range: 1 },
        { x: -4.5, y: 111, z: 5.5, range: 1 },
        { x: 0.5, y: 111, z: 5.5, range: 1 },
      ];
      const dup = [];
      let cur = dupStart;
      for (let i = 0; i < seq.length; i++) {
        const t0 = Date.now();
        const tgt = { ...seq[i], timeout_ms: 20000, request_id: 'stage-d-dup-move' };
        const res = await L.ctlPost('/move', tgt, 30000);
        const s = await L.status();
        const p = L.posOf(s);
        dup.push({ iteration: i + 1, request_id: tgt.request_id, target: tgt, result: res.json, http: res.status, latency_ms: Date.now() - t0, pos_before: cur, pos_after: p, moved: L.dist(cur, p) });
        cur = p;
      }
      await tpStart();
      rec({
        round: r, check: 'dup_request_id_move_observation',
        ok: null,
        input: { request_id: 'stage-d-dup-move', submissions: seq },
        before: { pos: dupStart },
        after: { pos_after_3: dup[2].pos_after },
        iterations: dup,
        notes: { executed_times: dup.filter((x) => x.http === 200).length, sidecar_dedupes_by_request_id: false, scope: '仅观察 sidecar /move；任务层幂等属 G07 拉杆任务，阻塞' },
      });
    }

    // ---------- 10. 手动退出 60 秒不重连 ----------
    const markQuit = await L.markLog();
    const quit = await L.ctlPost('/quit', {}, 5000);
    const quitAt = Date.now();
    const quitObs = [];
    let quitReconnected = false;
    while (Date.now() - quitAt < 65000) {
      const wait = quitAt + quitObs.length * 5000 + 5000 - Date.now();
      if (wait > 0) await L.sleep(wait);
      try {
        const s = await L.status();
        quitObs.push({ t_ms: Date.now() - quitAt, state: s.state, connected: s.connected, manual_exit: s.manual_exit, reconnect_attempt: s.reconnect_attempt });
        if (s.connected || s.state === 'connected' || s.state === 'connecting') quitReconnected = true;
      } catch (err) {
        quitObs.push({ t_ms: Date.now() - quitAt, error: err.message });
      }
    }
    const quitLines = await L.linesSince(markQuit);
    const newLogins = quitLines.filter((l) => l.includes('Mono_official') && (l.includes('logged in') || l.includes('joined the game')));
    const leftLines = quitLines.filter((l) => l.includes('Mono_official') && (l.includes('left the game') || l.includes('lost connection')));
    rec({
      round: r, check: 'quit_60s',
      ok: quit.status === 200 && quit.json.quit === true && quit.json.manual_exit === true
        && !quitReconnected && quitObs.every((x) => x.state === 'quit' && x.connected === false && x.manual_exit === true)
        && newLogins.length === 0,
      input: { http: 'POST /quit {}' },
      before: { state: 'connected', pos: L.posOf(sStuckEnd) },
      after: { samples: quitObs, server_lines_after_quit: quitLines.filter((l) => l.includes('Mono_official')) },
      http: quit, observed_ms: Date.now() - quitAt,
      new_login_count: newLogins.length,
      leave_lines: leftLines,
      criteria: {
        all_quit_manual_exit: quitObs.every((x) => x.state === 'quit' && x.connected === false && x.manual_exit === true),
        reconnected: quitReconnected,
        server_new_login_count: newLogins.length,
      },
    });
  } catch (err) {
    rec({ round: r, check: 'round_error', ok: false, error: err.message, stack: err.stack, sidecar_lines: side.lines.slice(-10) });
  } finally {
    const release = await L.stopSidecar(side);
    rec({ round: r, check: 'sidecar_release', ok: !release.port_8765_listening, ...release });
  }
}

// 兼容：sStop0 变量名笔误（posOfSafe）
function posOfSafe(s) { return L.posOf(s); }

(async () => {
  L.log('START rounds', START_ROUND, '..', ROUNDS, 'env:', JSON.stringify({ node: process.version, sidecar_out: OUT }));
  for (let r = START_ROUND; r <= ROUNDS; r++) {
    L.log(`===== round ${r} =====`);
    await round(r);
  }
  L.log('ALL ROUNDS DONE');
})();
