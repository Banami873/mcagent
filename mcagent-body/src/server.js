'use strict';

// mcagent-body：只监听回环的受限 HTTP 入口。
// 白名单路由固定，未知路径一律 404；不提供 /command、/host 或任意路径。

const http = require('node:http');
const { createSession } = require('./session');
const { createTaskRuntime, parseCapabilities } = require('./tasks/runtime');
const { loadResultTextConfig, classifyFailure } = require('./tasks/result-text');
const { listBlueprints } = require('./building/catalog');
const { createFileLogger } = require('./log');
const journal = require('./capabilities/journal');
const { StorageLedger } = require('./storage/ledger');

const VERSION = '0.1.0';
const MAX_BODY_BYTES = 8 * 1024;
const STARTED_AT = Date.now();

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

class HttpError extends Error {
  constructor(status, code, message, extra = null) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new HttpError(400, 'invalid_body'));
          return;
        }
        resolve(parsed);
      } catch (err) {
        reject(new HttpError(400, 'invalid_json'));
      }
    });
    req.on('error', () => reject(new HttpError(400, 'request_error')));
  });
}

function createHandler(session, options = {}) {
  const kernel = options.kernel || null;
  const l2 = options.l2 || null;
  const needs = options.needs || null;
  const ledger = options.ledger || null;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const resultText = options.resultText !== undefined
    ? options.resultText
    : loadResultTextConfig();

  // 错误分内外两层：error/detail 保持既有字段兼容（detail 属调试字段），
  // failure_category/say 是对外给模型看的一层，只取配置文案，不含底层异常文本。
  function errorFields(code, extra = null) {
    const failure = classifyFailure(resultText, { status: 'failed', reason: code });
    return {
      error: code,
      ...(extra || {}),
      failure_category: failure.category,
      say: failure.say,
    };
  }

  // 单步写入口准入并占位：内核空闲才放行，占用返回 409；动作结束（含报错、超时）后在 finally 释放。
  async function withWriteClaim(name, fn) {
    if (!kernel || typeof kernel.beginWrite !== 'function') return fn();
    const decision = kernel.beginWrite(name);
    if (!decision || decision.allowed === false) {
      throw new HttpError(409, (decision && decision.code) || 'busy', (decision && decision.detail) || '身体正被占用', {
        reason: decision && decision.reason,
        active: decision && decision.active,
      });
    }
    try {
      return await fn();
    } finally {
      kernel.endWrite(decision.token);
    }
  }

  function l1Write(name, fn) {
    return withWriteClaim(name, async () => ({ ok: true, reason: null, state: await fn() }));
  }

  const routes = {
    'GET /health': async () => ({
      ok: true,
      version: VERSION,
      uptime_ms: Date.now() - STARTED_AT,
      state: session.state,
    }),
    'GET /status': async () => session.status(),
    'POST /turn': async (req) => {
      const body = await readJson(req);
      return l1Write('turn', () => session.turn(body));
    },
    'POST /chat': async (req) => {
      const body = await readJson(req);
      return session.chat(body.text, body.request_id);
    },
    'POST /move': async (req) => {
      const body = await readJson(req);
      return l1Write('move', () => session.move(body));
    },
    'POST /swim': async (req) => {
      const body = await readJson(req);
      return l1Write('swim', () => session.swim(body));
    },
    'POST /shield': async (req) => {
      const body = await readJson(req);
      return l1Write('shield', () => session.shield(body));
    },
    'POST /walk_through_door': async (req) => {
      const body = await readJson(req);
      return l1Write('walk_through_door', () => session.walkThroughDoor(body));
    },
    'POST /stop': async (req) => {
      const body = await readJson(req);
      const result = session.stop();
      return { ...result, request_id: body.request_id ?? result.request_id ?? null };
    },
    'POST /quit': async (req) => {
      await readJson(req);
      return session.quit();
    },
    'POST /login': async (req) => {
      await readJson(req);
      return session.login();
    },
    'GET /inventory': async () => session.inventory(),
    'POST /sort': async (req) => {
      await readJson(req);
      return l1Write('sort', () => session.sortInventory());
    },
    'POST /equip': async (req) => {
      const body = await readJson(req);
      return l1Write('equip', () => session.equip(body.item, body.destination));
    },
    'POST /toss': async (req) => {
      const body = await readJson(req);
      return l1Write('toss', () => session.toss(body.item, body.count));
    },
    'POST /eat': async (req) => {
      const body = await readJson(req);
      return l1Write('eat', () => session.eat(body.item));
    },
    'POST /interact': async (req) => {
      const body = await readJson(req);
      return l1Write('interact', () => session.interact(body.x, body.y, body.z));
    },
    'POST /follow': async (req) => {
      const body = await readJson(req);
      return l1Write('follow', () => session.follow(body.player, body));
    },
    'POST /flee': async (req) => {
      const body = await readJson(req);
      return l1Write('flee', () => session.flee(body));
    },
  };

  if (l2) {
    routes['GET /l2/actions'] = async () => ({ actions: l2.catalog() });
    routes['POST /l2/run'] = async (req) => {
      const body = await readJson(req);
      const action = typeof body.action === 'string' ? body.action.trim() : '';
      if (!action || !l2.actions.includes(action)) throw new HttpError(400, 'unknown_action');
      const params = body.params === undefined ? {} : body.params;
      if (params === null || typeof params !== 'object' || Array.isArray(params)) {
        throw new HttpError(400, 'invalid_params');
      }
      let timeoutMs = null;
      if (body.timeout_ms !== undefined) {
        if (typeof body.timeout_ms !== 'number' || !Number.isFinite(body.timeout_ms) || body.timeout_ms <= 0 || body.timeout_ms > 600000) {
          throw new HttpError(400, 'invalid_params');
        }
        timeoutMs = body.timeout_ms;
      }
      const execute = async () => {
        const controller = new AbortController();
        const timer = timeoutMs === null ? null : setTimeout(() => controller.abort('timeout'), timeoutMs);
        try {
          return await l2.run(action, params, {
            scope: body.scope,
            signal: controller.signal,
            run_id: body.run_id,
            ...(timeoutMs === null ? {} : { timeout_ms: timeoutMs }),
          });
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      if (action === 'observe') return execute();
      return withWriteClaim(`l2:${action}`, execute);
    };
  }

  routes['GET /storage/ledger'] = async (req) => {
    if (!ledger) return { items: [] };
    let category = '';
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      category = String(url.searchParams.get('category') || '').trim();
    } catch (_) {
      category = '';
    }
    return { items: category ? ledger.listByCategory(category) : ledger.list() };
  };

  if (kernel) {
    routes['GET /tasks/catalog'] = async () => ({
      tasks: kernel.catalog(),
      blueprints: await listBlueprints({ plansDir: options.buildPlansDir }),
    });
    routes['GET /tasks/status'] = async () => {
      const status = kernel.status();
      return needs ? { ...status, needs: needs.list() } : status;
    };
    routes['POST /tasks/run'] = async (req) => {
      const body = await readJson(req);
      const taskName = typeof body.task === 'string' ? body.task : '';
      const runId = body.run_id === undefined ? '' : String(body.run_id);
      try {
        const accepted = await kernel.start(body);
        log(`POST /tasks/run accepted task=${taskName} run_id=${accepted && accepted.run_id !== undefined ? accepted.run_id : runId}`);
        return { ok: true, ...accepted };
      } catch (err) {
        log(`POST /tasks/run rejected task=${taskName} run_id=${runId} code=${(err && err.code) || 'error'}`);
        throw err;
      }
    };
    routes['POST /tasks/cancel'] = async (req) => {
      const body = await readJson(req);
      const runId = body.run_id === undefined ? '' : String(body.run_id);
      try {
        const result = await kernel.cancel(body.run_id, body.reason || 'cancelled');
        log(`POST /tasks/cancel run_id=${runId} cancelled=${Boolean(result && result.cancelled)}`);
        return { ok: true, ...result };
      } catch (err) {
        log(`POST /tasks/cancel rejected run_id=${runId} code=${(err && err.code) || 'error'}`);
        throw err;
      }
    };
    // 按任务运行号恢复写前日志里记录的方块级改动：只在该运行已结束、身体空闲时执行，逐条报告结果。
    routes['POST /tasks/restore'] = async (req) => {
      const body = await readJson(req);
      const runId = typeof body.run_id === 'string' ? body.run_id.trim() : '';
      if (!runId) throw new HttpError(400, 'invalid_params', 'restore 需要 run_id');
      const status = kernel.status();
      if (status && status.active && status.active.run_id === runId) {
        throw new HttpError(409, 'busy', '任务仍在运行，不能恢复');
      }
      return withWriteClaim('restore', async () => {
        const results = await journal.restore(runId, session);
        const restored = results.filter((item) => item.ok).length;
        log(`POST /tasks/restore run_id=${runId} restored=${restored}/${results.length}`);
        return { ok: true, run_id: runId, results, summary: { total: results.length, restored } };
      });
    };
  }

  if (needs) {
    // 缺料请求接口：外部采集脚本轮询取 items，备货完成或聊天播报后 ack。
    routes['GET /tasks/needs'] = async (req) => {
      let all = false;
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        all = url.searchParams.get('all') === '1' || url.searchParams.get('all') === 'true';
      } catch (_) {
        all = false;
      }
      return { ok: true, requests: needs.list({ all }) };
    };
    routes['POST /tasks/needs/ack'] = async (req) => {
      const body = await readJson(req);
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!id) throw new HttpError(400, 'invalid_params', 'ack 需要 id');
      const request = needs.ack(id, { by: body.by, note: body.note });
      if (!request) throw new HttpError(404, 'not_found', `没有缺料请求 ${id}`);
      return { ok: true, request };
    };
    routes['POST /tasks/needs/clear'] = async (req) => {
      await readJson(req);
      return { ok: true, ...needs.clear() };
    };
  }

  const allowedMethods = new Map();
  for (const key of Object.keys(routes)) {
    const [method, path] = key.split(' ');
    if (!allowedMethods.has(path)) allowedMethods.set(path, new Set());
    allowedMethods.get(path).add(method);
  }

  return async function handler(req, res) {
    const remote = req.socket && req.socket.remoteAddress;
    if (remote && !LOOPBACK.has(remote)) {
      log(`${req.method} ${req.url || ''} 403 loopback_only`);
      send(res, 403, errorFields('loopback_only'));
      return;
    }

    let path;
    try {
      path = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch (err) {
      log(`${req.method} ${req.url || ''} 400 bad_url`);
      send(res, 400, errorFields('bad_url'));
      return;
    }

    if (!allowedMethods.has(path)) {
      log(`${req.method} ${path} 404 unknown_path`);
      send(res, 404, errorFields('unknown_path'));
      return;
    }

    const key = `${req.method} ${path}`;
    const route = routes[key];
    if (!route) {
      log(`${req.method} ${path} 405 method_not_allowed`);
      send(res, 405, errorFields('method_not_allowed', {
        allowed: [...allowedMethods.get(path)],
      }));
      return;
    }

    try {
      const payload = await route(req);
      send(res, 200, payload);
    } catch (err) {
      if (err instanceof HttpError) {
        log(`${req.method} ${path} ${err.status} ${err.code}`);
        send(res, err.status, errorFields(err.code, err.extra));
        return;
      }
      const BAD_REQUEST = new Set([
        'invalid_target', 'empty_text', 'text_too_long', 'invalid_item', 'invalid_destination',
        'invalid_count', 'not_food', 'food_full', 'not_interactable', 'out_of_range', 'invalid_player',
        'invalid_option', 'invalid_params', 'invalid_scope', 'unknown_task', 'raw_coordinates_rejected',
        'missing_capability', 'task_unavailable', 'invalid_definition', 'capability_unavailable',
        'out_of_scope', 'protected_block', 'block_not_allowed', 'discard_not_allowed', 'invalid_support',
        'wrong_item', 'no_held_item', 'protected_target', 'not_hostile',
      ]);
      const CONFLICT = new Set(['busy', 'duplicate_run_id', 'target_occupied', 'target_alive']);
      const NOT_FOUND = new Set([
        'item_not_found', 'no_food', 'block_missing', 'player_not_found', 'no_shield',
        'shield_unsupported', 'entity_not_found', 'not_found',
      ]);
      const status = err && (err.code === 'not_connected' || err.code === 'dead' || err.code === 'not_manual_exit' || err.code === 'invalid_position') ? 409
        : err && CONFLICT.has(err.code) ? 409
          : err && NOT_FOUND.has(err.code) ? 404
            : err && BAD_REQUEST.has(err.code) ? 400
              : 500;
      log(`${req.method} ${path} ${status} ${err && err.code ? err.code : 'internal_error'}`);
      send(res, status, errorFields(err && err.code ? err.code : 'internal_error', {
        detail: err ? err.message : null,
      }));
    }
  };
}

