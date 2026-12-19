'use strict';
// 隔离测试服启停 + 控制台驱动（25576 回环 HTTP：POST /cmd、GET /tail）。
// 起一次、批量跑完、再停；不碰 AstrBot 与真实 MC 客户端 java。
const fs = require('node:fs');
const http = require('node:http');
const { spawn } = require('node:child_process');
const cfg = require('./config');
const { log, sleep, tail, portListening, ensureTmp, waitFor, request } = require('./lib');

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function readLog() {
  try { return fs.readFileSync(cfg.LOG_SERVER, 'utf8'); } catch { return ''; }
}

async function start() {
  ensureTmp();
  if (await portListening(cfg.CTRL_PORT)) {
    throw new Error(`端口 ${cfg.CTRL_PORT} 已有服务，拒绝重复启动（不会杀现有进程）`);
  }
  // 先同步清空旧日志，避免读到上一轮残留的 Done 而误判就绪（曾导致 sidecar 早于测试服启动）。
  ensureTmp();
  fs.writeFileSync(cfg.LOG_SERVER, '');
  const out = fs.createWriteStream(cfg.LOG_SERVER, { flags: 'a' });
  const child = spawn(cfg.JAVA, ['-Xms1G', '-Xmx2G', '-jar', 'fabric-server-launch.jar', 'nogui'], {
    cwd: cfg.SERVER_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdout.pipe(out, { end: false });
  child.stderr.pipe(out, { end: false });
  let exited = false;
  child.on('exit', (code, signal) => {
    exited = true;
    out.write(`\n[testkit] server exited code=${code} signal=${signal}\n`);
  });

  const server = http.createServer((req, res) => {
    const remote = req.socket && req.socket.remoteAddress;
    if (remote && !LOOPBACK.has(remote)) { res.writeHead(403).end(); return; }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/cmd') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        try {
          const line = String(JSON.parse(body).line || '');
          if (!line) throw new Error('empty line');
          child.stdin.write(`${line}\n`);
          res.writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ ok: true, line }));
        } catch (err) {
          res.writeHead(400, { 'content-type': 'application/json' })
            .end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/tail') {
      const n = Number(url.searchParams.get('n') || 30);
      const lines = readLog().split(/\r?\n/).filter(Boolean).slice(-n);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ lines }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ ok: true, running: !exited, port: cfg.CTRL_PORT }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.CTRL_PORT, '127.0.0.1', resolve);
  });

  const ready = await waitFor(() => {
    if (exited) throw new Error('server exited during startup');
    return /Done \(/.test(readLog()) ? true : null;
  }, 120000, 'server Done', 500);
  if (!ready.ok) {
    try { child.kill(); } catch { /* ignore */ }
    server.close();
    throw new Error(`测试服启动超时：${ready.last || 'no Done in log'}`);
  }
  log(`测试服就绪（${ready.waited_ms}ms），控制台 127.0.0.1:${cfg.CTRL_PORT}`);
  return { child, server, out, exited: () => exited };
}

async function stop(handle) {
  if (!handle) return { ok: true, note: 'not_started' };
  const t0 = Date.now();
  if (!handle.exited()) {
    await request('POST', `${cfg.CTRL}/cmd`, { line: 'stop' }, 5000);
    await Promise.race([
      new Promise((r) => handle.child.once('exit', r)),
      sleep(15000),
    ]);
  }
  if (!handle.exited()) {
    // 只停我们本轮自己启动的隔离服进程，不碰其它 java。
    try { handle.child.kill(); } catch { /* ignore */ }
    await sleep(300);
  }
  await new Promise((r) => handle.server.close(r));
  try { handle.out.end(); } catch { /* ignore */ }
  return { ok: true, duration_ms: Date.now() - t0 };
}

async function cmd(line, waitMs = 0) {
  const r = await require('./lib').consoleCmd(line);
  if (waitMs) await sleep(waitMs);
  return r;
}

module.exports = { start, stop, cmd, readLog, tail };
