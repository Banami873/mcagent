'use strict';
// Stage D retest-1 驱动（临时，不入库）：G08 角色死亡 3 轮。
// 同一 sidecar 连续 3 轮：tp 回平台起点 -> 发起远距离 /move -> 约 1s 后控制台 kill Mono_official
// -> 核对 /move 以 died 收口、/status 死亡字段、死亡期间 /move 被 409 拒绝 -> 自动重生后 tp 回平台并 /move arrived。
const fs = require('node:fs');
const L = require('./lib.js');

const OUT = 'E:/tmp/hy4-stageD/death-retest-detail.jsonl';
const ROUNDS = Number(process.argv[2] || 3);

function rec(entry) {
  const line = JSON.stringify({ ts: L.nowIso(), ...entry });
  fs.appendFileSync(OUT, line + '\n');
  L.log('REC', entry.round, entry.check, 'ok=' + entry.ok);
}

function brief(s) {
  return {
    state: s.state, connected: s.connected, self: s.self,
    dead: s.dead, death_count: s.death_count, last_death: s.last_death, last_respawn: s.last_respawn,
    motion: s.motion, reconnect_attempt: s.reconnect_attempt, connected_at: s.connected_at,
    disconnect_reason: s.disconnect_reason, manual_exit: s.manual_exit,
  };
}

const START = { x: -4.5, y: 111, z: 5.5 };

async function tpStart(waitMs = 1000) {
  await L.consoleCmd(`tp Mono_official ${START.x} ${START.y} ${START.z}`);
  await L.sleep(waitMs);
  return L.status();
}

