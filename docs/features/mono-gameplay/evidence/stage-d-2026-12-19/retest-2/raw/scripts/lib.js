'use strict';
// Stage D 临时测试驱动公共库（不入库）。只连本机回环：sidecar 8765、测试服控制台 25576。
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs');

const BODY_DIR = 'E:/mcagent/mcagent-body';
const SIDE = 'http://127.0.0.1:8765';
const CTRL = 'http://127.0.0.1:25576';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function log(...a) {
  console.log(`[${nowIso()}]`, ...a);
}

async function ctlPost(path, body, timeoutMs = 60000) {
  const res = await fetch(SIDE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function status() {
  const res = await fetch(SIDE + '/status', { signal: AbortSignal.timeout(3000) });
  return res.json();
}

async function health() {
  const res = await fetch(SIDE + '/health', { signal: AbortSignal.timeout(3000) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function consoleCmd(line) {
  const res = await fetch(CTRL + '/cmd', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ line }),
    signal: AbortSignal.timeout(5000),
  });
  return res.json();
}

async function logLines() {
  const res = await fetch(`${CTRL}/tail?n=200000`, { signal: AbortSignal.timeout(8000) });
  return (await res.json()).lines || [];
}

async function markLog() {
  return (await logLines()).length;
}

async function linesSince(mark) {
  const all = await logLines();
  return all.slice(mark);
}

function posOf(s) {
  return s && s.self ? { x: s.self.x, y: s.self.y, z: s.self.z } : null;
}

function dist(a, b) {
  if (!a || !b) return null;
  return Math.round(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) * 1000) / 1000;
}

function distToPoint(p, t) {
  if (!p) return null;
  return Math.round(Math.hypot(p.x - t.x, p.y - t.y, p.z - t.z) * 1000) / 1000;
}

async function waitFor(pred, timeoutMs, label) {
  const started = Date.now();
  let lastErr = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const v = await pred();
      if (v) return { ok: true, waited_ms: Date.now() - started, value: v };
    } catch (err) { lastErr = err.message; }
    await sleep(100);
  }
  return { ok: false, waited_ms: Date.now() - started, label, lastErr };
}

async function waitForCount(mark, substr, expectedMin, timeoutMs = 6000) {
  const started = Date.now();
  let n = 0;
  while (Date.now() - started < timeoutMs) {
    const lines = await linesSince(mark);
    n = lines.filter((l) => l.includes(substr)).length;
    if (n >= expectedMin) return { ok: true, count: n, waited_ms: Date.now() - started };
    await sleep(250);
  }
  return { ok: false, count: n, waited_ms: Date.now() - started };
}

function startSidecar() {
  const child = spawn(process.execPath, ['src/server.js'], { cwd: BODY_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  const t0 = Date.now();
  const push = (s) => { for (const l of String(s).split(/\r?\n/).filter(Boolean)) lines.push({ t_ms: Date.now() - t0, line: l }); };
  child.stdout.on('data', push);
  child.stderr.on('data', (d) => push(`[stderr] ${d}`));
  return { child, lines };
}

async function stopSidecar(side) {
  if (side.child.exitCode === null) {
    side.child.kill();
    await Promise.race([new Promise((r) => side.child.once('exit', r)), sleep(4000)]);
  }
  await sleep(300);
  let listening = '';
  try {
    listening = execSync('netstat -ano', { encoding: 'utf8' })
      .split(/\r?\n/).filter((l) => /:8765\s/.test(l) && l.includes('LISTENING')).join(' | ');
  } catch (err) { listening = `netstat_error:${err.message}`; }
  return { exit_code: side.child.exitCode, port_8765_listening: listening };
}

module.exports = {
  BODY_DIR, SIDE, CTRL, sleep, nowIso, log, ctlPost, status, health, consoleCmd,
  logLines, markLog, linesSince, posOf, dist, distToPoint, waitFor, waitForCount,
  startSidecar, stopSidecar,
};
