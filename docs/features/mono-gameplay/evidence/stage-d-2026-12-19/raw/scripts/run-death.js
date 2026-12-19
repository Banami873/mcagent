'use strict';
// G08 死亡观察（临时驱动，不入库）：控制台 /kill 后观察 sidecar 状态、自动重生、任务处理与重连行为。
// 该测试放在所有其它测试之后，因 sidecar 无主动重生入口；同时顺带观察 kick 后重连的落点/血量。
const fs = require('node:fs');
const L = require('./lib.js');

const OUT = 'E:/tmp/hy4-stageD/death-detail.jsonl';
function rec(entry) {
  const line = JSON.stringify({ ts: L.nowIso(), ...entry });
  fs.appendFileSync(OUT, line + '\n');
  L.log('REC', entry.check, 'ok=' + entry.ok);
}

(async () => {
  const markStart = await L.markLog();
  const side = L.startSidecar();
  try {
    const conn = await L.waitFor(async () => {
      const s = await L.status();
      return s.state === 'connected' && s.connected ? s : null;
    }, 20000);
    if (!conn.ok) throw new Error('connect failed');
    await L.consoleCmd('tp Mono_official -4.5 111 5.5');
    await L.sleep(1200);
    const sBefore = await L.status();
    const markKill = await L.markLog();
    const tKill = Date.now();
    await L.consoleCmd('kill Mono_official');
    const samples = [];
    for (const off of [500, 1500, 3000, 5000, 8000, 12000, 15000]) {
      const wait = tKill + off - Date.now();
      if (wait > 0) await L.sleep(wait);
      const s = await L.status();
      samples.push({
        t_ms: Date.now() - tKill, state: s.state, connected: s.connected, self: s.self,
        motion: s.motion, reconnect_attempt: s.reconnect_attempt, manual_exit: s.manual_exit,
        disconnect_reason: s.disconnect_reason,
      });
    }
    const killLines = (await L.linesSince(markKill)).filter((l) => l.includes('Mono_official') || l.toLowerCase().includes('death') || l.includes('killed') || l.includes('died'));
    const sideLines = side.lines.map((x) => ({ t_ms: x.t_ms, line: x.line }));
    const sAfter = await L.status();
    const health = sAfter.self ? sAfter.self.health : null;
    rec({
      check: 'g08_death',
      ok: false,
      input: { console: 'kill Mono_official' },
      before: { status: sBefore },
      after: { status: sAfter, final_health: health, samples, server_lines: killLines, sidecar_lines: sideLines },
      duration_ms: Date.now() - tKill,
      criteria: {
        sidecar_reports_death_state: Object.prototype.hasOwnProperty.call(sAfter, 'dead') || Object.prototype.hasOwnProperty.call(sAfter, 'death'),
        auto_respawn_within_15s: health !== null && health > 0,
        state_after_kill: sAfter.state,
        health_after_kill: health,
        sidecar_logged_death_event: sideLines.some((x) => /death|died|dead|respawn/i.test(x.line)),
        stops_task_and_notifies: false,
      },
      notes: 'sidecar 无 death/重生/任务状态字段；/status 仅返回 state/connected/self(health)/motion 等。原任务停止与通知无法观察（无在途任务，且 sidecar 不感知死亡）。',
    });

    // 重连行为：死亡状态下被 kick 后自动重连，看重连后的状态/位置/血量
    const markKick = await L.markLog();
    const kickT0 = Date.now();
    await L.consoleCmd('kick Mono_official stage-d-death');
    const sawDisc = await L.waitFor(async () => {
      const s = await L.status();
      return s.state !== 'connected' && s.connected === false && s.manual_exit === false ? s : null;
    }, 8000);
    const sawRe = await L.waitFor(async () => {
      const s = await L.status();
      return s.state === 'connected' && s.connected === true && s.connected_at > kickT0 ? s : null;
    }, 30000);
    const afterRe = [];
    if (sawRe.ok) {
      for (let i = 0; i < 6; i++) {
        await L.sleep(1500);
        const s = await L.status();
        afterRe.push({ t_ms: Date.now() - kickT0, state: s.state, connected: s.connected, self: s.self, pos: L.posOf(s) });
      }
    }
    const sRe = await L.status();
    const kickLines = (await L.linesSince(markKick)).filter((l) => l.includes('Mono_official'));
    rec({
      check: 'g08_death_reconnect',
      ok: sawDisc.ok && sawRe.ok,
      input: { console: 'kick Mono_official stage-d-death' },
      before: { state: sAfter.state, health },
      after: {
        disconnect_seen: sawDisc.ok ? { waited_ms: sawDisc.waited_ms, state: sawDisc.value.state, reason: sawDisc.value.disconnect_reason, reconnect_attempt: sawDisc.value.reconnect_attempt } : null,
        reconnected: sawRe.ok ? { waited_ms: sawRe.waited_ms, pos: L.posOf(sawRe.value), self: sawRe.value.self } : null,
        post_reconnect_samples: afterRe,
        final: { state: sRe.state, connected: sRe.connected, self: sRe.self },
        server_lines: kickLines,
      },
      total_ms: Date.now() - kickT0,
      note: '死亡状态下被踢后的重连表现；用于确认重连是否自动恢复（是否仍在死亡点/是否回到重生点/是否存活）',
    });
  } catch (err) {
    rec({ check: 'death_error', ok: false, error: err.message, stack: err.stack, sidecar_lines: side.lines.slice(-10) });
  } finally {
    const release = await L.stopSidecar(side);
    rec({ check: 'sidecar_release', ok: !release.port_8765_listening, ...release });
  }
})();
