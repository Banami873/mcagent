'use strict';
// Stage D retest-2 驱动（临时，不入库）：只重跑 G01 封闭终点 3 轮。
// 每轮：重设测试准备（forceload/peaceful/day）→ 冷启 sidecar → tp 起点并确认 health 20
// → 重建 3x3x3 封闭石盒 → POST /move → 核对外壳/内空/还原 → 清 forceload → 停 sidecar 并确认 8765 释放。
const fs = require('node:fs');
const L = require('./lib.js');

const OUT = 'E:/tmp/hy4-stageD/retest2-detail.jsonl';
const ROUNDS = Number(process.argv[2] || 3);
const FORCELOAD = '-16 -16 176 32';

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
    dead: s.dead, death_count: s.death_count, motion: s.motion, reconnect_attempt: s.reconnect_attempt,
    connected_at: s.connected_at, disconnect_reason: s.disconnect_reason, manual_exit: s.manual_exit,
  };
}

function closedBoxPositions() {
  const inside = new Set(['20,111,5', '20,112,5']);
  const shell = [];
  for (let x = 19; x <= 21; x++) for (let y = 111; y <= 113; y++) for (let z = 4; z <= 6; z++) {
    if (!inside.has(`${x},${y},${z}`)) shell.push([x, y, z]);
  }
  return { shell, inside: [[20, 111, 5], [20, 112, 5]] };
}

const START = { x: -4.5, y: 111, z: 5.5 };

async function prepareRound(r) {
  const mark = await L.markLog();
  await L.consoleCmd(`forceload add ${FORCELOAD}`);
  await L.consoleCmd('difficulty peaceful');
  await L.consoleCmd('time set day');
  const w = await L.waitFor(async () => {
    const lines = await L.linesSince(mark);
    return lines.some((l) => l.includes('Marked 52 chunks'));
  }, 8000);
  await L.sleep(300);
  const lines = await L.linesSince(mark);
  const prep = {
    forceload_add: FORCELOAD,
    forceload_marked: w.ok,
    lines: lines.filter((l) => /Marked \d+ chunks|difficulty|Set the time|time/i.test(l)),
  };
  rec({ round: r, check: 'round_prepare', ok: w.ok, ...prep });
  return prep;
}

async function tpStartAndCheck() {
  const tpOut = await L.consoleCmd(`tp Mono_official ${START.x} ${START.y} ${START.z}`);
  const w = await L.waitFor(async () => {
    const s = await L.status();
    if (s.state !== 'connected' || !s.connected || !s.self) return null;
    if (s.self.health !== 20) return null;
    const p = L.posOf(s);
    if (!p || L.dist(p, START) > 0.2) return null;
    return s;
  }, 8000);
  await L.sleep(500);
  const s = await L.status();
  return {
    tp_cmd: `tp Mono_official ${START.x} ${START.y} ${START.z}`,
    tp_response: tpOut,
    teleported_ok: w.ok,
    health: s.self ? s.self.health : null,
    health_20: s.self && s.self.health === 20,
    pos: L.posOf(s),
    status: summarizeStatus(s),
  };
}

