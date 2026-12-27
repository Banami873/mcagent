'use strict';

// 来源：Embark-Ai（https://github.com/Syrthax/Embark-Ai），提交 67734237187315b668204df94d98be9a1ff2f149
// Copyright (c) 2026 Sarthak G，MIT License（见仓库 LICENSE；上游 package.json 写 ISC，以 LICENSE 为准）
// 本项目改动：从多 bot 的 botSupervisor 改写为单 sidecar 进程监督：保留退出原因分类（读取退出原因文件
// 或按退出码/信号推断）、按类指数退避与上限、短时间重启风暴熔断；去掉 TUI/LLM/多 bot 回调；保留原命令行
// 入口与 start:supervised 启动方式；新增链 ID、风暴窗口统计与状态查询。

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const EXIT_REASON_FILE = 'exit_reason.json';

// 各类退出原因的基础退避（毫秒）。
const BASE_BACKOFF_MS = Object.freeze({
  entity_desync: 3000,
  kicked: 20000,
  crash: 30000,
  server_disconnect: 45000,
  unknown_clean: 5000,
  unknown_dirty: 30000,
});

const BACKOFF_MULTIPLIER = 2;
const BACKOFF_CAP_MS = 5 * 60 * 1000;
const STORM_WINDOW_MS = 10 * 60 * 1000;
const STORM_MAX = 5;
const DEFAULT_STABLE_MS = 60000;

