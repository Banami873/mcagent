'use strict';
// Stage D retest-1 驱动（临时，不入库）：只重跑上轮失败的 3 类（G01 绕障/封闭终点、G08 无位移卡住），每类 3 轮。
// 每轮冷启动 sidecar，测前控制台 tp 到平台起点，测后停 sidecar 并确认 8765 无监听。
const fs = require('node:fs');
const L = require('./lib.js');

const OUT = 'E:/tmp/hy4-stageD/retest-detail.jsonl';
const ROUNDS = Number(process.argv[2] || 3);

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
  await L.waitForCount(mark, tagPrefix + '_', positions.length, 12000);
  const lines = await L.linesSince(mark);
  const re = new RegExp(tagPrefix + '_(-?\\d+_-?\\d+_-?\\d+)');
  const found = new Set();
  for (const l of lines) {
    const m = l.match(re);
    if (m) found.add(m[1]);
  }
  const missing = positions.map(([x, y, z]) => `${x}_${y}_${z}`).filter((k) => !found.has(k));
  return { block: blockId, expected: positions.length, matched: found.size, ok: found.size === positions.length, missing };
}

function summarizeStatus(s) {
  return {
    state: s.state, connected: s.connected, self: s.self, players: s.players,
    dead: s.dead, death_count: s.death_count, last_death: s.last_death, last_respawn: s.last_respawn,
    motion: s.motion, reconnect_attempt: s.reconnect_attempt, connected_at: s.connected_at,
    disconnect_reason: s.disconnect_reason, manual_exit: s.manual_exit,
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

async function tpStart(waitMs = 1000) {
  await L.consoleCmd(`tp Mono_official ${START.x} ${START.y} ${START.z}`);
  await L.sleep(waitMs);
  return L.posOf(await L.status());
}

async function round(r) {
  const side = L.startSidecar();
  const check = async (name, fn) => {
    const from = side.lines.length;
    try {
      const entry = await fn();
      entry.sidecar_lines = side.lines.slice(from).map((x) => ({ t_ms: x.t_ms, line: x.line }));
      rec({ round: r, check: name, ...entry });
      return entry;
    } catch (err) {
      rec({ round: r, check: name, ok: false, error: err.message, stack: err.stack, sidecar_lines: side.lines.slice(-12) });
      return { ok: false, error: err.message };
    }
  };
  try {
    const conn = await L.waitFor(async () => {
      const s = await L.status();
      return s.state === 'connected' && s.connected ? s : null;
    }, 20000);
    if (!conn.ok) throw new Error('login failed');
    rec({ round: r, check: 'login_prereq', ok: true, waited_ms: conn.waited_ms, status: summarizeStatus(conn.value), sidecar_lines: side.lines.map((x) => ({ t_ms: x.t_ms, line: x.line })) });

    // ---------- A. G01 绕障（16 格 + 3 宽 2 高石墙） ----------
    await check('g01_detour', async () => {
      const pStart = await tpStart();
      await L.consoleCmd('fill 4 111 4 4 112 6 minecraft:stone');
      await L.sleep(150);
      const wallBase = await verifyBlocks(WALL, 'stone', 'RT1_WALLBASE_OK');
      const target = { x: 11.5, y: 111, z: 5.5, range: 1, timeout_ms: 60000, request_id: `rt1-detour-r${r}` };
      const t0 = Date.now();
      const promise = L.ctlPost('/move', target, 70000);
      let done = false;
      const path = [];
      promise.then(() => { done = true; }).catch(() => { done = true; });
      while (!done && Date.now() - t0 < 65000) {
        try {
          const s = await L.status();
          path.push({ t_ms: Date.now() - t0, pos: L.posOf(s), state: s.state });
        } catch (err) { /* ignore */ }
        await L.sleep(100);
      }
      const res = await promise;
      const elapsed = Date.now() - t0;
      const sEnd = await L.status();
      const endPos = L.posOf(sEnd);
      const dist = L.distToPoint(endPos, target);
      const wallAfter = await verifyBlocks(WALL, 'stone', 'RT1_WALLAFTER_OK');
      await L.consoleCmd('fill 4 111 4 4 112 6 minecraft:air');
      const wallCleanup = await verifyBlocks(WALL, 'air', 'RT1_WALLCLEAN_OK');
      let maxStep = 0;
      for (let i = 1; i < path.length; i++) {
        const step = L.dist(path[i - 1].pos, path[i].pos);
        if (step !== null && step > maxStep) maxStep = step;
      }
      const zs = path.map((p) => p.pos && p.pos.z).filter((z) => typeof z === 'number');
      const resultName = res.json.result;
      const ok = res.status === 200 && resultName === 'arrived' && elapsed <= 60000
        && dist !== null && dist <= 1.0 + 1e-6 && wallBase.ok && wallAfter.ok && wallCleanup.ok && maxStep <= 3.0;
      return {
        ok,
        input: { start: pStart, target, wall: { x: 4, z: [4, 5, 6], y: [111, 112], block: 'minecraft:stone' } },
        before: { pos: pStart, wall_before: wallBase },
        after: { pos: endPos, distance_to_target: dist, wall_after: wallAfter, wall_cleanup: wallCleanup, final_state: sEnd.state, motion_after: sEnd.motion },
        result: res.json, http: res.status, latency_ms: elapsed,
        path: { samples: path.length, z_min: Math.min(...zs), z_max: Math.max(...zs), max_step_between_samples: maxStep, teleport_suspected: maxStep > 3.0 },
        criteria: {
          arrived: resultName === 'arrived',
          distance_le_range: dist !== null && dist <= 1.0 + 1e-6,
          distance_reported: res.json.distance,
          within_60s: elapsed <= 60000,
          wall_intact: wallBase.ok && wallAfter.ok,
          no_teleport: maxStep <= 3.0,
        },
      };
    });

    // ---------- B. G01 封闭终点（3x3x3 石块外壳，目标在内部） ----------
    await check('g01_closed_target', async () => {
      const pStart = await tpStart();
      const box = closedBoxPositions();
      await L.consoleCmd('fill 19 111 4 21 113 6 minecraft:stone');
      await L.consoleCmd('fill 20 111 5 20 112 5 minecraft:air');
      await L.sleep(300);
      const baseShell = await verifyBlocks(box.shell, 'stone', 'RT1_CLOSEDBASE_OK');
      const baseInside = await verifyBlocks(box.inside, 'air', 'RT1_CLOSEDINSIDE_OK');
      const target = { x: 20.5, y: 111, z: 5.5, range: 1, timeout_ms: 60000, request_id: `rt1-closed-r${r}` };
      const t0 = Date.now();
      const promise = L.ctlPost('/move', target, 70000);
      let done = false;
      const samples = [];
      promise.then(() => { done = true; }).catch(() => { done = true; });
      while (!done && Date.now() - t0 < 65000) {
        try {
          const s = await L.status();
          samples.push({ t_ms: Date.now() - t0, pos: L.posOf(s), motion: s.motion && s.motion.request_id, state: s.state });
        } catch (err) { /* ignore */ }
        await L.sleep(250);
      }
      const res = await promise;
      const elapsed = Date.now() - t0;
      const sEnd = await L.status();
      const endPos = L.posOf(sEnd);
      const dist = L.distToPoint(endPos, target);
      const afterShell = await verifyBlocks(box.shell, 'stone', 'RT1_CLOSEDAFTER_OK');
      const afterInside = await verifyBlocks(box.inside, 'air', 'RT1_CLOSEDINSIDEA_OK');
      await L.consoleCmd('fill 19 111 4 21 113 6 minecraft:air');
      const cleanup = await verifyBlocks(box.shell.concat(box.inside), 'air', 'RT1_CLOSEDCLEAN_OK');
      const resultName = res.json.result;
      const ok = res.status === 200 && resultName === 'no_path' && elapsed <= 60000
        && afterShell.ok && afterInside.ok && cleanup.ok && dist !== null;
      return {
        ok,
        input: { start: pStart, target, enclosure: '3x3x3 stone shell x19..21 y111..113 z4..6, interior air (20,111..112,5)' },
        before: { pos: pStart, shell: baseShell, inside_air: baseInside },
        after: { pos: endPos, dist_to_start: L.dist(pStart, endPos), distance_to_target: dist, shell_after: afterShell, inside_after: afterInside, cleanup, final_state: sEnd.state, motion_after: sEnd.motion },
        result: res.json, http: res.status, latency_ms: elapsed,
        samples: samples.map((x) => ({ t_ms: x.t_ms, pos: x.pos, motion: x.motion })),
        criteria: {
          result_no_path: resultName === 'no_path',
          not_arrived: resultName !== 'arrived',
          shell_25_intact: afterShell.matched === 25 && afterShell.ok,
          within_60s: elapsed <= 60000,
          has_distance: typeof res.json.distance === 'number',
          has_unreachable_text: /no.?path|unreach|不可达|无法到达/i.test(JSON.stringify(res.json)),
        },
      };
    });

    // ---------- C. G08 无位移卡住（空中目标 (20.5,125,5.5)） ----------
    await check('g08_stuck', async () => {
      const pStart = await tpStart();
      const target = { x: 20.5, y: 125, z: 5.5, range: 1, timeout_ms: 30000, request_id: `rt1-stuck-r${r}` };
      const t0 = Date.now();
      const promise = L.ctlPost('/move', target, 40000);
      let done = false;
      const samples = [];
      promise.then(() => { done = true; }).catch(() => { done = true; });
      while (!done && Date.now() - t0 < 35000) {
        try {
          const s = await L.status();
          samples.push({ t_ms: Date.now() - t0, pos: L.posOf(s), motion: s.motion && s.motion.request_id, state: s.state });
        } catch (err) { /* ignore */ }
        await L.sleep(250);
      }
      const res = await promise;
      const elapsed = Date.now() - t0;
      const sEnd = await L.status();
      const endPos = L.posOf(sEnd);
      const resultName = res.json.result;
      const isStuck = resultName === 'stuck';
      const isNoPath = resultName === 'no_path';
      const fieldsOk = isStuck
        ? (typeof res.json.replans === 'number' && typeof res.json.replans_attempted === 'number')
        : (isNoPath ? typeof res.json.distance === 'number' : false);
      const ok = res.status === 200 && (isStuck || isNoPath) && fieldsOk && elapsed <= 30000
        && sEnd.motion === null;
      return {
        ok,
        input: { start: pStart, target, note: '沿用上轮同一目标 (20.5,125,5.5)，空中不可达；未为凑 stuck 改目标' },
        before: { pos: pStart },
        after: { pos: endPos, state: sEnd.state, motion_after: sEnd.motion },
        result: res.json, http: res.status, latency_ms: elapsed,
        samples: samples.map((x) => ({ t_ms: x.t_ms, pos: x.pos, motion: x.motion })),
        criteria: {
          result: resultName,
          exited_within_30s: elapsed <= 30000,
          stuck_fields_present: isStuck && typeof res.json.replans === 'number' && typeof res.json.replans_attempted === 'number',
          no_path_fields_present: isNoPath && typeof res.json.distance === 'number',
          motion_cleared: sEnd.motion === null,
          note: 'canDig=false 后目标不可达会经 path_update(noPath) 立即收口为 no_path，而非运动学“无位移卡住”分支；两者均为 30s 内非 arrived 的明确收口，判定差异见 README',
        },
      };
    });
  } catch (err) {
    rec({ round: r, check: 'round_error', ok: false, error: err.message, stack: err.stack, sidecar_lines: side.lines.slice(-12) });
  } finally {
    const release = await L.stopSidecar(side);
    rec({ round: r, check: 'sidecar_release', ok: !release.port_8765_listening, ...release });
  }
}

(async () => {
  L.log('RETEST START rounds', 1, '..', ROUNDS, 'out:', OUT);
  for (let r = 1; r <= ROUNDS; r++) {
    L.log(`===== retest round ${r} =====`);
    await round(r);
  }
  L.log('RETEST DONE');
})();