function createServer(session, options = {}) {
  return http.createServer(createHandler(session, options));
}

function main() {
  const port = Number(process.env.BODY_PORT || 8765);
  const host = process.env.BODY_HOST || '127.0.0.1';
  if (host !== '127.0.0.1' && host !== '::1') {
    console.error(`[body] refuse to bind non-loopback host: ${host}`);
    process.exit(1);
  }

  const logger = createFileLogger();
  const log = (msg) => logger.log(msg);
  log(`log file: ${logger.filePath}`);

  const { createBot } = require('@wp2508/mineflayer');
  const envNumber = (name) => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  const session = createSession({
    host: process.env.MC_HOST || '127.0.0.1',
    port: Number(process.env.MC_PORT || 25575),
    username: process.env.MC_USERNAME || 'Mono_official',
    auth: process.env.MC_AUTH || 'offline',
    version: process.env.MC_VERSION || '26.3',
    autoReconnect: process.env.MC_RECONNECT !== 'false',
    // 自动反击默认开启（能力集含 attack 时生效）；设 MCAGENT_SELF_DEFENSE_COUNTER_ATTACK=false 可关闭。
    selfDefenseCounterAttack: process.env.MCAGENT_SELF_DEFENSE_COUNTER_ATTACK !== 'false',
    selfDefenseEngageHealth: envNumber('MCAGENT_SELF_DEFENSE_ENGAGE_HEALTH'),
    selfDefenseEscapeDistance: envNumber('MCAGENT_SELF_DEFENSE_ESCAPE_DISTANCE'),
    selfDefenseCooldownMs: envNumber('MCAGENT_SELF_DEFENSE_COOLDOWN_MS'),
    selfDefenseAttackTimeoutMs: envNumber('MCAGENT_SELF_DEFENSE_ATTACK_TIMEOUT_MS'),
    selfDefenseLeashRadius: envNumber('MCAGENT_SELF_DEFENSE_LEASH_RADIUS'),
    selfDefenseAttackRetryMs: envNumber('MCAGENT_SELF_DEFENSE_ATTACK_RETRY_MS'),
    selfDefenseWeapon: process.env.MCAGENT_SELF_DEFENSE_WEAPON || undefined,
    // 被玩家攻击默认只记录；设为 evade 时交给自保反射避让（不反击、不绕过权限）。
    playerAttackReaction: process.env.MCAGENT_PLAYER_ATTACK_REACTION || undefined,
    playerAttackWindowMs: envNumber('MCAGENT_PLAYER_ATTACK_WINDOW_MS'),
    createBot,
    log,
  });

  const buildPlansDir = process.env.MCAGENT_BUILD_PLANS_DIR || undefined;
  const resultText = loadResultTextConfig({ configPath: process.env.MCAGENT_RESULT_TEXT_CONFIG || undefined });
  const ledger = new StorageLedger({
    filePath: process.env.MCAGENT_STORAGE_LEDGER_FILE || 'data/storage-ledger.json',
    log,
  });
  const taskRuntime = createTaskRuntime({
    session,
    capabilities: parseCapabilities(process.env.MCAGENT_CAPABILITIES),
    buildPlansDir,
    ledger,
    resultText,
  });
  // 任务终态按固定键值行落日志，供离线失败聚合脚本统计高频原因。
  if (taskRuntime.kernel && typeof taskRuntime.kernel.onEvent === 'function') {
    taskRuntime.kernel.onEvent((ev) => {
      if (ev && ev.type === 'task_done') {
        log(`task_done task=${ev.task} run_id=${ev.run_id} status=${ev.status} reason=${ev.reason || ''}`);
      }
    });
  }
  // 常驻自保反射通过 getKernel 读取任务内核，威胁时在动作前抢占身体（停内核任务）。
  if (typeof session.bindKernel === 'function') session.bindKernel(taskRuntime.kernel);
  else session.kernel = taskRuntime.kernel;
  // 自动反击骨架复用能力层：能力集用于判断 attack 是否启用，执行器 act 复用其玩家/被动生物/攻击距离校验。
  session.capabilities = taskRuntime.capabilities;
  session.capabilityAct = taskRuntime.executor.act;
  const server = createServer(session, { kernel: taskRuntime.kernel, l2: taskRuntime.l2, needs: taskRuntime.needs, ledger, log, buildPlansDir, resultText });
  server.listen(port, host, () => {
    log(`listening on http://${host}:${port} (version ${VERSION})`);
  });
  server.on('error', (err) => {
    log(`listen failed: ${err.message}`);
    process.exit(1);
  });

  session.start();

  const shutdown = () => {
    session.quit();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // 进程级未捕获错误先落日志再退出，交给监督进程按退避重启，避免无记录消失。
  process.on('uncaughtException', (err) => {
    log(`uncaught exception: ${err && err.stack ? err.stack : err}`);
    process.exit(1);
  });
  process.on('unhandledRejection', (err) => {
    log(`unhandled rejection: ${err && err.stack ? err.stack : err}`);
    process.exit(1);
  });
}

if (require.main === module) {
  main();
}

module.exports = { createHandler, createServer, HttpError, VERSION };
