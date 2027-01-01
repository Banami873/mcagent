'use strict';

const { TaskError } = require('./errors');
const { ALLOWED_PRIORITIES, DEFAULT_TIMEOUT_MS } = require('./registry');
const { runLoop, createGuard, normalizeSignature, abortResult, RESULT_STATUSES } = require('./loop');
const { createRemedyPolicy, createRemedyState } = require('./remedy');
const {
  resolveResultTextConfig,
  buildTaskSummary,
  classifyFailure,
  isVerifiedResult,
} = require('./result-text');
const journal = require('../capabilities/journal');

const MAX_ESCALATE_OPTIONS = 4;
const MAX_RETAINED_RUNS = 256;
const MAX_RESULT_DATA_CHARS = 12000;

function abortErrorFor(signal, fallback = 'cancelled') {
  const reason = signal && signal.aborted ? signal.reason : fallback;
  if (reason === 'preempted') return new TaskError('preempted', '任务被抢占');
  if (reason === 'timeout') return new TaskError('timeout', '任务超时');
  return new TaskError('cancelled', '任务已取消');
}

function normalizeTaskResult(out) {
  if (out === undefined || out === null) return { status: 'succeeded' };
  if (typeof out === 'object' && typeof out.status === 'string' && RESULT_STATUSES.has(out.status)) return out;
  return { status: 'failed', reason: 'invalid_result' };
}