function parseDelaysEnv(raw) {
  if (!raw) return null;
  const list = String(raw)
    .split(',')
    .map((item) => Number(item.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
  return list.length > 0 ? list : null;
}

function generateChainId() {
  return crypto.randomBytes(4).toString('hex');
}

function readExitReasonFile(filePath) {
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const obj = JSON.parse(raw);
    try { fs.unlinkSync(filePath); } catch (_) { /* ignore */ }
    return obj && typeof obj === 'object' ? obj : null;
  } catch (_) {
    return null;
  }
}

function classifyExit(exitReason, code, signal, uptimeMs) {
  if (exitReason && typeof exitReason.reason === 'string' && exitReason.reason) {
    if (Object.prototype.hasOwnProperty.call(BASE_BACKOFF_MS, exitReason.reason)) return exitReason.reason;
    return 'unknown_dirty';
  }
  if (signal) return 'crash';
  if (code === 0) return 'unknown_clean';
  return 'unknown_dirty';
}

function createSupervisor(options = {}) {
  const scriptPath = options.scriptPath || path.join(__dirname, 'server.js');
  const command = options.command || process.execPath;
  const args = Array.isArray(options.args) ? options.args : [scriptPath];
  const spawnFn = typeof options.spawn === 'function'
    ? options.spawn
    : (cmd, argv, opts) => spawn(cmd, argv, opts);
  const env = options.env || process.env;
  const log = typeof options.log === 'function' ? options.log : (msg) => console.log(`[supervisor] ${msg}`);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const setTimeoutFn = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const clearTimeoutFn = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const exit = typeof options.exit === 'function' ? options.exit : (code) => process.exit(code);
  const baseBackoffMs = { ...BASE_BACKOFF_MS, ...(options.baseBackoffMs || {}) };
  const backoffMultiplier = Number.isFinite(options.backoffMultiplier) && options.backoffMultiplier > 0
    ? options.backoffMultiplier : BACKOFF_MULTIPLIER;
  const backoffCapMs = Number.isFinite(options.backoffCapMs) && options.backoffCapMs >= 0
    ? options.backoffCapMs : BACKOFF_CAP_MS;
  const stormWindowMs = Number.isFinite(options.stormWindowMs) && options.stormWindowMs > 0
    ? options.stormWindowMs : STORM_WINDOW_MS;
  const stormMax = Number.isFinite(options.stormMax) && options.stormMax > 0
    ? options.stormMax : STORM_MAX;
  const stableMs = Number.isFinite(options.stableMs) && options.stableMs >= 0
    ? options.stableMs : DEFAULT_STABLE_MS;
  const maxRestarts = Number.isFinite(options.maxRestarts) && options.maxRestarts >= 0
    ? options.maxRestarts : Infinity;
  const exitReasonFile = options.exitReasonFile !== undefined
    ? options.exitReasonFile
    : path.join(os.tmpdir(), `mcagent-exit-reason-${process.pid}.json`);
  const readReason = typeof options.readExitReason === 'function'
    ? options.readExitReason
    : () => readExitReasonFile(exitReasonFile);
  const onStorm = typeof options.onStorm === 'function' ? options.onStorm : null;

  let child = null;
  let stopping = false;
  let restartTimer = null;
  let totalRestarts = 0;
  let totalExits = 0;
  let startedAt = null;
  let lastExit = null;
  let lastDelayMs = null;
  let lastReasonClass = null;
  let exited = false;
  let stormTripped = false;
  let chainId = generateChainId();
  const classFailures = {};
  let restartTimestamps = [];

  function finish(code) {
    if (exited) return;
    exited = true;
    exit(code);
  }

  function scheduleRestart(code, signal) {
    const endedAt = now();
    const uptimeMs = startedAt === null ? 0 : endedAt - startedAt;
    const exitReason = readReason();
    const reasonClass = classifyExit(exitReason, code, signal, uptimeMs);
    const base = baseBackoffMs[reasonClass] ?? baseBackoffMs.unknown_dirty;
    lastExit = {
      at: endedAt,
      code: code ?? null,
      signal: signal || null,
      ran_ms: uptimeMs,
      reason_class: reasonClass,
      ...(exitReason ? { reason_detail: exitReason } : {}),
    };
    lastReasonClass = reasonClass;
    totalExits += 1;

    if (uptimeMs >= stableMs) {
      for (const k of Object.keys(classFailures)) delete classFailures[k];
    }
    const attempt = (classFailures[reasonClass] || 0) + 1;
    classFailures[reasonClass] = attempt;
    const delay = Math.min(base * Math.pow(backoffMultiplier, attempt - 1), backoffCapMs);

    restartTimestamps.push(endedAt);
    const cutoff = endedAt - stormWindowMs;
    restartTimestamps = restartTimestamps.filter((t) => t > cutoff);

    if (restartTimestamps.length >= stormMax) {
      stormTripped = true;
      lastDelayMs = null;
      log(`restart storm detected: ${restartTimestamps.length} restarts in ${stormWindowMs}ms (reason=${reasonClass} code=${lastExit.code} signal=${lastExit.signal || 'none'}); halting`);
      if (onStorm) {
        try { onStorm({ chainId, reasonClass, restartsInWindow: restartTimestamps.length, restartCount: totalRestarts }); } catch (_) { /* ignore */ }
      }
      finish(1);
      return;
    }

    if (totalRestarts >= maxRestarts) {
      lastDelayMs = null;
      log(`giving up after ${totalRestarts} restarts (reason=${reasonClass} code=${lastExit.code} signal=${lastExit.signal || 'none'})`);
      finish(1);
      return;
    }

    totalRestarts += 1;
    lastDelayMs = delay;
    log(`child exited reason=${reasonClass} code=${lastExit.code} signal=${lastExit.signal || 'none'} ran=${uptimeMs}ms; restart #${totalRestarts} in ${delay}ms`);
    restartTimer = setTimeoutFn(() => {
      restartTimer = null;
      start();
    }, delay);
  }

  function onExit(proc, code, signal) {
    if (child !== proc) return;
    child = null;
    if (stopping) {
      log(`child stopped code=${code ?? 'null'} signal=${signal || 'none'}`);
      finish(0);
      return;
    }
    scheduleRestart(code, signal);
  }

  function start() {
    if (stopping || child || stormTripped) return child;
    startedAt = now();
    const childEnv = {
      ...env,
      ...(exitReasonFile ? { MCAGENT_EXIT_REASON_FILE: exitReasonFile } : {}),
      MCAGENT_RECOVERY_CHAIN_ID: chainId,
    };
    let proc;
    try {
      proc = spawnFn(command, args, { stdio: 'inherit', env: childEnv });
    } catch (err) {
      log(`spawn failed: ${err && err.message ? err.message : String(err)}`);
      scheduleRestart(1, null);
      return null;
    }
    child = proc;
    let errored = false;
    if (proc && typeof proc.on === 'function') {
      proc.on('exit', (code, signal) => onExit(proc, code, signal));
      proc.on('error', (err) => {
        if (errored) return;
        errored = true;
        log(`child error: ${err && err.message ? err.message : String(err)}`);
        if (child === proc) onExit(proc, 1, null);
      });
    }
    return proc;
  }

  function stop(signal = 'SIGTERM') {
    stopping = true;
    if (restartTimer) {
      clearTimeoutFn(restartTimer);
      restartTimer = null;
    }
    const proc = child;
    if (!proc) {
      finish(0);
      return;
    }
    try {
      if (typeof proc.kill === 'function') proc.kill(signal);
    } catch (err) {
      log(`kill failed: ${err && err.message ? err.message : String(err)}`);
    }
  }

  function status() {
    const cutoff = now() - stormWindowMs;
    const inWindow = restartTimestamps.filter((t) => t > cutoff).length;
    return {
      running: Boolean(child),
      stopping,
      restarts: totalRestarts,
      exits: totalExits,
      last_exit: lastExit,
      last_delay_ms: lastDelayMs,
      reason_class: lastReasonClass,
      chain_id: chainId,
      restarts_in_window: inWindow,
      storm_tripped: stormTripped,
      storm_window_ms: stormWindowMs,
      storm_max: stormMax,
      base_backoff_ms: { ...baseBackoffMs },
      backoff_cap_ms: backoffCapMs,
      stable_ms: stableMs,
      max_restarts: maxRestarts === Infinity ? null : maxRestarts,
    };
  }

  return { start, stop, status };
}

function main() {
  const env = process.env;
  const numEnv = (name) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  const supervisor = createSupervisor({
    stableMs: numEnv('MCAGENT_SUPERVISOR_STABLE_MS'),
    maxRestarts: numEnv('MCAGENT_SUPERVISOR_MAX_RESTARTS'),
    stormMax: numEnv('MCAGENT_SUPERVISOR_STORM_MAX'),
    stormWindowMs: numEnv('MCAGENT_SUPERVISOR_STORM_WINDOW_MS'),
    backoffCapMs: numEnv('MCAGENT_SUPERVISOR_BACKOFF_CAP_MS'),
  });
  process.on('SIGINT', () => supervisor.stop('SIGINT'));
  process.on('SIGTERM', () => supervisor.stop('SIGTERM'));
  supervisor.start();
  return supervisor;
}

if (require.main === module) main();

module.exports = {
  createSupervisor,
  parseDelaysEnv,
  classifyExit,
  main,
  BASE_BACKOFF_MS,
  BACKOFF_MULTIPLIER,
  BACKOFF_CAP_MS,
  STORM_WINDOW_MS,
  STORM_MAX,
  DEFAULT_STABLE_MS,
  EXIT_REASON_FILE,
};
