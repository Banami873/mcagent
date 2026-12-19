'use strict';
// testkit CLI：server-start / server-stop / reset / smoke / accept。
// 只连本机回环；不碰 AstrBot（PID 45248）与真实 MC 客户端 java；同一时间只一个 mono。
const fs = require('node:fs');
const path = require('node:path');
const cfg = require('./config');
const { log, side, status, waitFor, portListening, appendJsonl, nowIso } = require('./lib');
const serverDriver = require('./server-driver');
const sidecarCtl = require('./sidecar');
const { reset } = require('./reset');
const follower = require('./lib/follower');
const { run } = require('./runner');

function parseArgs(argv) {
  const cmd = argv[0] || 'smoke';
  const opts = { out: null, rounds: null, fullWait: false, noFollower: false };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out') opts.out = argv[++i];
    else if (a === '--rounds') opts.rounds = Number(argv[++i]);
    else if (a === '--full-wait') opts.fullWait = true;
    else if (a === '--no-follower') opts.noFollower = true;
    else throw new Error(`未知参数：${a}`);
  }
  return { cmd, opts };
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  if (cmd === 'server-start') {
    const h = await serverDriver.start();
    log(`server-start ok，PID=${h.child.pid}`);
    return;
  }
  if (cmd === 'server-stop') {
    log('server-stop 需要本轮启动句柄；请用 smoke/accept 自动清理，或手工在测试服控制台输入 stop');
    return;
  }
  if (cmd === 'reset') {
    const h = await serverDriver.start();
    try { log(JSON.stringify(await reset({}), null, 2)); } finally { await serverDriver.stop(h); }
    return;
  }
  if (!['smoke', 'accept'].includes(cmd)) throw new Error(`未知命令：${cmd}`);

  const mode = cfg.MODES[cmd];
  const rounds = opts.rounds ?? mode.rounds;
  const fullWait = opts.fullWait || mode.fullWait;
  const outDir = opts.out || path.resolve(cfg.ROOT, '..', 'docs/features/mono-gameplay/evidence/l1-smoke-toolkit-2026-12-19');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'results.jsonl');
  const summaryFile = path.join(outDir, 'summary.json');

  const t0 = Date.now();
  let server = null;
  let sideHandle = null;
  let bot = null;
  try {
    if (await portListening(cfg.SIDE_PORT) || await portListening(cfg.CTRL_PORT)) {
      throw new Error('8765/25576 已有监听：先停掉本轮遗留进程，不会自动杀别人');
    }
    server = await serverDriver.start();
    sideHandle = await sidecarCtl.start({ waitConnected: false });

    // 未连接 409：sidecar 刚监听、角色尚未 spawn 时只读一次。
    const pre = await side('GET', '/inventory', undefined, 3000);
    appendJsonl(outFile, {
      route: 'GET /inventory', case: 'not_connected_409', round: 0,
      input: 'sidecar 监听后、角色 spawn 前 GET /inventory',
      http_status: pre.status, response: pre.json,
      state_before: { state: 'connecting' },
      state_after: { state: 'connecting' },
      duration_ms: pre.duration_ms,
      result: pre.status === 409 && pre.json && pre.json.error === 'not_connected' ? '通过' : '失败',
      notes: `期望 409 not_connected，实际 ${pre.status} ${JSON.stringify(pre.json)}`,
    });

    const conn = await waitFor(async () => {
      const s = await status();
      return s && s.state === 'connected' && s.connected === true ? true : null;
    }, 30000, 'connected', 150);
    if (!conn.ok) throw new Error('sidecar 未能连上隔离测试服');

    if (!opts.noFollower) {
      try { bot = await follower.start(); } catch (err) { log(`辅助角色不可用：${err.message}`); }
    }
    const followerOnline = Boolean(bot) && Array.isArray((await status()).players)
      && (await status()).players.includes('TestFollower');

    log('快速重置测试世界…');
    await reset({});

    const { summary } = await run({ outFile, rounds, fullWait, followerOnline, sidecarHandle: sideHandle });
    summary.mode = cmd;
    summary.follower_online = followerOnline;
    summary.wall_clock_ms = Date.now() - t0;
    fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + '\n');
    log('SUMMARY', JSON.stringify(summary));
  } finally {
    if (bot) await follower.stop(bot);
    if (sideHandle) log('sidecar stop', JSON.stringify(await sidecarCtl.stop(sideHandle)));
    if (server) log('server stop', JSON.stringify(await serverDriver.stop(server)));
    log(`总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s，证据 ${outFile}`);
  }
}

main().catch((err) => { console.error(`[testkit] ${err.stack || err.message}`); process.exitCode = 1; });
