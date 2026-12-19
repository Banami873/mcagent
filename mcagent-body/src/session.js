'use strict';

// mcagent-body 会话层：mineflayer 连接、状态、发言、导航与停止。
// 只被 src/server.js 调用；不暴露给模型，也不接受任意命令或路径。

const DEFAULT_MOVE_TIMEOUT_MS = 30000;
const ARRIVAL_POLL_MS = 100;
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function round(v, digits = 2) {
  return typeof v === 'number' ? Number(v.toFixed(digits)) : null;
}

class Session {
  constructor(options = {}) {
    this.config = {
      host: options.host || '127.0.0.1',
      port: options.port ?? 25575,
      username: options.username || 'Mono_official',
      auth: options.auth || 'offline',
      version: options.version || false,
      autoReconnect: options.autoReconnect !== false,
      maxReconnectAttempts: options.maxReconnectAttempts ?? 5,
    };
    this.createBot = options.createBot; // 注入用：测试时传替身
    this.log = options.log || (() => {});

    this.bot = null;
    this.state = 'idle'; // idle | connecting | connected | disconnected | quit
    this.disconnectReason = null;
    this.manualExit = false;
    this.connectedAt = null;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.motion = null; // 当前唯一的移动请求
    this.lastRequestId = null;
    this.chatCount = 0;
  }

  start() {
    this._connect();
    return this;
  }

  _connect() {
    if (this.manualExit) return;
    if (!this.createBot) throw new Error('createBot is required');
    this.state = 'connecting';
    this.disconnectReason = null;

    let bot;
    try {
      bot = this.createBot({
        host: this.config.host,
        port: this.config.port,
        username: this.config.username,
        auth: this.config.auth,
        version: this.config.version,
        hideErrors: true,
      });
    } catch (err) {
      this.state = 'disconnected';
      this.disconnectReason = `create_failed:${err.message}`;
      this._scheduleReconnect();
      return;
    }

    this.bot = bot;
    const { pathfinder } = require('mineflayer-pathfinder');
    bot.loadPlugin(pathfinder);

    bot.once('spawn', () => {
      this.state = 'connected';
      this.connectedAt = Date.now();
      this.reconnectAttempt = 0;
      this.log(`spawn as ${this.config.username} on ${this.config.host}:${this.config.port}`);
    });

    bot.on('end', (reason) => {
      this._onEnd(reason || 'end');
    });

    bot.on('error', (err) => {
      this.disconnectReason = `error:${err && err.message ? err.message : String(err)}`;
    });

    bot.on('kicked', (reason) => {
      const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
      this.disconnectReason = `kicked:${text}`;
    });
  }

