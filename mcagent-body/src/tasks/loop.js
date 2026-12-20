'use strict';

const { TaskError } = require('./errors');

const RESULT_STATUSES = new Set(['succeeded', 'failed', 'blocked', 'cancelled', 'preempted']);
const DEFAULT_LOOP = Object.freeze({ maxIterations: 100, noProgressLimit: 3, maxConsecutiveFailures: 2 });

function abortResult(signal) {
  if (!signal || !signal.aborted) return null;
  const reason = signal.reason;
  if (reason === 'preempted') return { status: 'preempted', reason: 'preempted' };
  if (reason === 'timeout') return { status: 'blocked', reason: 'timeout' };
  if (reason === 'cancelled') return { status: 'cancelled', reason: 'cancelled' };
  return { status: 'cancelled', reason: typeof reason === 'string' && reason ? reason : 'cancelled' };
}

function normalizeSignature(sig) {
  if (typeof sig === 'string') return sig;
  if (typeof sig === 'number' || typeof sig === 'boolean') return String(sig);
  if (sig && typeof sig === 'object') {
    try {
      const text = JSON.stringify(sig);
      if (typeof text === 'string') return text;
    } catch (_) {
      // 落到下方统一报错
    }
  }
  throw new TaskError('invalid_params', 'checkpoint 需要可序列化的状态签名');
}

function createGuard(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TaskError('invalid_params', 'loop 选项必须为对象');
  }
  const readInt = (key, fallback, min) => {
    const value = options[key] === undefined ? fallback : options[key];
    if (!Number.isInteger(value) || value < min) {
      throw new TaskError('invalid_params', `${key} 必须为大于等于 ${min} 的整数`);
    }
    return value;
  };
  const opts = {
    maxIterations: readInt('maxIterations', DEFAULT_LOOP.maxIterations, 1),
    noProgressLimit: readInt('noProgressLimit', DEFAULT_LOOP.noProgressLimit, 1),
    maxConsecutiveFailures: readInt('maxConsecutiveFailures', DEFAULT_LOOP.maxConsecutiveFailures, 0),
  };
  let history = [];
  return {
    opts,
    iterations: 0,
    stalled: 0,
    lastFailure: null,
    failureCount: 0,
    checkpointedThisIteration: false,
    oscillating: false,
    beginIteration() {
      this.iterations += 1;
      this.checkpointedThisIteration = false;
      this.oscillating = false;
    },
    // 只有与上一次不同的签名才算“已核对的新进展”；重复同一签名继续累计停滞。
    checkpoint(sig) {
      const normalized = normalizeSignature(sig);
      if (history.length > 0 && history[history.length - 1] === normalized) return false;
      history.push(normalized);
      if (history.length > 32) history = history.slice(-32);
      this.checkpointedThisIteration = true;
      return true;
    },
    endIteration() {
      if (this.checkpointedThisIteration) this.stalled = 0;
      else this.stalled += 1;
      const n = history.length;
      if (n >= 4) {
        const a = history[n - 4];
        const b = history[n - 3];
        const c = history[n - 2];
        const d = history[n - 1];
        if (a === c && b === d && a !== b) this.oscillating = true;
      }
    },
    historyView() {
      return history.slice(-4);
    },
  };
}

function guardBlocked(guard) {
  if (guard.oscillating) {
    return { status: 'blocked', reason: 'oscillation', detail: { states: guard.historyView() }, iterations: guard.iterations };
  }
  if (guard.stalled >= guard.opts.noProgressLimit) {
    return { status: 'blocked', reason: 'no_progress', iterations: guard.iterations };
  }
  return null;
}

// 标准回路守卫：每次迭代观察→决定→执行→核对；无进展、振荡、连续失败、上限、取消统一在此收口。
// body 返回带合法 status 的结果对象即结束循环；返回其他值继续下一轮；抛错按失败计数并重试。
async function runLoop(ctx, options, body) {
  if (typeof body !== 'function') throw new TaskError('invalid_params', 'loop body 必须为函数');
  const opts = options || {};
  const guard = opts.__guard ? opts.__guard : createGuard(opts);
  for (;;) {
    if (guard.iterations >= guard.opts.maxIterations) {
      return { status: 'blocked', reason: 'max_iterations', iterations: guard.iterations };
    }
    const preAbort = abortResult(ctx.signal);
    if (preAbort) return preAbort;
    guard.beginIteration();
    let outcome;
    try {
      outcome = await body({ iteration: guard.iterations, guard, ctx });
    } catch (err) {
      const code = err && err.code ? err.code : null;
      if (code === 'cancelled') return { status: 'cancelled', reason: 'cancelled' };
      if (code === 'preempted') return { status: 'preempted', reason: 'preempted' };
      if (code === 'timeout') return { status: 'blocked', reason: 'timeout' };
      const key = code || (err && err.message) || 'error';
      if (guard.lastFailure === key) guard.failureCount += 1;
      else {
        guard.lastFailure = key;
        guard.failureCount = 1;
      }
      if (guard.failureCount > guard.opts.maxConsecutiveFailures) {
        return {
          status: 'blocked',
          reason: 'repeated_failure',
          detail: { code: key, attempts: guard.failureCount },
          iterations: guard.iterations,
        };
      }
      guard.endIteration();
      const blocked = guardBlocked(guard);
      if (blocked) return blocked;
      continue;
    }
    if (outcome && typeof outcome === 'object' && typeof outcome.status === 'string' && RESULT_STATUSES.has(outcome.status)) {
      const abortedNow = abortResult(ctx.signal);
      if (abortedNow && outcome.status !== 'cancelled' && outcome.status !== 'preempted') return abortedNow;
      return outcome;
    }
    guard.lastFailure = null;
    guard.failureCount = 0;
    guard.endIteration();
    const blocked = guardBlocked(guard);
    if (blocked) return blocked;
  }
}

module.exports = { runLoop, createGuard, normalizeSignature, abortResult, RESULT_STATUSES };