(async () => {
  const side = L.startSidecar();
  try {
    const conn = await L.waitFor(async () => {
      const s = await L.status();
      return s.state === 'connected' && s.connected ? s : null;
    }, 20000);
    if (!conn.ok) throw new Error('login failed');
    rec({ round: 0, check: 'login_prereq', ok: true, waited_ms: conn.waited_ms, status: brief(conn.value), sidecar_lines: side.lines.map((x) => ({ t_ms: x.t_ms, line: x.line })) });

    for (let r = 1; r <= ROUNDS; r++) {
      const sideFrom = side.lines.length;
      const markKill = await L.markLog();
      const sPre = await tpStart(1100);
      const prePos = L.posOf(sPre);
      const healthPre = sPre.self ? sPre.self.health : null;
      const deathCountPre = sPre.death_count;

      // 1) 发起远距离 /move（在途）
      const farTarget = { x: 65.5, y: 111, z: 5.5, range: 1, timeout_ms: 60000, request_id: `rt1-death-move-r${r}` };
      const tMove = Date.now();
      const movePromise = L.ctlPost('/move', farTarget, 70000);
      await L.sleep(1000);
      const sInFlight = await L.status();
      const inFlight = {
        t_ms: Date.now() - tMove,
        pos: L.posOf(sInFlight),
        moved_from_start: L.dist(prePos, L.posOf(sInFlight)),
        motion: sInFlight.motion,
      };

      // 2) 控制台 kill，然后紧密轮询 /status 捕获死亡窗口并立即重试 /move
      const tKill = Date.now();
      await L.consoleCmd('kill Mono_official');
      const samples = [];
      let sawDead = false;
      let sawAliveAfterDead = false;
      let retry = null;
      let retrySent = false;
      while (Date.now() - tKill < 4500) {
        let s;
        try { s = await L.status(); } catch (err) { samples.push({ t_ms: Date.now() - tKill, error: err.message }); await L.sleep(10); continue; }
        const t = Date.now() - tKill;
        samples.push({
          t_ms: t, dead: s.dead, death_count: s.death_count, state: s.state,
          health: s.self ? s.self.health : null, pos: L.posOf(s),
          motion: s.motion ? s.motion.request_id : null, last_death: s.last_death, last_respawn: s.last_respawn,
        });
        if (s.dead) sawDead = true;
        if (sawDead && s.dead === false) sawAliveAfterDead = true;
        if (s.dead && !retrySent) {
          retrySent = true;
          const tRetry = Date.now();
          const retryTarget = { x: 0.5, y: 111, z: 5.5, range: 1, timeout_ms: 6000, request_id: `rt1-death-retry-r${r}` };
          const rr = await L.ctlPost('/move', retryTarget, 10000);
          retry = {
            sent_at_ms_after_kill: tRetry - tKill,
            status_seen_dead: true,
            status_snapshot: brief(s),
            input: retryTarget,
            http: rr.status,
            body: rr.json,
            latency_ms: Date.now() - tRetry,
          };
          if (rr.status === 200) {
            // 若窗口已错过被接受，立即叫停并记录，避免残留运动干扰后续核对
            const stop = await L.ctlPost('/stop', { request_id: `rt1-death-retry-stop-r${r}` }, 5000);
            retry.stop_after_unexpected_accept = stop.json;
          }
        }
        if (sawDead && sawAliveAfterDead && retrySent && t > 800) break;
        await L.sleep(10);
      }
      const moveRes = await movePromise;
      const moveElapsed = Date.now() - tMove;
      const moveDoneAfterKillMs = Date.now() - tKill;
      const sAfter = await L.status();
      const killLines = (await L.linesSince(markKill)).filter((l) => /Mono_official|killed|died|respawn/i.test(l));
      const sideLinesAtDeath = side.lines.slice(sideFrom).map((x) => ({ t_ms: x.t_ms, line: x.line }));
      const retry409 = !!retry && retry.http === 409 && retry.body && retry.body.error === 'dead';

      // 3) 重生后：核对 dead=false / last_respawn，再 tp 回平台做一次 /move
      const deadAfter = sAfter.dead;
      const lastRespawn = sAfter.last_respawn;
      const lastDeath = sAfter.last_death;
      const respawnPos = lastRespawn ? { x: lastRespawn.x, y: lastRespawn.y, z: lastRespawn.z } : null;
      const sTp = await tpStart(1100);
      const postStart = L.posOf(sTp);
      const postTarget = { x: 0.5, y: 111, z: 5.5, range: 1, timeout_ms: 20000, request_id: `rt1-death-postmove-r${r}` };
      const tPost = Date.now();
      const postRes = await L.ctlPost('/move', postTarget, 30000);
      const postElapsed = Date.now() - tPost;
      const sPost = await L.status();
      const postEnd = L.posOf(sPost);
      const postDist = L.distToPoint(postEnd, postTarget);

      const coreOk = moveRes.status === 200 && moveRes.json.result === 'died'
        && sAfter.death_count === deathCountPre + 1
        && !!lastDeath && typeof lastDeath.ts === 'number' && typeof lastDeath.x === 'number'
        && !!lastRespawn && typeof lastRespawn.ts === 'number' && typeof lastRespawn.x === 'number'
        && deadAfter === false
        && postRes.status === 200 && postRes.json.result === 'arrived' && postDist !== null && postDist <= 1.0 + 1e-6;
      rec({
        round: r,
        check: 'g08_death',
        ok: coreOk && retry409,
        core_ok: coreOk,
        retry_409_observed: retry409,
        input: { far_target: farTarget, console: 'kill Mono_official at ~1s in-flight', retry_during_dead: { x: 0.5, y: 111, z: 5.5, range: 1 }, post_respawn_move: postTarget },
        before: { pos: prePos, health: healthPre, status: brief(sPre) },
        in_flight: inFlight,
        move_result: moveRes.json, move_http: moveRes.status,
        move_elapsed_ms: moveElapsed, move_settled_after_kill_ms: moveDoneAfterKillMs,
        after_death_status: brief(sAfter),
        retry_during_death: retry,
        death_window: {
          saw_dead_true: sawDead,
          saw_alive_after_dead: sawAliveAfterDead,
          samples_before_and_after_kill: samples,
          sample_count: samples.length,
        },
        post_respawn: {
          tp_back_pos: postStart,
          dead_before_tp: deadAfter,
          last_death: lastDeath,
          last_respawn: lastRespawn,
          last_respawn_pos: respawnPos,
          move_target: postTarget,
          move_result: postRes.json,
          move_http: postRes.status,
          move_latency_ms: postElapsed,
          end_pos: postEnd,
          distance_to_target: postDist,
          end_status: brief(sPost),
        },
        server_lines: killLines,
        sidecar_lines: sideLinesAtDeath,
        criteria: {
          move_result_died: moveRes.json.result === 'died',
          death_count_incremented: sAfter.death_count === deathCountPre + 1,
          last_death_recorded: !!lastDeath,
          last_respawn_recorded: !!lastRespawn,
          dead_false_after_auto_respawn: deadAfter === false,
          retry_http_409_error_dead: retry409,
          post_respawn_move_arrived_within_range: postRes.json.result === 'arrived' && postDist !== null && postDist <= 1.0 + 1e-6,
        },
      });
    }
  } catch (err) {
    rec({ round: 0, check: 'death_error', ok: false, error: err.message, stack: err.stack, sidecar_lines: side.lines.slice(-12) });
  } finally {
    const release = await L.stopSidecar(side);
    rec({ round: 0, check: 'sidecar_release', ok: !release.port_8765_listening, ...release });
  }
})();
