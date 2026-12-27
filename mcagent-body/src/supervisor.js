'use strict';

// sidecar 进程监督：拉起 server.js 子进程，异常退出按退避序列重启；收到退出信号时转发给子进程并退出。
// 不引入新依赖；稳定运行超过 stableMs 后重置退避计数，避免偶发崩溃后长期高延迟。
// 用法：npm run start:supervised 或 node src/supervisor.js
// 可选环境变量：MCAGENT_SUPERVISOR_DELAYS_MS（逗号分隔毫秒）、MCAGENT_SUPERVISOR_STABLE_MS、
// MCAGENT_SUPERVISOR_MAX_RESTARTS。

const path = require('node:path');
const { spawn } = require('node:child_process');

const DEFAULT_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const DEFAULT_STABLE_MS = 60000;

function parseDelaysEnv(raw) {
  if (!raw) return null;
  const list = String(raw)
    .split(',')
    .map((item) => Number(item.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
  return list.length > 0 ? list : null;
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
  const rawDelays = Array.isArray(options.delaysMs) ? options.delaysMs : DEFAULT_DELAYS_MS;
  const delaysMs = rawDelays.filter((n) => Number.isFinite(n) && n >= 0);
  const delayList = delaysMs.length > 0 ? delaysMs : DEFAULT_DELAYS_MS;
  const stableMs = Number.isFinite(options.stableMs) && options.stableMs >= 0
    ? options.stableMs : DEFAULT_STABLE_MS;
  const maxRestarts = Number.isFinite(options.maxRestarts) && options.maxRestarts >= 0
    ? options.maxRestarts : Infinity;
  const setTimeoutFn = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const clearTimeoutFn = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const exit = typeof options.exit === 'function' ? options.exit : (code) => process.exit(code);

  let child = null;
  let stopping = false;
  let restartTimer = null;
  let consecutiveFailures = 0;
  let totalRestarts = 0;
  let startedAt = null;
  let lastExit = null;
  let lastDelayMs = null;
  let exited = false;

  function finish(code) {
    if (exited) return;
    exited = true;
    exit(code);
  }

  function scheduleRestart(code, signal) {
    const endedAt = now();
    const ranMs = startedAt === null ? 0 : endedAt - startedAt;
    lastExit = { at: endedAt, code: code ?? null, signal: signal || null, ran_ms: ranMs };
    if (ranMs >= stableMs) consecutiveFailures = 0;
    if (consecutiveFailures >= maxRestarts) {
      log(`giving up after ${totalRestarts} restarts (code=${lastExit.code} signal=${lastExit.signal || 'none'})`);
      finish(1);
      return;
    }
    const delay = delayList[Math.min(consecutiveFailures, delayList.length - 1)];
    consecutiveFailures += 1;
    totalRestarts += 1;
    lastDelayMs = delay;
    log(`child exited code=${lastExit.code} signal=${lastExit.signal || 'none'}; restart #${totalRestarts} in ${delay}ms`);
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
    if (stopping || child) return child;
    startedAt = now();
    let proc;
    try {
      proc = spawnFn(command, args, { stdio: 'inherit', env });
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
    return {
      running: Boolean(child),
      stopping,
      restarts: totalRestarts,
      consecutive_failures: consecutiveFailures,
      last_exit: lastExit,
      last_delay_ms: lastDelayMs,
      delays_ms: delayList.slice(),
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
    delaysMs: parseDelaysEnv(env.MCAGENT_SUPERVISOR_DELAYS_MS) || undefined,
    stableMs: numEnv('MCAGENT_SUPERVISOR_STABLE_MS'),
    maxRestarts: numEnv('MCAGENT_SUPERVISOR_MAX_RESTARTS'),
  });
  process.on('SIGINT', () => supervisor.stop('SIGINT'));
  process.on('SIGTERM', () => supervisor.stop('SIGTERM'));
  supervisor.start();
  return supervisor;
}

if (require.main === module) main();

module.exports = { createSupervisor, parseDelaysEnv, main, DEFAULT_DELAYS_MS, DEFAULT_STABLE_MS };
