'use strict';
// sidecar 启停：一个会话内顺序跑完所有 HTTP 检查，再停。只监听 127.0.0.1:8765。
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const cfg = require('./config');
const { log, sleep, health, status, waitFor, portListening, ensureTmp } = require('./lib');

async function start({ connectTimeoutMs = 30000, waitConnected = true } = {}) {
  ensureTmp();
  if (await portListening(cfg.SIDE_PORT)) {
    throw new Error(`端口 ${cfg.SIDE_PORT} 已监听，拒绝重复启动 sidecar（不会杀现有进程）`);
  }
  const out = fs.createWriteStream(cfg.LOG_SIDECAR, { flags: 'w' });
  const lines = [];
  const t0 = Date.now();
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: cfg.BODY_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const push = (s) => {
    for (const l of String(s).split(/\r?\n/).filter(Boolean)) {
      lines.push({ t_ms: Date.now() - t0, line: l });
      out.write(l + '\n');
    }
  };
  child.stdout.on('data', push);
  child.stderr.on('data', (d) => push(`[stderr] ${d}`));

  const handle = { child, lines, out, started_at: Date.now() };
  const listening = await waitFor(async () => (await health()).status === 200 ? true : null, 10000, 'sidecar health', 100);
  if (!listening.ok) {
    try { child.kill(); } catch { /* ignore */ }
    out.end();
    throw new Error(`sidecar 未监听 ${cfg.SIDE_PORT}: ${listening.last}`);
  }
  if (waitConnected) {
    const conn = await waitFor(async () => {
      const s = await status();
      return s && s.state === 'connected' && s.connected === true ? s : null;
    }, connectTimeoutMs, 'sidecar connected', 150);
    if (!conn.ok) {
      try { child.kill(); } catch { /* ignore */ }
      out.end();
      throw new Error(`sidecar 未连上隔离测试服: ${JSON.stringify(conn.last)}`);
    }
    log(`sidecar 就绪（${conn.waited_ms}ms），会话单次使用`);
  }
  return handle;
}

async function stop(handle) {
  if (!handle) return { ok: true, note: 'not_started' };
  const t0 = Date.now();
  if (handle.child.exitCode === null) {
    handle.child.kill();
    await Promise.race([
      new Promise((r) => handle.child.once('exit', r)),
      sleep(4000),
    ]);
  }
  await sleep(200);
  try { handle.out.end(); } catch { /* ignore */ }
  const still = await portListening(cfg.SIDE_PORT);
  return { ok: !still, exit_code: handle.child.exitCode, port_8765_listening: still, duration_ms: Date.now() - t0 };
}

module.exports = { start, stop };