// Node 任务内核：注册表（由 registry 提供）、单身体租约、优先级抢占与重入、
// 取消传播、任务树（ctx.task）、回路守卫（ctx.loop）与有序事件。
// 只做执行仲裁与守卫，不做权限判断、不调用模型、不直接碰 mineflayer；
// 原子能力通过注入的 options.act(name, params, meta) 执行，观察通过 options.observe(meta)。
function createKernel(options = {}) {
  const registry = options.registry;
  if (!registry || typeof registry.get !== 'function' || typeof registry.validate !== 'function') {
    throw new TaskError('invalid_kernel', 'createKernel 需要 registry');
  }
  const actuator = options.act;
  const observer = options.observe;
  const ledger = options.ledger || null;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const settleMs = options.settleMs === undefined ? 200 : options.settleMs;
  const maxDepth = options.maxDepth === undefined ? 8 : options.maxDepth;
  const eventLimit = options.eventLimit === undefined ? 1000 : options.eventLimit;
  if (typeof settleMs !== 'number' || !Number.isFinite(settleMs) || settleMs < 0) {
    throw new TaskError('invalid_kernel', 'settleMs 必须为非负数');
  }
  if (!Number.isInteger(maxDepth) || maxDepth < 1) throw new TaskError('invalid_kernel', 'maxDepth 必须为正整数');
  const caps = options.capabilities instanceof Set ? new Set(options.capabilities) : new Set(options.capabilities || []);
  const resultText = resolveResultTextConfig(options.resultText);
  const remedyPolicy = options.remedy === undefined ? createRemedyPolicy() : options.remedy;
  if (
    typeof remedyPolicy !== 'function' &&
    !(remedyPolicy && typeof remedyPolicy === 'object' && typeof remedyPolicy.resolve === 'function')
  ) {
    throw new TaskError('invalid_kernel', 'options.remedy 必须提供 resolve(reason, info, state)');
  }

  const listeners = new Set();
  const eventLog = [];
  let seq = 0;
  let active = null;
  const suspended = [];
  const runs = new Map();
  let lock = Promise.resolve();
  let writeClaim = null;
  let writeSeq = 0;

  // 串行化状态迁移：fn 返回 { promise } 时只等待迁移本身，不等待整段任务执行。
  function serial(fn) {
    const next = lock.then(() => fn());
    lock = next.then(() => undefined, () => undefined);
    return next;
  }

  function enqueue(fn) {
    serial(fn).catch(() => {});
  }

  function emit(type, fields = {}) {
    seq += 1;
    const ev = { seq, type, at: now(), ...fields };
    eventLog.push(ev);
    if (eventLog.length > eventLimit) eventLog.shift();
    for (const listener of [...listeners]) {
      try {
        listener(ev);
      } catch (_) {
        // 监听器异常不影响内核
      }
    }
    return ev;
  }

  function clearAttemptTimer(attempt) {
    if (attempt && attempt.timer) {
      clearTimeout(attempt.timer);
      attempt.timer = null;
    }
  }

  function assertLease(entry, attempt) {
    if (
      entry.finished ||
      attempt.revoked ||
      entry.attempt !== attempt ||
      active !== entry ||
      entry.state !== 'running' ||
      attempt.controller.signal.aborted
    ) {
      throw abortErrorFor(attempt.controller.signal);
    }
  }

  async function executeObserve(entry, attempt, meta) {
    assertLease(entry, attempt);
    if (typeof observer !== 'function') throw new TaskError('observe_unavailable', '未注入观察适配器');
    entry.observe_count += 1;
    return observer({
      signal: attempt.controller.signal,
      scope: entry.scope,
      run_id: entry.run_id,
      task: meta.taskName,
      path: meta.path,
    });
  }

  // 单次动作调用：每次重试都新建 AbortController 与定时器，沿用同样的 scope/lease 校验。
  async function invokeActuator(entry, attempt, name, paramsObj, timeoutMs, meta) {
    assertLease(entry, attempt);
    const parentSignal = attempt.controller.signal;
    const actController = new AbortController();
    const onParentAbort = () => {
      if (!actController.signal.aborted) actController.abort(parentSignal.reason);
    };
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
    let timer = null;
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (!actController.signal.aborted) actController.abort('timeout');
      }, timeoutMs);
    }

    const abortError = () => {
      const reason = actController.signal.reason;
      if (reason === 'timeout') return new TaskError('timeout', `动作超时: ${name}`);
      return abortErrorFor(parentSignal);
    };

    let removeAbortListener = () => {};
    try {
      const data = await new Promise((resolve, reject) => {
        let settled = false;
        let graceTimer = null;
        let pending = null;
        const finish = (fn) => {
          if (settled) return;
          settled = true;
          if (graceTimer) clearTimeout(graceTimer);
          fn();
        };
        // 中止时先给执行器一点时间收尾（含写前日志落账），避免叫停后恢复漏掉已落地的改动；超时仍按中止返回。
        const onAbort = () => {
          if (settled) return;
          const afterSettle = () => finish(() => reject(abortError()));
          graceTimer = setTimeout(afterSettle, 300);
          Promise.resolve(pending).then(afterSettle, afterSettle);
        };
        if (parentSignal.aborted) {
          reject(abortErrorFor(parentSignal));
          return;
        }
        actController.signal.addEventListener('abort', onAbort, { once: true });
        removeAbortListener = () => actController.signal.removeEventListener('abort', onAbort);
        try {
          pending = actuator(name, paramsObj, {
            signal: actController.signal,
            scope: entry.scope,
            run_id: entry.run_id,
            task: meta.taskName,
            path: meta.path,
            timeoutMs,
          });
        } catch (err) {
          finish(() => reject(err));
          return;
        }
        Promise.resolve(pending).then(
          (res) => {
            if (actController.signal.aborted) {
              finish(() => reject(abortError()));
              return;
            }
            if (res && typeof res === 'object' && typeof res.status === 'string') {
              if (res.status === 'preempted') {
                finish(() => reject(new TaskError('preempted', '动作被抢占')));
                return;
              }
              if (res.status === 'cancelled') {
                finish(() => reject(new TaskError('cancelled', '动作已取消')));
                return;
              }
              if (res.status === 'failed' || res.status === 'blocked') {
                finish(() => reject(new TaskError(res.reason || 'act_failed', `动作失败: ${name}`)));
                return;
              }
            }
            if (res && typeof res === 'object' && res.ok === false) {
              finish(() => reject(new TaskError(res.reason || 'act_failed', `动作未达成: ${name}`)));
              return;
            }
            finish(() => resolve(res));
          },
          (err) => {
            if (actController.signal.aborted) {
              finish(() => reject(abortError()));
              return;
            }
            finish(() => reject(err));
          },
        );
      });
      entry.act_count += 1;
      return data;
    } finally {
      if (timer) clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
      removeAbortListener();
    }
  }

  async function resolveRemedy(reason, info, state) {
    if (typeof remedyPolicy === 'function') return remedyPolicy(reason, info, state);
    return remedyPolicy.resolve(reason, info, state);
  }

  // 补救用上下文：动作不带补救递归，避免补救失败再触发补救；同样受租约与取消约束。
  function createRemedyContext(entry, attempt, meta) {
    return {
      run_id: entry.run_id,
      task: meta.taskName,
      path: Object.freeze([...meta.path]),
      scope: entry.scope,
      shared: entry.shared,
      get signal() {
        return attempt.controller.signal;
      },
      observe: () => executeObserve(entry, attempt, { taskName: meta.taskName, path: [...meta.path] }),
      act: (name, params, opts) =>
        executeAct(entry, attempt, name, params, opts, { taskName: meta.taskName, path: [...meta.path] }, { allowRemedy: false }),
    };
  }

  async function executeAct(entry, attempt, name, params, actOptions, meta, internal = {}) {
    assertLease(entry, attempt);
    if (typeof name !== 'string' || !name.trim()) throw new TaskError('invalid_params', 'act 需要能力名');
    if (!caps.has(name)) {
      throw new TaskError('capability_unavailable', `能力未启用或未通过冒烟: ${name}`, { name });
    }
    if (typeof actuator !== 'function') {
      throw new TaskError('capability_unavailable', `未注入执行适配器: ${name}`, { name });
    }
    const paramsObj = params === undefined ? {} : params;
    if (paramsObj === null || typeof paramsObj !== 'object' || Array.isArray(paramsObj)) {
      throw new TaskError('invalid_params', 'act 参数必须为对象');
    }
    const opts = actOptions === undefined ? {} : actOptions;
    if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
      throw new TaskError('invalid_params', 'act 选项必须为对象');
    }
    const timeoutMs = opts.timeoutMs;
    if (timeoutMs !== undefined && !(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0)) {
      throw new TaskError('invalid_params', 'timeoutMs 必须为正数');
    }

    let err;
    try {
      return await invokeActuator(entry, attempt, name, paramsObj, timeoutMs, meta);
    } catch (e) {
      err = e;
    }
    if (internal.allowRemedy === false) throw err;
    const parentSignal = attempt.controller.signal;
    if (parentSignal.aborted) throw err;
    const reason = err && typeof err.code === 'string' ? err.code : '';
    if (!reason || reason === 'cancelled' || reason === 'preempted' || reason === 'timeout') throw err;

    const state = entry.remedy_state || (entry.remedy_state = createRemedyState());
    const info = {
      run_id: entry.run_id,
      task: meta.taskName,
      action: name,
      reason,
      params: paramsObj,
      scope: entry.scope,
      path: [...meta.path],
      signal: parentSignal,
      error: err,
    };
    let remedy = null;
    try {
      remedy = await resolveRemedy(reason, info, state);
    } catch (_) {
      remedy = null;
    }
    if (!remedy || typeof remedy.run !== 'function') throw err;

    entry.remedies += 1;
    const remedyCtx = createRemedyContext(entry, attempt, meta);
    let outcome;
    let allowRetry = false;
    try {
      const out = await remedy.run(remedyCtx, info);
      allowRetry = out === true || !!(out && out.retry === true);
      outcome = allowRetry ? 'retry' : 'declined';
    } catch (remedyErr) {
      const aborted =
        parentSignal.aborted ||
        (remedyErr && (remedyErr.code === 'cancelled' || remedyErr.code === 'preempted' || remedyErr.code === 'timeout'));
      outcome = aborted ? 'cancelled' : 'error';
    }
    emit('act_remedy', {
      run_id: entry.run_id,
      task: meta.taskName,
      action: name,
      reason,
      remedy: typeof remedy.name === 'string' && remedy.name ? remedy.name : 'remedy',
      outcome,
    });
    if (!allowRetry) throw err;
    // 允许重试一次：重新走一次带新 AbortController 与同样超时的动作调用；仍失败直接抛新原因。
    return invokeActuator(entry, attempt, name, paramsObj, timeoutMs, meta);
  }

  function escalate(entry, attempt, taskName, path, reason, choices) {
    assertLease(entry, attempt);
    if (typeof reason !== 'string' || !reason.trim()) throw new TaskError('invalid_params', 'escalate 需要非空原因');
    if (choices !== undefined && !Array.isArray(choices)) {
      throw new TaskError('invalid_params', 'escalate 选项必须为数组');
    }
    const list = (choices || []).slice(0, MAX_ESCALATE_OPTIONS);
    entry.escalations += 1;
    const safeOptions = list.map((item) => {
      if (item && typeof item === 'object') {
        if (typeof item.id === 'string' || typeof item.id === 'number') return String(item.id);
        if (typeof item.label === 'string') return item.label;
        return 'option';
      }
      return String(item);
    });
    emit('task_escalated', {
      run_id: entry.run_id,
      task: taskName,
      path: [...path],
      reason: reason.trim().slice(0, 120),
      options: safeOptions,
    });
    return { escalated: true, reason: reason.trim(), options: list };
  }

  function createTaskContext(entry, attempt, meta) {
    const { path, depth, taskDef } = meta;
    let activeGuard = null;
    const ctx = {
      run_id: entry.run_id,
      task: taskDef.name,
      path: Object.freeze([...path]),
      depth,
      scope: entry.scope,
      shared: entry.shared,
      ledger,
      get signal() {
        return attempt.controller.signal;
      },
      observe: () => executeObserve(entry, attempt, { taskName: taskDef.name, path: [...path] }),
      act: (name, params, opts) =>
        executeAct(entry, attempt, name, params, opts, { taskName: taskDef.name, path: [...path] }),
      task: (name, params) => runSubtask(entry, attempt, { path, depth, taskName: taskDef.name }, name, params),
      progress: (update) => {
        assertLease(entry, attempt);
        entry.last_progress = update === undefined ? null : update;
        emit('task_progress', {
          run_id: entry.run_id,
          task: taskDef.name,
          path: [...path],
          progress: entry.last_progress,
        });
        return true;
      },
      checkpoint: (sig) => {
        assertLease(entry, attempt);
        const normalized = normalizeSignature(sig);
        if (activeGuard) activeGuard.checkpoint(normalized);
        emit('task_checkpoint', {
          run_id: entry.run_id,
          task: taskDef.name,
          path: [...path],
          state: normalized,
        });
        return normalized;
      },
      escalate: (reason, choices) => escalate(entry, attempt, taskDef.name, path, reason, choices),
      loop: (loopOptions, body) => {
        if (activeGuard) return Promise.reject(new TaskError('invalid_state', '不支持嵌套 loop'));
        let guard;
        try {
          guard = createGuard(loopOptions || {});
        } catch (err) {
          return Promise.reject(err);
        }
        activeGuard = guard;
        return runLoop(ctx, { __guard: guard }, body).finally(() => {
          activeGuard = null;
        });
      },
    };
    return ctx;
  }

  async function runSubtask(entry, attempt, meta, name, params) {
    assertLease(entry, attempt);
    const { path, depth, taskName: parentTask } = meta;
    if (depth + 1 > maxDepth) throw new TaskError('max_depth', '子任务嵌套过深', { maxDepth });
    if (typeof name !== 'string' || !registry.has(name)) {
      throw new TaskError('unknown_task', `未知子任务: ${String(name)}`, { name });
    }
    const avail = registry.availability(name, caps);
    if (!avail.ok) throw new TaskError(avail.code, `子任务不可用: ${name}`, avail);
    const validated = registry.validate(name, params === undefined ? {} : params, {
      run_id: entry.run_id,
      parent: parentTask,
    });
    const def = registry.get(name);
    const childPath = [...path, name];
    emit('subtask_started', { run_id: entry.run_id, task: name, parent: parentTask, path: childPath });
    const childCtx = createTaskContext(entry, attempt, { path: childPath, depth: depth + 1, taskDef: def });
    let result;
    try {
      const out = await Promise.resolve().then(() => def.run(childCtx, validated));
      result = normalizeTaskResult(out);
    } catch (err) {
      if (err && (err.code === 'cancelled' || err.code === 'preempted')) {
        emit('subtask_done', {
          run_id: entry.run_id,
          task: name,
          parent: parentTask,
          path: childPath,
          status: err.code,
          reason: err.code,
        });
        throw err;
      }
      if (err && err.code === 'timeout') result = { status: 'blocked', reason: 'timeout' };
      else result = { status: 'failed', reason: (err && (err.code || err.message)) || 'error' };
    }
    emit('subtask_done', {
      run_id: entry.run_id,
      task: name,
      parent: parentTask,
      path: childPath,
      status: result.status,
      reason: result.reason,
    });
    if (result.status === 'cancelled' || result.status === 'preempted') {
      throw new TaskError(result.status, result.reason || result.status);
    }
    return result;
  }

  function createEntry(fields) {
    let resolve;
    const submitPromise = new Promise((res) => {
      resolve = res;
    });
    return {
      run_id: fields.run_id,
      def: fields.def,
      params: fields.params,
      scope: fields.scope,
      priority: fields.priority,
      timeoutMs: fields.timeoutMs,
      state: 'pending',
      shared: {},
      started_at: now(),
      finished_at: null,
      attempt: null,
      attempt_count: 0,
      preempted_count: 0,
      act_count: 0,
      observe_count: 0,
      last_progress: null,
      escalations: 0,
      remedies: 0,
      remedy_state: createRemedyState(),
      cancelled: null,
      finished: false,
      result: null,
      submit_promise: submitPromise,
      resolve,
    };
  }

  function handleSettlement(entry, attempt, out, err) {
    if (entry.finished || entry.attempt !== attempt || attempt.revoked) return;
    if (entry.state !== 'running' || active !== entry) return;
    let result;
    if (err) {
      if (err.code === 'cancelled') result = { status: 'cancelled', reason: 'cancelled' };
      else if (err.code === 'preempted') result = { status: 'blocked', reason: 'preempted' };
      else if (err.code === 'timeout') result = { status: 'blocked', reason: 'timeout' };
      else result = { status: 'failed', reason: err.code || err.message || 'error' };
    } else {
      result = normalizeTaskResult(out);
    }
    if (result.status === 'preempted') result = { status: 'blocked', reason: 'preempted' };
    completeEntry(entry, result);
  }

  // 结果文案与失败分层：summary/verified/failure_category/say 都按配置生成，不改动任务原有字段。
  function resultTextView(entry, result) {
    const task = entry.def.name;
    const taskTitle = entry.def.title || task;
    const summary = buildTaskSummary(resultText, {
      task,
      taskTitle,
      status: result.status,
      reason: result.reason,
      data: result.data,
    });
    const failure = classifyFailure(resultText, {
      task,
      taskTitle,
      status: result.status,
      reason: result.reason,
    });
    return {
      summary,
      verified: isVerifiedResult(result),
      failure_category: failure.category,
      say: failure.say,
    };
  }

  function completeEntry(entry, result) {
    if (entry.finished) return false;
    entry.finished = true;
    entry.state = 'finished';
    entry.finished_at = now();
    clearAttemptTimer(entry.attempt);
    if (entry.attempt) entry.attempt.revoked = true;
    if (active === entry) active = null;
    const stackIndex = suspended.indexOf(entry);
    if (stackIndex >= 0) suspended.splice(stackIndex, 1);
    const finalResult = {
      ...result,
      run_id: entry.run_id,
      task: entry.def.name,
      status: result.status || 'failed',
      attempts: entry.attempt_count,
      preempted: entry.preempted_count,
    };
    if (entry.remedies > 0) finalResult.remedies = entry.remedies;
    // 失败、阻塞或叫停时附带本次运行改过哪些方块、其中多少可恢复，供上层决定是否恢复。
    if (finalResult.status !== 'succeeded') {
      const changes = journal.summary(entry.run_id);
      if (changes.changed > 0) {
        finalResult.changes = {
          changed: changes.changed,
          restorable: changes.restorable,
          sample: journal.list(entry.run_id).slice(0, 5).map((item) => item.pos),
        };
      }
    }
    if (finalResult.progress === undefined && entry.last_progress !== null) {
      finalResult.progress = entry.last_progress;
    }
    if (
      finalResult.reason === undefined &&
      (finalResult.status === 'failed' || finalResult.status === 'blocked' || finalResult.status === 'cancelled')
    ) {
      finalResult.reason = finalResult.status;
    }
    // 缺料请求：任务因缺料阻塞时把 material_request 补上 run_id/task，并单独发 materials_needed 事件，
    // 供外部采集脚本 / 备货通知订阅（不改变 task_done 的既有字段）。
    const rawRequest = finalResult.data && typeof finalResult.data === 'object'
      ? finalResult.data.material_request
      : null;
    let materialRequest = null;
    if (rawRequest && typeof rawRequest === 'object') {
      materialRequest = {
        ...rawRequest,
        run_id: entry.run_id,
        task: entry.def.name,
        at: rawRequest.at || now(),
      };
      finalResult.data = { ...finalResult.data, material_request: materialRequest };
    }
    const text = resultTextView(entry, finalResult);
    finalResult.summary = text.summary;
    finalResult.verified = text.verified;
    finalResult.failure_category = text.failure_category;
    finalResult.say = text.say;
    entry.result = finalResult;
    if (materialRequest) {
      emit('materials_needed', {
        run_id: entry.run_id,
        task: entry.def.name,
        request: materialRequest,
      });
    }
    emit('task_done', {
      run_id: entry.run_id,
      task: entry.def.name,
      priority: entry.priority,
      status: finalResult.status,
      reason: finalResult.reason,
    });
    entry.resolve(finalResult);
    if (runs.size > MAX_RETAINED_RUNS) {
      for (const old of [...runs.values()]) {
        if (runs.size <= MAX_RETAINED_RUNS) break;
        if (old.finished) runs.delete(old.run_id);
      }
    }
    if (active === null) resumeNext();
    return true;
  }

  function resumeNext() {
    while (suspended.length > 0) {
      const next = suspended.pop();
      if (next.finished) continue;
      if (next.def.preempt === 'restart-task') {
        next.shared = {};
        next.last_progress = null;
      }
      startAttempt(next);
      return;
    }
  }

  function startAttempt(entry) {
    entry.attempt_count += 1;
    const controller = new AbortController();
    const attempt = {
      id: entry.attempt_count,
      controller,
      revoked: false,
      revokedBy: null,
      settled: false,
      timer: null,
    };
    attempt.settledPromise = new Promise((resolve) => {
      attempt._resolveSettle = resolve;
    });
    entry.attempt = attempt;
    entry.state = 'running';
    active = entry;
    entry.ctx = createTaskContext(entry, attempt, {
      path: [entry.def.name],
      depth: 0,
      taskDef: entry.def,
    });

    if (entry.timeoutMs > 0) {
      attempt.timer = setTimeout(() => {
        enqueue(() => {
          if (entry.finished || entry.attempt !== attempt || active !== entry || attempt.revoked) return;
          attempt.revoked = true;
          attempt.revokedBy = 'timeout';
          if (!controller.signal.aborted) controller.abort('timeout');
          completeEntry(entry, { status: 'blocked', reason: 'timeout' });
        });
      }, entry.timeoutMs);
    }

    if (attempt.id === 1) {
      emit('task_started', {
        run_id: entry.run_id,
        task: entry.def.name,
        priority: entry.priority,
        attempt: attempt.id,
      });
    } else {
      emit('task_resumed', {
        run_id: entry.run_id,
        task: entry.def.name,
        priority: entry.priority,
        attempt: attempt.id,
      });
    }

    const settleOnce = () => {
      if (attempt.settled) return;
      attempt.settled = true;
      attempt._resolveSettle();
    };
    attempt.promise = Promise.resolve()
      .then(() => entry.def.run(entry.ctx, entry.params))
      .then(
        (out) => {
          settleOnce();
          enqueue(() => handleSettlement(entry, attempt, out, null));
        },
        (err) => {
          settleOnce();
          enqueue(() => handleSettlement(entry, attempt, null, err));
        },
      );
    return attempt;
  }

  async function preemptActive(newEntry) {
    const cur = active;
    cur.preempted_count += 1;
    cur.state = 'suspended';
    suspended.push(cur);
    const attempt = cur.attempt;
    attempt.revoked = true;
    attempt.revokedBy = 'preempted';
    clearAttemptTimer(attempt);
    active = null;
    emit('task_preempted', {
      run_id: cur.run_id,
      task: cur.def.name,
      priority: cur.priority,
      by: newEntry.def.name,
      by_run_id: newEntry.run_id,
      by_priority: newEntry.priority,
    });
    if (!attempt.controller.signal.aborted) attempt.controller.abort('preempted');
    if (!attempt.settled) {
      await new Promise((resolve) => {
        let done = false;
        let timer = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(finish, settleMs);
        attempt.settledPromise.then(finish);
      });
    }
    startAttempt(newEntry);
  }

  function writeBusyDecision() {
    return {
      allowed: false,
      code: 'busy',
      reason: 'write_in_progress',
      active: { run_id: null, task: writeClaim ? writeClaim.name : null, priority: null },
      detail: `身体正被单步动作 ${writeClaim ? writeClaim.name : '写入'} 占用`,
    };
  }

  function beginWrite(name) {
    if (active) return admissionDeny(active, 'busy');
    if (suspended.length > 0) return admissionDeny(suspended[suspended.length - 1], 'self_defense_paused');
    if (writeClaim) return writeBusyDecision();
    writeSeq += 1;
    writeClaim = { token: writeSeq, name: String(name || 'write'), started_at: now() };
    return { allowed: true, reason: null, active: null, token: writeSeq };
  }

  function endWrite(token) {
    if (writeClaim && writeClaim.token === token) writeClaim = null;
  }

  function admissionDeny(entry, reason) {
    return {
      allowed: false,
      code: 'busy',
      reason,
      active: { run_id: entry.run_id, task: entry.def.name, priority: entry.priority },
      detail: reason === 'self_defense_paused'
        ? `身体正被自保反射占用（${entry.def.name} 暂停中）`
        : `身体正被 ${entry.def.name} 占用`,
    };
  }

  // 准入判断：mode='task' 保持任务提交规则（优先级比较、低优先级可抢占、自保暂停期间拒绝）；
  // mode='write' 只放行完全空闲（无活动任务且无暂停任务）的单步写。
  function admit(mode = 'task', opts = {}) {
    if (mode === 'write') {
      if (active) return admissionDeny(active, 'busy');
      if (writeClaim) return writeBusyDecision();
      if (suspended.length > 0) return admissionDeny(suspended[suspended.length - 1], 'self_defense_paused');
      return { allowed: true, reason: null, active: null };
    }
    if (mode === 'task') {
      const priority = opts && opts.priority;
      if (active && active.priority >= priority) return admissionDeny(active, 'busy');
      if (writeClaim) return writeBusyDecision();
      if (!active && suspended.length > 0) return admissionDeny(suspended[suspended.length - 1], 'self_defense_paused');
      return { allowed: true, reason: null, active: null };
    }
    throw new TaskError('invalid_params', `未知准入模式: ${String(mode)}`);
  }

  function launch(opts = {}) {
    return serial(async () => {
      if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
        throw new TaskError('invalid_params', 'submit 参数必须为对象');
      }
      const { run_id: runId, task, params, scope, priority: overridePriority, timeoutMs: overrideTimeout } = opts;
      if (typeof runId !== 'string' || !runId.trim() || runId.length > 128) {
        throw new TaskError('invalid_params', 'run_id 必须为非空字符串');
      }
      if (typeof task !== 'string' || !task) throw new TaskError('invalid_params', 'task 必须为任务名');
      const def = registry.get(task);
      if (!def) throw new TaskError('unknown_task', `未知任务: ${task}`, { name: task });
      const avail = registry.availability(task, caps);
      if (!avail.ok) throw new TaskError(avail.code, `任务不可用: ${task}`, avail);
      const validated = registry.validate(task, params === undefined ? {} : params, { run_id: runId });

      let priority = def.priority;
      if (overridePriority !== undefined) {
        if (!ALLOWED_PRIORITIES.has(overridePriority)) {
          throw new TaskError('invalid_params', '非法 priority', { priority: overridePriority });
        }
        if (overridePriority > def.priority) {
          throw new TaskError('invalid_params', '提交不能提升任务优先级', { priority: overridePriority });
        }
        priority = overridePriority;
      }
      let timeoutMs = def.timeoutMs;
      if (overrideTimeout !== undefined) {
        if (!(typeof overrideTimeout === 'number' && Number.isFinite(overrideTimeout) && overrideTimeout > 0)) {
          throw new TaskError('invalid_params', 'timeoutMs 必须为正数');
        }
        timeoutMs = Math.min(def.timeoutMs, overrideTimeout);
      }
      if (runs.has(runId)) throw new TaskError('duplicate_run_id', `run_id 已存在: ${runId}`, { run_id: runId });
      const admission = admit('task', { priority });
      if (!admission.allowed) {
        const detail = { active: admission.active };
        if (admission.reason && admission.reason !== 'busy') detail.reason = admission.reason;
        throw new TaskError(admission.code, admission.detail, detail);
      }

      const entry = createEntry({
        run_id: runId,
        def,
        params: validated,
        scope: scope === undefined ? null : scope,
        priority,
        timeoutMs,
      });
      runs.set(runId, entry);
      if (active) await preemptActive(entry);
      else startAttempt(entry);
      return entry;
    });
  }

  async function submit(opts = {}) {
    const entry = await launch(opts);
    return entry.submit_promise;
  }

  // 非阻塞受理：校验、抢占并启动后立即返回受理信息；任务在后台继续运行，结果用 status/事件查询。
  async function start(opts = {}) {
    const entry = await launch(opts);
    return {
      accepted: true,
      run_id: entry.run_id,
      task: entry.def.name,
      status: entry.result ? entry.result.status : entry.state,
    };
  }

  function cancel(runId, reason = 'cancelled') {
    return serial(async () => {
      if (typeof runId !== 'string' || !runId) throw new TaskError('invalid_params', 'cancel 需要 run_id');
      const entry = runs.get(runId);
      if (!entry) throw new TaskError('not_found', `未找到运行: ${runId}`, { run_id: runId });
      if (entry.finished) {
        return { cancelled: false, run_id: runId, status: 'already_finished', result: entry.result };
      }
      if (typeof reason !== 'string' || !reason.trim()) {
        throw new TaskError('invalid_params', '取消原因必须为非空字符串');
      }
      entry.cancelled = { reason };
      const attempt = entry.attempt;
      let inFlight = null;
      if (attempt && !attempt.revoked) {
        attempt.revoked = true;
        attempt.revokedBy = 'cancelled';
        clearAttemptTimer(attempt);
        if (!attempt.controller.signal.aborted) attempt.controller.abort('cancelled');
        inFlight = attempt.settledPromise;
      }
      // 给在途动作一点时间收尾并记完写前日志，避免叫停后恢复漏掉已落地的改动；超时仍按取消收尾。
      if (inFlight) {
        await Promise.race([inFlight, new Promise((resolve) => setTimeout(resolve, 500))]);
      }
      if (entry.finished) {
        return { cancelled: false, run_id: runId, status: 'already_finished', result: entry.result };
      }
      completeEntry(entry, { status: 'cancelled', reason });
      return { cancelled: true, run_id: runId, status: 'cancelled' };
    });
  }

  function stopAll(reason = 'cancelled') {
    return serial(() => {
      if (typeof reason !== 'string' || !reason.trim()) {
        throw new TaskError('invalid_params', '停止原因必须为非空字符串');
      }
      const entries = [...runs.values()].filter((entry) => !entry.finished);
      for (const entry of entries) {
        entry.cancelled = { reason };
        const attempt = entry.attempt;
        if (attempt && !attempt.revoked) {
          attempt.revoked = true;
          attempt.revokedBy = 'cancelled';
          clearAttemptTimer(attempt);
          if (!attempt.controller.signal.aborted) attempt.controller.abort('cancelled');
        }
      }
      active = null;
      suspended.length = 0;
      for (const entry of entries) completeEntry(entry, { status: 'cancelled', reason });
      return { stopped: entries.map((entry) => entry.run_id), count: entries.length };
    });
  }

  // 自保/安全反射用：暂停当前活动任务（不取消），挂到 suspended 栈顶；期间身体由反射占用，
  // 新提交按 busy 拒绝；威胁解除后由 resume() 走既有恢复机制（重新观察世界，不沿用旧路径）。
  async function pause(reason = 'preempted') {
    return serial(async () => {
      if (typeof reason !== 'string' || !reason.trim()) {
        throw new TaskError('invalid_params', '暂停原因必须为非空字符串');
      }
      const cur = active;
      if (!cur) return { paused: false, run_id: null };
      cur.preempted_count += 1;
      cur.state = 'suspended';
      suspended.push(cur);
      const attempt = cur.attempt;
      attempt.revoked = true;
      attempt.revokedBy = 'preempted';
      clearAttemptTimer(attempt);
      active = null;
      emit('task_preempted', {
        run_id: cur.run_id,
        task: cur.def.name,
        priority: cur.priority,
        by: reason,
        by_run_id: null,
        by_priority: null,
      });
      if (!attempt.controller.signal.aborted) attempt.controller.abort('preempted');
      if (!attempt.settled) {
        await new Promise((resolve) => {
          let done = false;
          let timer = null;
          const finish = () => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            resolve();
          };
          timer = setTimeout(finish, settleMs);
          attempt.settledPromise.then(finish);
        });
      }
      return { paused: true, run_id: cur.run_id, task: cur.def.name };
    });
  }

  function resume(reason = 'resumed') {
    return serial(() => {
      if (typeof reason !== 'string' || !reason.trim()) {
        throw new TaskError('invalid_params', '恢复原因必须为非空字符串');
      }
      if (active !== null) return { resumed: false, run_id: null };
      const next = suspended[suspended.length - 1];
      if (!next || next.finished) return { resumed: false, run_id: null };
      resumeNext();
      return { resumed: true, run_id: next.run_id, task: next.def.name };
    });
  }

  // 任务结果里的结构化数据（备货报价、勘察摘要等）随状态暴露给上层；
  // 超过上限时退化为截断预览，避免长时间运行的多次结果把状态响应撑大。
  function viewResultData(entry) {
    if (!entry.result || entry.result.data === undefined || entry.result.data === null) return null;
    const data = entry.result.data;
    try {
      const text = JSON.stringify(data);
      if (typeof text === 'string' && text.length > MAX_RESULT_DATA_CHARS) {
        return { truncated: true, preview: text.slice(0, 2000) };
      }
    } catch (_) {
      return null;
    }
    return data;
  }

  // 叫停时可能有动作在任务收尾后才落账，状态视图按写前日志实时汇总，避免摘要漏报。
  function changesView(entry) {
    if (!entry.result || entry.result.status === 'succeeded') return null;
    const summary = journal.summary(entry.run_id);
    if (summary.changed === 0) return null;
    return {
      changed: summary.changed,
      restorable: summary.restorable,
      sample: journal.list(entry.run_id).slice(0, 5).map((item) => item.pos),
    };
  }

  function entryView(entry) {
    const result = entry.result;
    let text;
    if (result) {
      text = {
        summary: result.summary !== undefined ? result.summary : resultTextView(entry, result).summary,
        verified: result.verified === true,
        failure_category: result.failure_category !== undefined
          ? result.failure_category
          : resultTextView(entry, result).failure_category,
        say: result.say !== undefined ? result.say : resultTextView(entry, result).say,
      };
    } else if (entry.state === 'suspended') {
      text = {
        summary: buildTaskSummary(resultText, {
          task: entry.def.name,
          taskTitle: entry.def.title || entry.def.name,
          status: 'paused',
          reason: 'preempted',
        }),
        verified: false,
        failure_category: null,
        say: null,
      };
    } else {
      text = { summary: null, verified: false, failure_category: null, say: null };
    }
    return {
      run_id: entry.run_id,
      task: entry.def.name,
      priority: entry.priority,
      state: entry.state,
      attempts: entry.attempt_count,
      preempted: entry.preempted_count,
      started_at: entry.started_at,
      finished_at: entry.finished_at,
      progress: entry.last_progress,
      escalations: entry.escalations,
      remedies: entry.remedies,
      cancelled: entry.cancelled ? entry.cancelled.reason : null,
      result_status: entry.result ? entry.result.status : null,
      result_reason: entry.result && entry.result.reason !== undefined ? entry.result.reason : null,
      result_data: viewResultData(entry),
      changes: changesView(entry),
      summary: text.summary,
      verified: text.verified,
      failure_category: text.failure_category,
      say: text.say,
    };
  }

  function status() {
    return {
      lease: active ? { run_id: active.run_id, task: active.def.name, priority: active.priority } : null,
      active: active ? entryView(active) : null,
      suspended: suspended.map(entryView),
      runs: [...runs.values()].map(entryView),
      event_seq: seq,
    };
  }

  function events() {
    return eventLog.slice();
  }

  function onEvent(listener) {
    if (typeof listener !== 'function') throw new TaskError('invalid_params', 'onEvent 需要函数');
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function catalog() {
    return registry.catalog(caps);
  }

  return { submit, start, cancel, stopAll, pause, resume, admit, beginWrite, endWrite, status, events, onEvent, catalog };
}

module.exports = {
  createKernel,
  normalizeTaskResult,
  DEFAULT_TIMEOUT_MS,
  MAX_ESCALATE_OPTIONS,
  // 便于调用方按需直接引用
  runLoop,
  createGuard,
  normalizeSignature,
  abortResult,
};