  _onEnd(reason) {
    this.state = 'disconnected';
    this.disconnectReason = this.disconnectReason || `end:${reason}`;
    this._cancelMotion('disconnected');
    this.bot = null;
    if (!this.manualExit) this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (!this.config.autoReconnect || this.manualExit) return;
    if (this.reconnectAttempt >= this.config.maxReconnectAttempts) return;
    const delay = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt += 1;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.log(`reconnect attempt ${this.reconnectAttempt}`);
      this._connect();
    }, delay);
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref();
  }

  _requireBot() {
    if (this.state !== 'connected' || !this.bot || !this.bot.entity) {
      const err = new Error('not_connected');
      err.code = 'not_connected';
      throw err;
    }
    return this.bot;
  }

  status() {
    const bot = this.bot;
    const self = bot && bot.entity ? {
      x: round(bot.entity.position.x),
      y: round(bot.entity.position.y),
      z: round(bot.entity.position.z),
      health: num(bot.health),
      food: num(bot.food),
      gamemode: bot.game && bot.game.gameMode ? bot.game.gameMode : null,
      on_ground: typeof bot.entity.onGround === 'boolean' ? bot.entity.onGround : null,
    } : null;

    return {
      ts: Date.now(),
      state: this.state,
      connected: this.state === 'connected',
      username: this.config.username,
      server: `${this.config.host}:${this.config.port}`,
      self,
      players: bot && typeof bot.players === 'object' && bot.players
        ? Object.keys(bot.players)
        : [],
      disconnect_reason: this.disconnectReason,
      manual_exit: this.manualExit,
      reconnect_attempt: this.reconnectAttempt,
      connected_at: this.connectedAt,
      motion: this.motion ? {
        request_id: this.motion.requestId,
        target: this.motion.target,
        started_at: this.motion.startedAt,
      } : null,
      last_request_id: this.lastRequestId,
      chat_count: this.chatCount,
    };
  }

  chat(text, requestId) {
    const bot = this._requireBot();
    const value = String(text == null ? '' : text);
    if (!value.trim()) {
      const err = new Error('empty_text');
      err.code = 'empty_text';
      throw err;
    }
    if (value.length > 256) {
      const err = new Error('text_too_long');
      err.code = 'text_too_long';
      throw err;
    }
    bot.chat(value);
    this.chatCount += 1;
    this.lastRequestId = requestId || null;
    return { accepted: true, request_id: requestId || null, length: value.length };
  }

  async move(opts = {}) {
    const bot = this._requireBot();
    const x = num(opts.x);
    const y = num(opts.y);
    const z = num(opts.z);
    if (x === null || y === null || z === null) {
      const err = new Error('invalid_target');
      err.code = 'invalid_target';
      throw err;
    }
    if (this.motion) {
      const err = new Error('busy');
      err.code = 'busy';
      throw err;
    }

    const range = num(opts.range) ?? 1;
    const timeoutMs = num(opts.timeout_ms) ?? DEFAULT_MOVE_TIMEOUT_MS;
    const requestId = opts.request_id || null;
    this.lastRequestId = requestId;

    const { goals } = require('mineflayer-pathfinder');
    const goal = new goals.GoalNear(x, y, z, range);
    this.motion = {
      requestId,
      target: { x, y, z, range },
      startedAt: Date.now(),
      cancelled: false,
    };

    try {
      bot.pathfinder.setGoal(goal);
    } catch (err) {
      this.motion = null;
      const e = new Error(`pathfinder_failed:${err.message}`);
      e.code = 'pathfinder_failed';
      throw e;
    }

    return await this._waitForMotion(timeoutMs);
  }

  _waitForMotion(timeoutMs) {
    const motion = this.motion;
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const finish = (result, extra = {}) => {
        clearInterval(timer);
        if (this.motion === motion) this.motion = null;
        resolve({
          request_id: motion.requestId,
          result,
          target: motion.target,
          elapsed_ms: Date.now() - startedAt,
          ...extra,
        });
      };

      const timer = setInterval(() => {
        if (motion.cancelled) {
          finish('stopped');
          return;
        }
        const bot = this.bot;
        if (!bot || !bot.entity) {
          finish('disconnected');
          return;
        }
        const p = bot.entity.position;
        const dx = p.x - motion.target.x;
        const dy = p.y - motion.target.y;
        const dz = p.z - motion.target.z;
        const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (distance <= motion.target.range) {
          finish('arrived', { distance: round(distance) });
          return;
        }
        if (Date.now() - startedAt >= timeoutMs) {
          this.stop();
          finish('timeout', { distance: round(distance) });
        }
      }, ARRIVAL_POLL_MS);
    });
  }

  _cancelMotion(reason) {
    if (!this.motion) return false;
    this.motion.cancelled = true;
    this.motion.cancelReason = reason;
    return true;
  }

  stop() {
    const had = this._cancelMotion('stop');
    const bot = this.bot;
    if (bot && bot.pathfinder) {
      try {
        bot.pathfinder.stop();
      } catch (err) {
        this.log(`pathfinder.stop failed: ${err.message}`);
      }
      try {
        bot.pathfinder.setGoal(null);
      } catch (err) {
        this.log(`setGoal(null) failed: ${err.message}`);
      }
    }
    if (bot && typeof bot.clearControlStates === 'function') {
      try {
        bot.clearControlStates();
      } catch (err) {
        this.log(`clearControlStates failed: ${err.message}`);
      }
    }
    return { stopped: true, had_motion: had, request_id: this.lastRequestId };
  }

  quit() {
    this.manualExit = true;
    clearTimeout(this.reconnectTimer);
    this._cancelMotion('quit');
    const bot = this.bot;
    if (bot) {
      try {
        bot.quit();
      } catch (err) {
        this.log(`quit failed: ${err.message}`);
      }
    }
    this.bot = null;
    this.state = 'quit';
    this.disconnectReason = 'manual_exit';
    return { quit: true, manual_exit: true };
  }
}

function createSession(options) {
  return new Session(options);
}

module.exports = { Session, createSession };
