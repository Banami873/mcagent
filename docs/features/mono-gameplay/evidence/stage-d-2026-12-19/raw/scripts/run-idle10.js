'use strict';
// G01 连续在线 10 分钟（临时驱动，不入库）。单角色在线，每 30s 查 /status 与控制台 list。
const fs = require('node:fs');
const L = require('./lib.js');

const OUT = 'E:/tmp/hy4-stageD/idle10-detail.jsonl';
const TOTAL_MS = 10 * 60 * 1000;
const INTERVAL_MS = 30 * 1000;

function rec(entry) {
  const line = JSON.stringify({ ts: L.nowIso(), ...entry });
  fs.appendFileSync(OUT, line + '\n');
  L.log('REC', entry.check, 'ok=' + entry.ok);
}

(async () => {
  const markBefore = await L.markLog();
  const side = L.startSidecar();
  let release = null;
  try {
    const t0 = Date.now();
    const conn = await L.waitFor(async () => {
      const s = await L.status();
      return s.state === 'connected' && s.connected ? s : null;
    }, 20000);
    if (!conn.ok) throw new Error('connect failed');
    await L.consoleCmd('tp Mono_official -4.5 111 5.5');
    await L.sleep(1200);
    const s0 = await L.status();
    const startAt = Date.now();
    const startIso = L.nowIso();
    const startConnectedAt = s0.connected_at;
    const samples = [];
    const takeSample = async (label) => {
      const s = await L.status();
      await L.consoleCmd('list');
      await L.sleep(600);
      const tail = await L.linesSince(markBefore);
      const listLines = tail.filter((l) => l.includes('players online'));
      const listLine = listLines.length ? listLines[listLines.length - 1] : null;
      const smp = {
        label, t_s: Math.round((Date.now() - startAt) / 100) / 10, ts: L.nowIso(),
        state: s.state, connected: s.connected, connected_at: s.connected_at, self: s.self,
        players: s.players, reconnect_attempt: s.reconnect_attempt, manual_exit: s.manual_exit,
        list_line: listLine,
      };
      samples.push(smp);
      return smp;
    };
    const first = await takeSample('t0');
    for (let i = 1; i <= 20; i++) {
      const target = startAt + i * INTERVAL_MS;
      const wait = target - Date.now();
      if (wait > 0) await L.sleep(wait);
      const smp = await takeSample(`t${i * 30}s`);
      if (i % 5 === 0) L.log(`sample ${i * 30}s state=${smp.state} connected=${smp.connected} list=${smp.list_line}`);
    }
    const endAt = Date.now();
    const sEnd = await L.status();
    const endIso = L.nowIso();
    const lines = await L.linesSince(markBefore);
    const joinLines = lines.filter((l) => l.includes('Mono_official') && (l.includes('logged in') || l.includes('joined the game')));
    const dropLines = lines.filter((l) => l.includes('Mono_official') && (l.includes('lost connection') || l.includes('left the game')));
    const listUnique = [...new Set(samples.map((x) => x.list_line))];
    const allConnected = samples.every((x) => x.state === 'connected' && x.connected === true && x.players.length === 1 && x.players[0] === 'Mono_official');
    const allListOne = samples.every((x) => x.list_line && /There are 1 of a max of 8 players online: Mono_official\s*$/.test(x.list_line));
    const sameConnection = samples.every((x) => x.connected_at === startConnectedAt);
    const allAlive = samples.every((x) => x.self && typeof x.self.health === 'number' && x.self.health > 0);
    const healthMin = Math.min(...samples.map((x) => (x.self && x.self.health) || 0));
    const posKey = (x) => `${x.self.x},${x.self.y},${x.self.z}`;
    const posStable = new Set(samples.map(posKey)).size === 1;
    const deathLines = lines.filter((l) => /Mono_official (was slain|was killed|died|drowned|fell|blew up|burned|starved|hit the ground|withered|shot|was shot|experienced kinetic)/i.test(l) || /Mono_official was slain/i.test(l));
    rec({
      check: 'g01_online_10min',
      ok: allConnected && allListOne && sameConnection && joinLines.length === 2 && dropLines.length === 0
        && allAlive && posStable && deathLines.length === 0
        && samples.length === 21 && (endAt - startAt) >= TOTAL_MS,
      input: { duration_ms: TOTAL_MS, interval_ms: INTERVAL_MS, console_list_each_sample: true },
      before: { pos: L.posOf(s0), connected_at: startConnectedAt, state: s0.state },
      after: { pos: L.posOf(sEnd), state: sEnd.state, connected: sEnd.connected, connected_at: sEnd.connected_at, ts: endIso },
      start_iso: startIso, end_iso: endIso, start_epoch_ms: startAt, end_epoch_ms: endAt,
      duration_ms: endAt - startAt,
      sample_count: samples.length,
      samples,
      distinct_list_lines: listUnique,
      server: { join_lines: joinLines, drop_lines: dropLines, death_lines: deathLines },
      criteria: {
        all_samples_connected: allConnected,
        all_samples_list_only_one_mono: allListOne,
        same_connection_whole_period: sameConnection,
        join_lines_2: joinLines.length === 2,
        drop_lines_0: dropLines.length === 0,
        all_samples_alive: allAlive,
        health_min: healthMin,
        position_stable_all_samples: posStable,
        death_lines_0: deathLines.length === 0,
      },
    });

    // 结束后手动退出，顺带记录退出后服务端无再登录
    const markQuit = await L.markLog();
    const quit = await L.ctlPost('/quit', {}, 5000);
    await L.sleep(3000);
    const quitLines = await L.linesSince(markQuit);
    rec({
      check: 'g01_exit_after_10min',
      ok: quit.status === 200 && quit.json.manual_exit === true,
      input: { http: 'POST /quit {}' },
      before: { state: 'connected', pos: L.posOf(sEnd) },
      after: { http: quit, server_lines: quitLines.filter((l) => l.includes('Mono_official')) },
      note: '角色退出后 QQ 查服是否返回新状态：依赖运行中的 AstrBot/QQ 会话，本任务未操作，见汇总表（未验证/阻塞）',
    });
  } catch (err) {
    rec({ check: 'idle_error', ok: false, error: err.message, stack: err.stack });
  } finally {
    release = await L.stopSidecar(side);
    rec({ check: 'sidecar_release', ok: !release.port_8765_listening, ...release });
  }
})();