async function round(r) {
  let roundOk = false;
  try {
    await prepareRound(r);
    const side = L.startSidecar();
    const check = async (name, fn) => {
      const from = side.lines.length;
      try {
        const entry = await fn();
        entry.sidecar_lines = side.lines.slice(from).map((x) => ({ t_ms: x.t_ms, line: x.line }));
        rec({ round: r, check: name, ...entry });
        return entry;
      } catch (err) {
        rec({ round: r, check: name, ok: false, error: err.message, stack: err.stack, sidecar_lines: side.lines.slice(-16) });
        return { ok: false, error: err.message };
      }
    };
    try {
      const conn = await L.waitFor(async () => {
        const s = await L.status();
        return s.state === 'connected' && s.connected && s.self ? s : null;
      }, 20000);
      if (!conn.ok) throw new Error('login failed');
      rec({
        round: r, check: 'login_prereq', ok: true, waited_ms: conn.waited_ms,
        status: summarizeStatus(conn.value),
        sidecar_lines: side.lines.map((x) => ({ t_ms: x.t_ms, line: x.line })),
      });

      const closed = await check('g01_closed_target', async () => {
        const start = await tpStartAndCheck();
        if (!start.teleported_ok || !start.health_20) {
          throw new Error(`start check failed: teleported_ok=${start.teleported_ok} health=${start.health} pos=${JSON.stringify(start.pos)}`);
        }
        const box = closedBoxPositions();
        await L.consoleCmd('fill 19 111 4 21 113 6 minecraft:stone');
        await L.consoleCmd('fill 20 111 5 20 112 5 minecraft:air');
        await L.sleep(300);
        const baseShell = await verifyBlocks(box.shell, 'stone', 'RT2_CLOSEDBASE_OK');
        const baseInside = await verifyBlocks(box.inside, 'air', 'RT2_CLOSEDINSIDE_OK');

        const target = { x: 20.5, y: 111, z: 5.5, range: 1, timeout_ms: 30000, request_id: `rt2-closed-r${r}` };
        const t0 = Date.now();
        const promise = L.ctlPost('/move', target, 40000);
        let done = false;
        const samples = [];
        promise.then(() => { done = true; }).catch(() => { done = true; });
        while (!done && Date.now() - t0 < 36000) {
          try {
            const s = await L.status();
            samples.push({ t_ms: Date.now() - t0, pos: L.posOf(s), motion: s.motion && s.motion.request_id, state: s.state });
          } catch (err) { /* ignore transient status sampling errors */ }
          await L.sleep(150);
        }
        const res = await promise;
        const elapsed = Date.now() - t0;
        const sEnd = await L.status();
        const endPos = L.posOf(sEnd);
        const dist = L.distToPoint(endPos, target);
        const afterShell = await verifyBlocks(box.shell, 'stone', 'RT2_CLOSEDAFTER_OK');
        const afterInside = await verifyBlocks(box.inside, 'air', 'RT2_CLOSEDINSIDEA_OK');
        await L.consoleCmd('fill 19 111 4 21 113 6 minecraft:air');
        const cleanup = await verifyBlocks(box.shell.concat(box.inside), 'air', 'RT2_CLOSEDCLEAN_OK');

        const resultName = res.json.result;
        const criteria = {
          result_no_path: resultName === 'no_path',
          not_arrived: resultName !== 'arrived',
          result_no_stuck: resultName !== 'stuck',
          result_no_timeout: resultName !== 'timeout',
          shell_25_intact: afterShell.ok && afterShell.matched === 25,
          inside_2_intact: afterInside.ok && afterInside.matched === 2,
          within_30s: elapsed <= 30000,
          within_60s: elapsed <= 60000,
          has_distance: typeof res.json.distance === 'number',
          has_reason: typeof res.json.reason === 'string' && res.json.reason.length > 0,
          reason_path_timeout: res.json.reason === 'path_timeout',
        };
        const ok = res.status === 200 && criteria.result_no_path && criteria.within_60s
          && criteria.shell_25_intact && criteria.inside_2_intact && cleanup.ok && criteria.has_distance;
        return {
          ok,
          input: { start, target, enclosure: '3x3x3 stone shell x19..21 y111..113 z4..6, interior air (20,111..112,5)' },
          before: { pos: start.pos, status: start.status, shell: baseShell, inside_air: baseInside },
          after: {
            pos: endPos, dist_to_start: L.dist(start.pos, endPos), distance_to_target: dist,
            shell_after: afterShell, inside_after: afterInside, cleanup,
            final_state: sEnd.state, motion_after: sEnd.motion, health_after: sEnd.self ? sEnd.self.health : null,
          },
          result: res.json, http: res.status, latency_ms: elapsed,
          request: target,
          samples: samples.map((x) => ({ t_ms: x.t_ms, pos: x.pos, motion: x.motion })),
          criteria,
        };
      });
      roundOk = closed.ok === true;

      // 每轮后清 forceload（测下一轮前再按测试准备重新加载）；先记录清理日志。
      const mark = await L.markLog();
      await L.consoleCmd(`forceload remove ${FORCELOAD}`);
      const w = await L.waitFor(async () => {
        const lines = await L.linesSince(mark);
        return lines.some((l) => l.includes('Unmarked 52 chunks'));
      }, 8000);
      await L.sleep(300);
      const lines = await L.linesSince(mark);
      rec({
        round: r, check: 'round_forceload_cleanup', ok: w.ok, forceload_remove: FORCELOAD,
        lines: lines.filter((l) => l.includes('Unmarked') || /forceload/i.test(l)),
      });
    } catch (err) {
      rec({ round: r, check: 'round_error', ok: false, error: err.message, stack: err.stack, sidecar_lines: side.lines.slice(-16) });
    } finally {
      const release = await L.stopSidecar(side);
      rec({ round: r, check: 'sidecar_release', ok: !release.port_8765_listening, ...release });
    }
  } catch (err) {
    rec({ round: r, check: 'round_error', ok: false, error: err.message, stack: err.stack });
  }
  rec({ round: r, check: 'round_summary', ok: roundOk, g01_closed_target_ok: roundOk });
  await L.sleep(600);
}

(async () => {
  fs.writeFileSync(OUT, '');
  L.log('RETEST-2 START rounds', 1, '..', ROUNDS, 'out:', OUT);
  for (let r = 1; r <= ROUNDS; r++) {
    L.log(`===== retest-2 round ${r} =====`);
    await round(r);
  }
  L.log('RETEST-2 DONE');
})().catch((err) => { console.error('RETEST-2 FATAL', err); process.exit(1); });
