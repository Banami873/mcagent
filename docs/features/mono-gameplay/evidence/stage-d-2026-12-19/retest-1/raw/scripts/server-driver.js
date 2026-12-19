'use strict';
// 临时测试驱动（不入库）：启动隔离测试服并把控制台命令经回环 HTTP 送入 java stdin。
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');

const SERVER_DIR = 'E:/mcagent/tools/testserver';
const JAVA = 'E:/tools/mcenv/zulu25.32.21-ca-jdk25.0.2-win_x64/bin/java.exe';
const LOG = 'E:/tmp/hy4-stageD/server.log';

const out = fs.createWriteStream(LOG, { flags: 'w' });
const child = spawn(JAVA, ['-Xms1G', '-Xmx2G', '-jar', 'fabric-server-launch.jar', 'nogui'], {
  cwd: SERVER_DIR,
  stdio: ['pipe', 'pipe', 'pipe'],
});
child.stdout.pipe(out, { end: false });
child.stderr.pipe(out, { end: false });
child.on('exit', (code, signal) => {
  out.write(`\n[driver] server exited code=${code} signal=${signal}\n`);
  process.exit(0);
});

const server = http.createServer((req, res) => {
  const remote = req.socket.remoteAddress;
  if (!['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(remote)) {
    res.writeHead(403).end();
    return;
  }
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'POST' && url.pathname === '/cmd') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const { line } = JSON.parse(body);
        child.stdin.write(`${String(line)}\n`);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, line }));
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/tail') {
    const n = Number(url.searchParams.get('n') || 30);
    const text = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '';
    const lines = text.split(/\r?\n/).filter(Boolean).slice(-n);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ lines }));
    return;
  }
  res.writeHead(404).end();
});
server.listen(25576, '127.0.0.1', () => console.log('[driver] listening 127.0.0.1:25576'));
