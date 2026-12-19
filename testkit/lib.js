'use strict';
// 回环 HTTP、控制台、JSONL 与等待工具。只连 127.0.0.1，不读真实会话/令牌。
const fs = require('node:fs');
const path = require('node:path');
const cfg = require('./config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
function log(...a) { console.log(`[${nowIso()}]`, ...a); }

async function request(method, url, body, timeoutMs = 10000) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 200) }; }
    return { status: res.status, json, duration_ms: Date.now() - t0 };
  } catch (err) {
    return { status: 0, json: { error: 'transport_error', detail: err.message }, duration_ms: Date.now() - t0 };
  }
}

const side = (method, route, body, timeoutMs) => request(method, cfg.SIDE + route, body, timeoutMs);
const ctl = (method, route, body, timeoutMs) => request(method, cfg.CTRL + route, body, timeoutMs);

const status = async () => (await side('GET', '/status', undefined, 3000)).json;
const health = () => side('GET', '/health', undefined, 3000);
const consoleCmd = (line) => ctl('POST', '/cmd', { line }, 5000);
const tail = async (n = 200) => {
  const r = await ctl('GET', `/tail?n=${n}`, undefined, 8000);
  return Array.isArray(r.json && r.json.lines) ? r.json.lines : [];
};
const markLog = async () => (await tail(200000)).length;
const linesSince = async (mark) => (await tail(200000)).slice(mark);

async function waitFor(pred, timeoutMs, label, intervalMs = 100) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      last = await pred();
      if (last) return { ok: true, waited_ms: Date.now() - t0, value: last };
    } catch (err) { last = err.message; }
    await sleep(intervalMs);
  }
  return { ok: false, waited_ms: Date.now() - t0, label, last };
}

async function portListening(port) {
  const r = await request('GET', `http://127.0.0.1:${port}/__probe__`, undefined, 500);
  return r.status !== 0;
}

function ensureTmp() { fs.mkdirSync(cfg.TMP, { recursive: true }); }
function writeJsonl(file, rows) {
  ensureTmp();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}
function appendJsonl(file, row) {
  ensureTmp();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + '\n');
}

// 状态快照只保留测试所需字段；不写 QQ/OpenID/令牌/真实会话。
function snapshot(s) {
  if (!s || typeof s !== 'object') return null;
  return {
    state: s.state || null,
    connected: s.connected ?? null,
    dead: s.dead ?? null,
    self: s.self ? { x: s.self.x, y: s.self.y, z: s.self.z, health: s.self.health, food: s.self.food } : null,
    motion: s.motion ? { type: s.motion.type, player: s.motion.player || null, distance: s.motion.distance ?? null } : null,
    players: Array.isArray(s.players) ? s.players.slice() : [],
  };
}

module.exports = {
  cfg, sleep, nowIso, log, request, side, ctl, status, health, consoleCmd,
  tail, markLog, linesSince, waitFor, portListening, ensureTmp,
  writeJsonl, appendJsonl, snapshot,
};
