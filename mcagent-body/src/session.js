'use strict';

// mcagent-body 会话层：mineflayer 连接、状态、发言、导航与停止。
// 只被 src/server.js 调用；不暴露给模型，也不接受任意命令或路径。

const { sanitizeContainer } = require('./primitives/item_compat');
const { createSelfDefense } = require('./self_defense');
const { HAZARD_BLOCKS, WATER_BLOCK_NAMES } = require('./hazard_blocks');
const { inspectEntity, repairEntity, RECOVERY_PRIORITIES } = require('./resilience');
// 身体韧性接入 Embark-Ai（提交 67734237，MIT，Copyright (c) 2026 Sarthak G）改写模块，见各模块文件头。
const { createEntityLivenessMonitor, isValidPosition } = require('./entity_liveness');
const { createPositionGuard } = require('./position_guard');
const { createRecoveryEngine } = require('./recovery_engine');
const { createFatalDesyncRecovery } = require('./fatal_desync_recovery');
const { createHealthIntegrityWatchdog } = require('./health_integrity_watchdog');
const { createLocomotionRecovery } = require('./locomotion_recovery');
const { createDamagePipeline } = require('./damage_pipeline');
const { createEnvironmentPerception } = require('./environment_perception');

const DEFAULT_MOVE_TIMEOUT_MS = 30000;
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];

// 到达精度的最小容差：GoalNear 按整数方块中心判定，未必满足“距请求坐标 ≤ range”。
const REFINE_STEP = 0.5;
const MAX_REFINEMENTS = 3;
const STUCK_CHECK_MS = 250;
const STUCK_WINDOW_MS = 5000;
const STUCK_MIN_PROGRESS = 0.4;
const MAX_REPLANS = 2;
// 服务端拉回快速失败：2.5 秒内出现 3 次位置回退/跳变即判异常，不等 5 秒卡住窗口。
const PULLBACK_WINDOW_MS = 2500;
const PULLBACK_THRESHOLD = 3;
const PULLBACK_MIN_DISTANCE = 1.0;
const PULLBACK_JUMP_DISTANCE = 3.0;
// 寻路避让方块：减速/伤害方块，不穿过（主寻路与采集寻路共用）。
const AVOID_BLOCK_NAMES = ['sweet_berry_bush', 'powder_snow', 'cactus', 'magma_block'];
const WATER_LIQUID_COST = 200;

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function round(v, digits = 2) {
  return typeof v === 'number' ? Number(v.toFixed(digits)) : null;
}

// 临时让寻路避开/重罚水格：抬高 liquidCost。不能把水加进 blocksToAvoid——
// 那样角色一旦站在水里（沼泽涉水/浅水坑）寻路起点就被判为不安全，直接 no_path；
// 抬高液体代价已足够让它优先绕开深水，必要时仍可蹚浅水。
function applyWaterAvoidance(bot, movements) {
  const prevLiquidCost = movements.liquidCost;
  movements.liquidCost = WATER_LIQUID_COST;
  return () => {
    movements.liquidCost = prevLiquidCost;
  };
}

// Movements.blocksToAvoid 是方块 id 的 Set（库内用 registry.blocksByName.<name>.id 填充）。
function addAvoidBlocks(movements, bot) {
  const blocksByName = bot && bot.registry && bot.registry.blocksByName;
  if (!blocksByName) return;
  if (!movements.blocksToAvoid || typeof movements.blocksToAvoid.add !== 'function') {
    movements.blocksToAvoid = new Set();
  }
  for (const name of AVOID_BLOCK_NAMES) {
    const def = blocksByName[name];
    if (def && Number.isInteger(def.id)) movements.blocksToAvoid.add(def.id);
  }
}

function positionInWater(bot) {
  const p = bot && bot.entity && bot.entity.position;
  if (!p || typeof bot.blockAt !== 'function') return null;
  let Vec3 = null;
  try {
    ({ Vec3 } = require('vec3'));
  } catch (_) {
    return null;
  }
  const isWater = (x, y, z) => {
    try {
      const b = bot.blockAt(new Vec3(x, y, z));
      if (!b) return false;
      const name = String(b.name || '').replace(/^minecraft:/, '');
      return WATER_BLOCK_NAMES.includes(name);
    } catch (_) {
      return false;
    }
  };
  const fx = Math.floor(p.x);
  const fz = Math.floor(p.z);
  return isWater(fx, Math.floor(p.y), fz) || isWater(fx, Math.floor(p.y + 1.62), fz);
}

// 与 mineflayer inventory 插件一致：这些物品在饱食度满时仍可食用。
const ALWAYS_CONSUMABLES = new Set(['potion', 'milk_bucket', 'enchanted_golden_apple', 'golden_apple']);

function motionResult(reason) {
  if (reason === 'stop') return 'stopped';
  if (reason === 'died') return 'died';
  if (reason === 'hazard') return 'hazard';
  if (reason === 'quit') return 'disconnected';
  return 'disconnected';
}

class Session {
  constructor(options = {}) {
    this.config = {
      host: options.host || '127.0.0.1',
      port: options.port ?? 25575,
      username: options.username || 'Mono_official',
      auth: options.auth || 'offline',
      // 26.3 是 ADR 0001 锁定的目标协议；自动探测（false）实测会直接断线，见 dev-log
      version: options.version || '26.3',
      autoReconnect: options.autoReconnect !== false,
      maxReconnectAttempts: options.maxReconnectAttempts ?? 5,
      autoEat: options.autoEat !== false,
    };
    this.tuning = {
      refineStep: options.refineStep ?? REFINE_STEP,
      maxRefinements: options.maxRefinements ?? MAX_REFINEMENTS,
      stuckCheckMs: options.stuckCheckMs ?? STUCK_CHECK_MS,
      stuckWindowMs: options.stuckWindowMs ?? STUCK_WINDOW_MS,
      stuckMinProgress: options.stuckMinProgress ?? STUCK_MIN_PROGRESS,
      maxReplans: options.maxReplans ?? MAX_REPLANS,
      pullbackWindowMs: options.pullbackWindowMs ?? PULLBACK_WINDOW_MS,
      pullbackThreshold: options.pullbackThreshold ?? PULLBACK_THRESHOLD,
      pullbackMinDistance: options.pullbackMinDistance ?? PULLBACK_MIN_DISTANCE,
      pullbackJumpDistance: options.pullbackJumpDistance ?? PULLBACK_JUMP_DISTANCE,
      watchdogCheckMs: options.watchdogCheckMs ?? 1000,
      // 服务端 keepalive 约 15 秒一次，超时留 3 倍余量，避免正常空闲被误判卡死
      watchdogTimeoutMs: options.watchdogTimeoutMs ?? 45000,
      livenessTransientMs: options.livenessTransientMs ?? 500,
      livenessCacheMaxMs: options.livenessCacheMaxMs ?? 5000,
      livenessFatalMs: options.livenessFatalMs ?? 8000,
      livenessDesyncHardMs: options.livenessDesyncHardMs ?? 5000,
      positionReconnectAfterTicks: options.positionReconnectAfterTicks ?? 100,
      fatalDesyncIntervalMs: options.fatalDesyncIntervalMs ?? 1000,
      healthWatchdogDropThreshold: options.healthWatchdogDropThreshold ?? 2,
      healthWatchdogWindowMs: options.healthWatchdogWindowMs ?? 2000,
      healthWatchdogCooldownMs: options.healthWatchdogCooldownMs ?? 8000,
      perceptionIntervalMs: options.perceptionIntervalMs ?? 3000,
      perceptionRadius: options.perceptionRadius ?? 6,
      damageProcessIntervalMs: options.damageProcessIntervalMs ?? 500,
    };
    this.createBot = options.createBot; // 注入用：测试时传替身
    this.log = options.log || (() => {});
    // 恢复仲裁（Embark recoveryEngine 改写）：症状映射升级级别、唯一决定退出/重连；
    // 同时保留优先级租约供自保/死亡/位置修复让路。
    this.recovery = createRecoveryEngine({
      log: (msg) => this.log(msg),
      onReconnect: (reason, ctx) => this._recoveryReconnect(reason, ctx),
      onCancelMotion: (reason, ctx) => this._recoveryCancelMotion(reason, ctx),
      onBlindSurvival: (ctx) => this._recoveryBlindSurvival(ctx),
      onEscape: (ctx) => this._recoveryEscape(ctx),
    });
    this._recoveryHandles = {};
    this._kernelUnsub = null;
    // 身体韧性：最近合法位置、修复记录、实体存活、位置守护与存活看门狗状态。
    this.lastSafePosition = null;
    this.lastRepair = null;
    this.repairCount = 0;
    this.liveness = null;
    this.positionGuard = null;
    this.fatalDesync = null;
    this.healthWatchdog = null;
    this.locomotion = null;
    this.damagePipeline = null;
    this.environmentPerception = null;
    this.lastEnvScan = null;
    this.environmentScanAt = null;
    this.environmentError = null;
    this.environmentTimer = null;
    this.environmentScanEnabled = options.environmentScan !== false;
    this.watchdog = {
      enabled: options.watchdog !== false,
      state: 'idle', // idle | offline | dead | alive | invalid | stalled
      last_check_at: null,
      last_heartbeat_at: null,
      last_action: null,
      restarts: 0,
    };
    this.watchdogTimer = null;
    this.healthTimer = null;
    // 被玩家/实体攻击：伤害管线统一分类；默认只记录，playerAttackReaction='evade' 时交给自保反射避让。
    this.playerAttackReaction = options.playerAttackReaction === 'evade' ? 'evade' : 'record';
    this.playerAttackWindowMs = options.playerAttackWindowMs ?? 8000;

    this.bot = null;
    this.state = 'idle'; // idle | connecting | connected | disconnected | quit
    this.disconnectReason = null;
    this.manualExit = false;
    this.connectedAt = null;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.lastExitAt = null;
    this.lastExitReason = null;
    this.motion = null; // 当前唯一的移动请求
    this.lastRequestId = null;
    this.chatCount = 0;
    // G08：死亡状态与记录（mineflayer 默认自动重生；重生只清 dead，不恢复旧任务）
    this.dead = false;
    this.deathCount = 0;
    this.lastDeath = null;
    this.lastRespawn = null;
    // G05：非 LLM 危险监测（每 200ms 检查行进方向前方 1.2 格是否有岩浆/火/仙人掌等）
    this.hazardCheckMs = options.hazardCheckMs ?? 200;
    this.hazardGuardEnabled = options.hazardGuard !== false;
    this.hazardTimer = null;
    this.lastGuard = null;
    this.lastFollow = null;
    // G05/G09：常驻自保反射（L0/L1 后台，不调用模型、不依赖命令或任务内核）。
    // 通过 getKernel 延迟读取内核，使 server.js 在装配 taskRuntime 后无需重建会话。
    this.kernel = null;
    // 自动反击骨架复用能力层：server.js 装配 taskRuntime 后挂上能力集与执行器 act（缺省反击，按武器/血量/敌人强度评估）。
    this.capabilities = null;
    this.capabilityAct = null;
    this.selfDefenseEnabled = options.selfDefense !== false;
    this.selfDefense = this.selfDefenseEnabled
      ? createSelfDefense({
        session: this,
        getKernel: () => this.kernel,
        getCapabilities: () => this.capabilities,
        getEnvironment: () => this.lastEnvScan,
        act: (name, params, meta) => {
          if (typeof this.capabilityAct !== 'function') {
            return Promise.reject(Object.assign(new Error('capability_unavailable'), { code: 'capability_unavailable' }));
          }
          return this.capabilityAct(name, params, meta);
        },
        options: {
          checkMs: options.selfDefenseCheckMs,
          cooldownMs: options.selfDefenseCooldownMs,
          hostileRadius: options.selfDefenseHostileRadius,
          escapeDistance: options.selfDefenseEscapeDistance,
          lowHealth: options.selfDefenseLowHealth,
          engageHealth: options.selfDefenseEngageHealth,
          criticalHealth: options.selfDefenseCriticalHealth,
          lowOxygen: options.selfDefenseLowOxygen,
          resumeDelayMs: options.selfDefenseResumeDelayMs,
          playerAttackWindowMs: options.playerAttackWindowMs,
          counterAttack: options.selfDefenseCounterAttack,
          attackTimeoutMs: options.selfDefenseAttackTimeoutMs,
          leashRadius: options.selfDefenseLeashRadius,
          attackRetryMs: options.selfDefenseAttackRetryMs,
          weapon: options.selfDefenseWeapon,
          now: options.selfDefenseNow,
          log: this.log,
        },
      })
      : null;
  }

  start() {
    this._connect();
    return this;
  }

  requestRecovery(action, opts = {}) {
    return this.recovery.acquire(action, opts);
  }

  releaseRecovery(token) {
    return this.recovery.release(token);
  }

  recordRecovery(action, opts = {}) {
    return this.recovery.record(action, opts);
  }

  // 绑定任务内核并把任务抢占/恢复事件记入恢复仲裁流水（不持有身体锁，只做观察记录）。
  bindKernel(kernel) {
    this.kernel = kernel || null;
    if (this._kernelUnsub) {
      try { this._kernelUnsub(); } catch (_) { /* ignore */ }
      this._kernelUnsub = null;
    }
    if (!kernel || typeof kernel.onEvent !== 'function') return;
    this._kernelUnsub = kernel.onEvent((ev) => {
      if (!ev) return;
      if (ev.type === 'task_preempted') {
        this.recovery.record('task_preempt', {
          priority: ev.by_priority ?? null,
          reason: ev.by || null,
          detail: { run_id: ev.run_id ?? null, task: ev.task ?? null, by: ev.by ?? null, by_run_id: ev.by_run_id ?? null },
        });
      } else if (ev.type === 'task_resumed') {
        this.recovery.record('task_resume', {
          reason: 'resumed',
          detail: { run_id: ev.run_id ?? null, task: ev.task ?? null },
        });
      }
    });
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
    if (this.positionGuard) {
      try { this.positionGuard.stop(); } catch (_) { /* ignore */ }
      this.positionGuard = null;
    }
    this.liveness = createEntityLivenessMonitor(bot, this.log, {
      transientMs: this.tuning.livenessTransientMs,
      cacheMaxMs: this.tuning.livenessCacheMaxMs,
      fatalThresholdMs: this.tuning.livenessFatalMs,
      desyncHardMs: this.tuning.livenessDesyncHardMs,
    });
    this.positionGuard = createPositionGuard(bot, this.liveness, this.log, this.recovery, {
      reconnectAfterTicks: this.tuning.positionReconnectAfterTicks,
      onRestore: (info) => this._onPositionGuardRestore(bot, info),
    });
    const { pathfinder } = require('mineflayer-pathfinder');
    bot.loadPlugin(pathfinder);
    // L1 生态插件依赖 bot.version/registry（连接后才就绪），未就绪时等 inject_allowed。
    if (!this._loadEcosystemPlugins(bot) && typeof bot.once === 'function') {
      bot.once('inject_allowed', () => {
        if (this.bot === bot) this._loadEcosystemPlugins(bot);
      });
    }

    bot.once('spawn', () => {
      // 旧 bot 迟到的 spawn 不得接管已新建的连接
      if (this.bot !== bot) return;
      this._loadEcosystemPlugins(bot);
      this._applyMovements(bot);
      this._enableAutoEat(bot);
      this.recovery.resetAll();
      this.state = 'connected';
      this.connectedAt = Date.now();
      this.reconnectAttempt = 0;
      if (this.liveness) this.liveness.tick();
      this._rememberSafePosition(bot);
      this._startBodyComponents(bot);
      this._startWatchdog(bot);
      this._startHazardGuard(bot);
      this._startPerception(bot);
      if (this.selfDefense) this.selfDefense.start();
      this.log(`spawn as ${this.config.username} on ${this.config.host}:${this.config.port}`);
    });

    bot.on('spawn', () => {
      if (this.bot !== bot) return;
      // mineflayer 每次重生都会再发 spawn；首次连接由上面的 once('spawn') 处理
      if (!this.dead) return;
      this.dead = false;
      const p = bot.entity && bot.entity.position;
      this.lastRespawn = {
        ts: Date.now(),
        x: p ? round(p.x) : null,
        y: p ? round(p.y) : null,
        z: p ? round(p.z) : null,
      };
      if (this._recoveryHandles.death) {
        this.recovery.release(this._recoveryHandles.death);
        delete this._recoveryHandles.death;
      }
      if (this.liveness) this.liveness.tick();
      if (this.damagePipeline) this.damagePipeline.flushDamageState();
      this._rememberSafePosition(bot);
      this.log(`respawned at ${this.lastRespawn.x},${this.lastRespawn.y},${this.lastRespawn.z}`);
    });

    bot.on('death', () => {
      if (this.bot !== bot) return;
      this.dead = true;
      this.deathCount += 1;
      // 死亡是最高优先级恢复：抢占自保等正在进行的恢复动作，重生后再释放。
      const decision = this.recovery.acquire('death', {
        priority: RECOVERY_PRIORITIES.death,
        reason: 'death',
        key: 'death',
      });
      if (decision && decision.accepted) this._recoveryHandles.death = decision.token;
      const p = bot.entity && bot.entity.position;
      this.lastDeath = {
        ts: Date.now(),
        x: p ? round(p.x) : null,
        y: p ? round(p.y) : null,
        z: p ? round(p.z) : null,
      };
      this.log(`died at ${this.lastDeath.x},${this.lastDeath.y},${this.lastDeath.z}`);
      // 死亡立即停止原任务（G08：停止原任务、记录死亡并通知）
      this._cancelMotion('died');
      if (bot.pathfinder) {
        try {
          bot.pathfinder.stop();
          bot.pathfinder.setGoal(null);
        } catch (err) {
          this.log(`death stop failed: ${err.message}`);
        }
      }
    });

    bot.on('end', (reason) => {
      // quit() 已清理旧 bot；login() 后旧 bot 迟到的 end 不得覆盖新连接
      if (this.bot !== bot) return;
      this._onEnd(reason || 'end');
    });

    bot.on('error', (err) => {
      if (this.bot !== bot) return;
      this.disconnectReason = `error:${err && err.message ? err.message : String(err)}`;
    });

    bot.on('kicked', (reason) => {
      if (this.bot !== bot) return;
      const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
      this.disconnectReason = `kicked:${text}`;
    });
  }

  // L1 生态插件（ADR 0002 §5.1）：只加载 npm 包，不复制源码；单个失败不影响连接。
  _loadEcosystemPlugins(bot) {
    if (!bot || typeof bot.loadPlugin !== 'function') return false;
    if (!bot.version || !bot.registry) return false;
    const load = (label, plugin) => {
      if (!plugin) return;
      try {
        bot.loadPlugin(plugin);
      } catch (err) {
        this.log(`plugin ${label} load failed: ${err && err.message ? err.message : String(err)}`);
      }
    };
    try { load('mineflayer-tool', require('mineflayer-tool').plugin); } catch (err) { this.log(`plugin tool require failed: ${err.message}`); }
    try { load('mineflayer-collectblock', require('mineflayer-collectblock').plugin); } catch (err) { this.log(`plugin collectblock require failed: ${err.message}`); }
    try { require('./primitives/pvp').loadCustomPvp(bot, { log: (msg) => this.log(msg) }); } catch (err) { this.log(`plugin custom-pvp require failed: ${err.message}`); }
    this._enableArmorManager(bot, load);
    try { load('mineflayer-auto-eat', require('mineflayer-auto-eat').loader); } catch (err) { this.log(`plugin auto-eat require failed: ${err.message}`); }
    try {
      const craftingUtil = require('mineflayer-crafting-util');
      load('mineflayer-crafting-util', (craftingUtil.plugin || craftingUtil.default)());
    } catch (err) { this.log(`plugin crafting-util require failed: ${err.message}`); }
    return true;
  }

  // 自动进食反射属于 L0/L1 后台；可用 autoEat:false 关闭。
  // armor-manager 自带的 playerCollect 自动穿甲既不清 legacy nbt 也不接 catch；
  // 重生后捡到带旧 nbt 的护甲会抛未处理的 rejection，整个 sidecar 进程退出。
  _enableArmorManager(bot, load) {
    let plugin = null;
    try { plugin = require('mineflayer-armor-manager'); } catch (err) { this.log(`plugin armor-manager require failed: ${err.message}`); return; }
    let autoListener = null;
    const origOn = bot.on;
    bot.on = function patchedOn(event, listener, ...rest) {
      if (event === 'playerCollect' && autoListener === null) autoListener = listener;
      return origOn.call(this, event, listener, ...rest);
    };
    try {
      load('mineflayer-armor-manager', plugin);
    } finally {
      bot.on = origOn;
    }
    if (autoListener) bot.removeListener('playerCollect', autoListener);
    const am = bot.armorManager;
    if (am && typeof am.equipAll === 'function') {
      const originalEquipAll = am.equipAll.bind(am);
      am.equipAll = async () => {
        sanitizeContainer(bot.inventory);
        await originalEquipAll();
      };
    }
    bot.on('playerCollect', (collector) => {
      if (!collector || collector.username !== bot.username) return;
      setTimeout(() => {
        if (bot !== this.bot) return;
        const manager = bot.armorManager;
        if (!manager || typeof manager.equipAll !== 'function') return;
        manager.equipAll().catch((err) => {
          this.log(`armor auto-equip failed: ${err && err.message ? err.message : String(err)}`);
        });
      }, 100);
    });
  }

  _enableAutoEat(bot) {
    if (this.config.autoEat === false) return;
    const ae = bot && bot.autoEat;
    if (!ae || typeof ae.enableAuto !== 'function') return;
    try {
      if (typeof ae.setOpts === 'function') ae.setOpts({ minHunger: 14, minHealth: 16 });
      ae.enableAuto();
    } catch (err) {
      this.log(`auto-eat enable failed: ${err && err.message ? err.message : String(err)}`);
    }
  }

  _applyMovements(bot) {
    // L1/G06：不挖方块、不搭桥或柱、不自由飞行；可开门留给 G12。
    const { Movements } = require('mineflayer-pathfinder');
    const harden = (mv) => {
      mv.canDig = false;
      mv.allow1by1towers = false;
      // mineflayer-pathfinder 的属性名拼写是 scafoldingBlocks（少一个 f），
      // 只写 scaffoldingBlocks 不生效，寻路时会拿背包里的泥土/圆石自动搭桥垫脚。
      mv.scafoldingBlocks = [];
      mv.scaffoldingBlocks = [];
      mv.allowFreeMotion = false;
      // 避让甜浆果丛、细雪、仙人掌、岩浆块；水仍只抬高代价、不进 blocksToAvoid。
      addAvoidBlocks(mv, bot);
      mv.liquidCost = WATER_LIQUID_COST;
    };
    try {
      const movements = new Movements(bot);
      harden(movements);
      if (bot.pathfinder && typeof bot.pathfinder.setMovements === 'function') {
        bot.pathfinder.setMovements(movements);
      }
      // pathfinder 不暴露当前 movements，这里保留引用供潜行/开门按需调整。
      this.movements = movements;
      // mineflayer-collectblock 自带一份 Movements，并在每次 collect() 时把它设成
      // pathfinder 的当前 movements（不会自动恢复）。这里同样收紧，并抬高液体代价
      // （不把水放进 blocksToAvoid，否则沼泽里掉进水里的掉落物捡不到、站在水里也走不动）。
      const cbMv = bot.collectBlock && bot.collectBlock.movements;
      if (cbMv) {
        harden(cbMv);
      }
      this.movementsApplied = true;
    } catch (err) {
      this.movementsApplied = false;
      this.log(`movements setup failed: ${err.message}`);
    }
  }

  // ------------------------------------------------------------------ 身体韧性：位置修复与存活看门狗
  _rememberSafePosition(bot) {
    const check = inspectEntity(bot);
    if (!check.ok || !check.entity) return false;
    const entity = check.entity;
    const p = entity.position;
    this.lastSafePosition = {
      x: p.x,
      y: p.y,
      z: p.z,
      ...(Number.isFinite(entity.yaw) ? { yaw: entity.yaw } : {}),
      ...(Number.isFinite(entity.pitch) ? { pitch: entity.pitch } : {}),
      ts: Date.now(),
    };
    return true;
  }

  _onPositionGuardRestore(bot, info) {
    if (this.bot !== bot) return;
    const issues = [];
    if (info.p_bad) issues.push('position_invalid');
    if (info.v_bad) issues.push('velocity_invalid');
    this.repairCount += 1;
    this.lastRepair = {
      ts: Date.now(),
      issues,
      from: info.from,
      to: info.to,
      source: 'position_guard',
    };
    this.watchdog.last_action = {
      ts: this.lastRepair.ts,
      action: 'position_repaired',
      reason: issues.join(',') || 'position_guard',
    };
  }

  // 修复锚点优先级：实体存活缓存（最近合法位置）> 最近安全位置 > 重生点 > 出生点 > 默认高处。
  _repairAnchor(bot) {
    const valid = (p) => p && [p.x, p.y, p.z].every((v) => typeof v === 'number' && Number.isFinite(v));
    const cached = this.liveness && typeof this.liveness.getCachedPos === 'function'
      ? this.liveness.getCachedPos() : null;
    if (valid(cached)) {
      const extra = valid(this.lastSafePosition) ? this.lastSafePosition : {};
      return {
        x: cached.x, y: cached.y, z: cached.z,
        ...(Number.isFinite(extra.yaw) ? { yaw: extra.yaw } : {}),
        ...(Number.isFinite(extra.pitch) ? { pitch: extra.pitch } : {}),
      };
    }
    if (valid(this.lastSafePosition)) {
      const { x, y, z, yaw, pitch } = this.lastSafePosition;
      return { x, y, z, ...(Number.isFinite(yaw) ? { yaw } : {}), ...(Number.isFinite(pitch) ? { pitch } : {}) };
    }
    if (valid(this.lastRespawn)) {
      return { x: this.lastRespawn.x, y: this.lastRespawn.y, z: this.lastRespawn.z };
    }
    const sp = bot && bot.spawnPoint;
    if (valid(sp)) return { x: sp.x, y: sp.y, z: sp.z };
    return { x: 0, y: 64, z: 0 };
  }

  _repairPosition(bot, issues) {
    // 修复前先停掉在途移动/寻路，避免用坏坐标继续算路径。
    if (this.motion) this.stop();
    if (bot && bot.pathfinder) {
      try {
        bot.pathfinder.stop();
        bot.pathfinder.setGoal(null);
      } catch (err) {
        this.log(`position repair stop failed: ${err.message}`);
      }
    }
    const anchor = this._repairAnchor(bot);
    const res = repairEntity(bot, { fallback: anchor });
    if (!res.repaired) return res;
    this.repairCount += 1;
    const to = res.to && res.to.position;
    this.lastRepair = {
      ts: Date.now(),
      issues: res.issues,
      from: res.from,
      to: res.to,
      source: res.source || 'anchor',
    };
    this.log(`position repaired: ${res.issues.join(',')} -> ${to ? `${round(to.x)},${round(to.y)},${round(to.z)}` : 'unknown'}`);
    if (to && [to.x, to.y, to.z].every((v) => typeof v === 'number' && Number.isFinite(v))) {
      const entity = bot.entity;
      this.lastSafePosition = {
        x: to.x,
        y: to.y,
        z: to.z,
        ...(entity && Number.isFinite(entity.yaw) ? { yaw: entity.yaw } : {}),
        ...(entity && Number.isFinite(entity.pitch) ? { pitch: entity.pitch } : {}),
        ts: Date.now(),
      };
    }
    return res;
  }

  // 移动类动作入口守卫：坐标非法时先尝试修复，修复不了返回 false 由调用方拒绝本次动作。
  _guardPosition(bot) {
    const check = inspectEntity(bot);
    if (check.ok) {
      this._rememberSafePosition(bot);
      return true;
    }
    if (check.issues.includes('entity_missing')) return false;
    const res = this._repairPositionGuarded(bot, check.issues, 'move_entry');
    return res.repaired === true;
  }

  // 位置修复也走恢复仲裁：优先级高于自保撤离，低于死亡；被更高优先级挡住时不做修复。
  _repairPositionGuarded(bot, issues, source) {
    const decision = this.recovery.acquire('position_repair', {
      priority: RECOVERY_PRIORITIES.position_repair,
      reason: issues.join(','),
      key: 'position_repair',
      detail: { source },
    });
    if (!decision || decision.accepted !== true) {
      return { repaired: false, blockedBy: decision && decision.blockedBy ? decision.blockedBy.action : null };
    }
    try {
      return this._repairPosition(bot, issues);
    } finally {
      this.recovery.release(decision.token);
    }
  }

  _noteHeartbeat() {
    this.watchdog.last_heartbeat_at = Date.now();
  }

  // 心跳来源：服务端任意下行包（真实 mineflayer 的 bot._client）以及关键实体事件。
  // 替身没有 _client 时不挂包监听，由看门狗在实体合法时按检查周期续期，避免误判卡死。
  _attachHeartbeat(bot) {
    this._detachHeartbeat();
    if (!bot) return;
    const note = () => {
      if (this.bot === bot) this._noteHeartbeat();
    };
    if (typeof bot.on === 'function') {
      for (const event of ['spawn', 'death', 'health', 'entityHurt']) bot.on(event, note);
    }
    const client = bot._client;
    if (client && typeof client.on === 'function') {
      const handler = () => {
        if (this.bot === bot) this._noteHeartbeat();
      };
      try {
        client.on('packet', handler);
        this._heartbeat = { bot, client, handler };
      } catch (_) {
        this._heartbeat = null;
      }
    }
  }

  _detachHeartbeat() {
    const hb = this._heartbeat;
    if (!hb) return;
    this._heartbeat = null;
    try {
      if (hb.client && typeof hb.client.removeListener === 'function') {
        hb.client.removeListener('packet', hb.handler);
      }
    } catch (_) {
      // ignore
    }
  }

  _startBodyComponents(bot) {
    this.locomotion = createLocomotionRecovery(bot, this.log);
    this.environmentPerception = this.environmentScanEnabled
      ? createEnvironmentPerception(bot, this.log)
      : null;
    this.damagePipeline = createDamagePipeline({
      bot,
      log: this.log,
      liveness: this.liveness,
      envPerception: this.environmentPerception,
      options: {
        playerAttackReaction: this.playerAttackReaction,
        processIntervalMs: this.tuning.damageProcessIntervalMs,
      },
      onPlayerEvade: (attacker) => {
        if (this.selfDefense) this.selfDefense.notePlayerAttack(attacker);
      },
    });
    this.healthWatchdog = createHealthIntegrityWatchdog(
      bot,
      this.log,
      () => this._onSilentDamage(bot),
      () => (this.damagePipeline ? this.damagePipeline.getLastReactionAt() : 0),
      {
        dropThreshold: this.tuning.healthWatchdogDropThreshold,
        windowMs: this.tuning.healthWatchdogWindowMs,
        triggerCooldownMs: this.tuning.healthWatchdogCooldownMs,
      },
    );
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = setInterval(() => {
      if (this.bot !== bot || this.state !== 'connected' || this.dead || !this.healthWatchdog) return;
      this.healthWatchdog.tick();
    }, this.tuning.watchdogCheckMs);
    if (typeof this.healthTimer.unref === 'function') this.healthTimer.unref();
    if (this.fatalDesync) {
      try { this.fatalDesync.stop(); } catch (_) { /* ignore */ }
      this.fatalDesync = null;
    }
    this.fatalDesync = createFatalDesyncRecovery(
      bot,
      this.liveness,
      this.log,
      (ctx) => this.recovery.report('DESYNC', ctx),
      { intervalMs: this.tuning.fatalDesyncIntervalMs },
    );
  }

  _stopBodyComponents(bot) {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.fatalDesync) {
      try { this.fatalDesync.stop(); } catch (_) { /* ignore */ }
      this.fatalDesync = null;
    }
    if (this.positionGuard) {
      try { this.positionGuard.stop(); } catch (_) { /* ignore */ }
      this.positionGuard = null;
    }
    if (this.damagePipeline) {
      try { this.damagePipeline.stop(); } catch (_) { /* ignore */ }
    }
    this._stopPerception();
    this._stopHazardGuard();
    if (this.selfDefense) this.selfDefense.stop();
    this.healthWatchdog = null;
    this.locomotion = null;
    if (bot) {
      // 仅清理与 bot 绑定的引用，保留最后状态供 /status 查看
    }
  }

  _startPerception(bot) {
    this._stopPerception();
    if (!this.environmentScanEnabled || !this.environmentPerception) return;
    const run = () => {
      if (this.bot !== bot || this.state !== 'connected') return;
      this._runEnvironmentScan(bot);
    };
    run();
    const intervalMs = this.tuning.perceptionIntervalMs;
    if (Number.isFinite(intervalMs) && intervalMs > 0) {
      this.environmentTimer = setInterval(run, intervalMs);
      if (typeof this.environmentTimer.unref === 'function') this.environmentTimer.unref();
    }
  }

  _stopPerception() {
    if (this.environmentTimer) clearInterval(this.environmentTimer);
    this.environmentTimer = null;
  }

  _runEnvironmentScan(bot) {
    if (!this.environmentPerception) return null;
    try {
      const scan = this.environmentPerception.scan(this.tuning.perceptionRadius);
      this.lastEnvScan = scan;
      this.environmentScanAt = Date.now();
      this.environmentError = null;
      return scan;
    } catch (err) {
      this.environmentError = err && err.message ? err.message : String(err);
      this.log(`environment scan failed: ${this.environmentError}`);
      return null;
    }
  }

  _onSilentDamage(bot) {
    if (this.state !== 'connected' || this.dead || this.bot !== bot) return;
    const pos = bot && bot.entity && bot.entity.position;
    if (!isValidPosition(pos)) {
      this.recovery.report('DESYNC', { source: 'silent_damage', hp: num(bot.health) });
    } else {
      this.recovery.report('CRITICAL_HP', { source: 'silent_damage', hp: num(bot.health) });
    }
  }

  // 恢复仲裁回调：唯一执行断开/重连的出口（watchdog/desync/position guard 等都只上报症状）。
  _recoveryReconnect(reason, ctx) {
    const bot = this.bot;
    if (!bot) return false;
    if (this.state !== 'connected' && this.state !== 'connecting') return false;
    const source = ctx && ctx.source ? ctx.source : reason;
    this.watchdog.restarts += 1;
    this.watchdog.last_action = { ts: Date.now(), action: 'reconnect', reason: source };
    this.log(`recovery reconnect: ${source}`);
    this.recovery.releaseAll(`recovery_reconnect:${source}`);
    this._stopWatchdog();
    this.watchdog.state = 'offline';
    this._stopBodyComponents(bot);
    this._cancelMotion('disconnected');
    this._clearFollow();
    this.bot = null;
    try {
      if (typeof bot.quit === 'function') bot.quit();
    } catch (err) {
      this.log(`recovery quit failed: ${err.message}`);
    }
    this.state = 'disconnected';
    this.disconnectReason = `recovery:${source}`;
    this.lastExitAt = Date.now();
    this.lastExitReason = this.disconnectReason;
    this._scheduleReconnect();
    return true;
  }

  _recoveryCancelMotion(reason, ctx) {
    if (this.motion) this._cancelMotion('stop');
    const bot = this.bot;
    if (bot && bot.pathfinder) {
      try {
        bot.pathfinder.stop();
        bot.pathfinder.setGoal(null);
      } catch (err) {
        this.log(`recovery stop failed: ${err.message}`);
      }
    }
    if (reason) this.log(`recovery cancel motion: ${reason}${ctx && ctx.source ? ` source=${ctx.source}` : ''}`);
  }

  _recoveryBlindSurvival(ctx) {
    if (this.state !== 'connected' || this.dead || !this.bot || !this.locomotion) return;
    this._recoveryCancelMotion('recovery_blind_survival', ctx);
    const scan = this.lastEnvScan;
    const stuckClass = scan && scan.valid ? scan.stuckClass : 'movement_blocked';
    const label = ctx && ctx.stuck ? 'blind_survival_stuck' : 'blind_survival';
    Promise.resolve(this.locomotion.runHazardEscape(stuckClass, scan, label))
      .catch((err) => this.log(`recovery blind survival failed: ${err && err.message ? err.message : String(err)}`));
  }

  _recoveryEscape(ctx) {
    if (this.state !== 'connected' || this.dead || !this.bot || !this.locomotion) return;
    this._recoveryCancelMotion('recovery_escape', ctx);
    Promise.resolve(this.locomotion.runEscapeSequence('recovery_escape', this.lastEnvScan))
      .catch((err) => this.log(`recovery escape failed: ${err && err.message ? err.message : String(err)}`));
  }

  _startWatchdog(bot) {
    this._stopWatchdog();
    if (!this.watchdog.enabled) return;
    this.watchdog.state = 'alive';
    this.watchdog.last_check_at = Date.now();
    this._noteHeartbeat();
    this._attachHeartbeat(bot);
    this.watchdogTimer = setInterval(() => this._checkBody(bot), this.tuning.watchdogCheckMs);
    if (typeof this.watchdogTimer.unref === 'function') this.watchdogTimer.unref();
  }

  _stopWatchdog() {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
    this._detachHeartbeat();
    this.watchdog.state = 'idle';
  }

  _checkBody(bot) {
    if (this.bot !== bot) return;
    const now = Date.now();
    this.watchdog.last_check_at = now;
    if (this.state !== 'connected') {
      this.watchdog.state = 'offline';
      return;
    }
    if (this.liveness) this.liveness.tick();
    if (this.dead) {
      this.watchdog.state = 'dead';
      return;
    }
    const livenessState = this.liveness ? this.liveness.getState() : 'LIVE_VALID';
    if (livenessState === 'LIVE_VALID') {
      this._rememberSafePosition(bot);
      if (this._heartbeat) {
        const last = this.watchdog.last_heartbeat_at;
        if (last !== null && now - last > this.tuning.watchdogTimeoutMs) {
          this.watchdog.state = 'stalled';
          this.recovery.report('DESYNC', { source: 'no_heartbeat', timeout_ms: this.tuning.watchdogTimeoutMs });
          return;
        }
      } else {
        this.watchdog.last_heartbeat_at = now;
      }
      this.watchdog.state = 'alive';
      return;
    }
    this.watchdog.state = 'invalid';
    if (this._heartbeat) {
      const last = this.watchdog.last_heartbeat_at;
      if (last !== null && now - last > this.tuning.watchdogTimeoutMs) {
        this.watchdog.state = 'stalled';
        this.recovery.report('DESYNC', { source: 'no_heartbeat', timeout_ms: this.tuning.watchdogTimeoutMs });
      }
    }
  }

  _watchdogView() {
    return {
      enabled: this.watchdog.enabled,
      state: this.watchdog.state,
      check_ms: this.tuning.watchdogCheckMs,
      timeout_ms: this.tuning.watchdogTimeoutMs,
      last_check_at: this.watchdog.last_check_at,
      last_heartbeat_at: this.watchdog.last_heartbeat_at,
      last_action: this.watchdog.last_action,
      restarts: this.watchdog.restarts,
      liveness_state: this.liveness ? this.liveness.getState() : null,
      liveness_invalid_ms: this.liveness ? this.liveness.getInvalidMs() : null,
    };
  }

  _livenessView() {
    if (!this.liveness) return null;
    return {
      state: this.liveness.getState(),
      invalid_ms: this.liveness.getInvalidMs(),
      cached_pos: this.liveness.getCachedPos(),
      cached_age_ms: this.liveness.getCachedAge(),
    };
  }

  _startHazardGuard(bot) {
    this._stopHazardGuard();
    if (!this.hazardGuardEnabled) return;
    this.hazardTimer = setInterval(() => {
      if (this.state !== 'connected' || !this.bot || !this.motion) return;
      const p = bot.entity && bot.entity.position;
      const v = bot.entity && bot.entity.velocity;
      if (!p || !v) return;
      const speed = Math.sqrt(v.x * v.x + v.z * v.z);
      if (speed < 0.05) return;
      // 行进方向前方 1.2 格的脚/头两格是否危险方块
      const ahead = { x: p.x + (v.x / speed) * 1.2, z: p.z + (v.z / speed) * 1.2 };
      const bx = Math.floor(ahead.x);
      const by = Math.floor(p.y);
      const bz = Math.floor(ahead.z);
      let hazard = null;
      const { Vec3 } = require('vec3');
      for (const dy of [0, 1]) {
        // prismarine-world 的 blockAt 需要 Vec3（内部调用 pos.floored()），传普通对象会崩溃。
        const block = typeof bot.blockAt === 'function' ? bot.blockAt(new Vec3(bx, by + dy, bz)) : null;
        if (block && HAZARD_BLOCKS.has(block.name)) {
          hazard = { name: block.name, x: bx, y: by + dy, z: bz };
          break;
        }
      }
      if (!hazard) return;
      // 1 秒内停止向危险前进：立即停 pathfinder 并以 hazard 收口当前移动，不依赖任何模型
      const hadMotion = Boolean(this.motion);
      this._cancelMotion('hazard');
      try {
        bot.pathfinder.stop();
        bot.pathfinder.setGoal(null);
      } catch (err) {
        this.log(`hazard stop failed: ${err.message}`);
      }
      this.lastGuard = { ts: Date.now(), hazard, stopped_motion: hadMotion };
      this.log(`hazard guard stopped motion: ${hazard.name} at ${hazard.x},${hazard.y},${hazard.z}`);
    }, this.hazardCheckMs);
    if (typeof this.hazardTimer.unref === 'function') this.hazardTimer.unref();
  }

  _stopHazardGuard() {
    if (this.hazardTimer) clearInterval(this.hazardTimer);
    this.hazardTimer = null;
  }

  _clearFollow() {
    const f = this._follow;
    if (!f) return;
    clearTimeout(f.timer);
    clearInterval(f.poll);
    this._follow = null;
  }

  _onEnd(reason) {
    const bot = this.bot;
    this._stopWatchdog();
    this.watchdog.state = 'offline';
    this._stopBodyComponents(bot);
    this.recovery.releaseAll('disconnect');
    this._cancelMotion('disconnected');
    this._clearFollow();
    this.bot = null;
    if (this.manualExit) {
      // 手动退出后 socket 关闭仍会触发 end；保持 quit 状态，区别于意外断线
      this.state = 'quit';
      this.disconnectReason = this.disconnectReason || 'manual_exit';
      return;
    }
    this.state = 'disconnected';
    this.disconnectReason = this.disconnectReason || `end:${reason}`;
    this.lastExitAt = Date.now();
    this.lastExitReason = this.disconnectReason;
    this._scheduleReconnect();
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
    const control = (name) => (bot && typeof bot.getControlState === 'function'
      ? Boolean(bot.getControlState(name)) : null);
    const deg = (rad) => round((Number(rad) || 0) * 180 / Math.PI);
    const damage = this.damagePipeline && typeof this.damagePipeline.status === 'function'
      ? this.damagePipeline.status()
      : {
        player_attack_reaction: this.playerAttackReaction,
        attack_count: 0,
        player_attack_count: 0,
        last_attack: null,
        recent_attacks: [],
        damage_state: 'safe',
        damage_window_size: 0,
        last_reaction_at: 0,
        hazard_zones: 0,
      };
    const self = bot && bot.entity ? {
      x: round(bot.entity.position.x),
      y: round(bot.entity.position.y),
      z: round(bot.entity.position.z),
      health: num(bot.health),
      food: num(bot.food),
      gamemode: bot.game && bot.game.gameMode ? bot.game.gameMode : null,
      on_ground: typeof bot.entity.onGround === 'boolean' ? bot.entity.onGround : null,
      sneak: control('sneak'),
      sprinting: control('sprint'),
      in_water: typeof bot.entity.isInWater === 'boolean' ? bot.entity.isInWater : null,
      oxygen: num(bot.oxygenLevel),
      blocking: Boolean(bot.usingHeldItem || (bot.entity && bot.entity.usingItem)),
      held: bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count } : null,
      yaw_deg: bot.entity.yaw === undefined ? null : deg(bot.entity.yaw),
      pitch_deg: bot.entity.pitch === undefined ? null : deg(bot.entity.pitch),
    } : null;

    return {
      ts: Date.now(),
      state: this.state,
      connected: this.state === 'connected',
      username: this.config.username,
      server: `${this.config.host}:${this.config.port}`,
      self,
      dead: this.dead,
      death_count: this.deathCount,
      last_death: this.lastDeath,
      last_respawn: this.lastRespawn,
      players: bot && typeof bot.players === 'object' && bot.players
        ? Object.keys(bot.players)
        : [],
      disconnect_reason: this.disconnectReason,
      manual_exit: this.manualExit,
      last_exit_at: this.lastExitAt,
      last_exit_reason: this.lastExitReason,
      reconnect_attempt: this.reconnectAttempt,
      connected_at: this.connectedAt,
      motion: this._motionView(bot),
      last_request_id: this.lastRequestId,
      chat_count: this.chatCount,
      last_guard: this.lastGuard,
      last_follow: this.lastFollow,
      last_repair: this.lastRepair,
      repair_count: this.repairCount,
      watchdog: this._watchdogView(),
      liveness: this._livenessView(),
      recovery: this.recovery.status(),
      attack_count: damage.attack_count,
      player_attack_count: damage.player_attack_count,
      last_attack: damage.last_attack,
      recent_attacks: damage.recent_attacks.slice(-10),
      damage: damage,
      environment: {
        enabled: this.environmentScanEnabled,
        interval_ms: this.tuning.perceptionIntervalMs,
        radius: this.tuning.perceptionRadius,
        scanned_at: this.environmentScanAt,
        error: this.environmentError,
        last_scan: this.lastEnvScan,
      },
      last_self_defense: this.selfDefense ? this.selfDefense.status().last : null,
      self_defense_paused: this.selfDefense ? this.selfDefense.status().paused : null,
      last_self_defense_resume: this.selfDefense ? this.selfDefense.status().last_resume : null,
      self_defense_attack: this.selfDefense ? this.selfDefense.status().attack : null,
    };
  }

  _motionView(bot) {
    const motion = this.motion;
    if (!motion) return null;
    if (motion.type === 'follow') {
      const target = bot && bot.players && bot.players[motion.player];
      const entity = target && target.entity;
      const p = bot && bot.entity && bot.entity.position;
      let dist = null;
      if (p && entity && entity.position) {
        const dx = p.x - entity.position.x;
        const dz = p.z - entity.position.z;
        dist = Math.sqrt(dx * dx + dz * dz);
      }
      return {
        type: 'follow',
        request_id: motion.requestId,
        player: motion.player,
        range: motion.range,
        distance: dist === null ? null : round(dist),
        within: dist !== null && dist <= motion.range,
        started_at: motion.startedAt,
      };
    }
    return {
      type: motion.type || 'move',
      request_id: motion.requestId,
      target: motion.target,
      started_at: motion.startedAt,
    };
  }

  // ------------------------------------------------------------------ L1 inventory / equip / toss / eat / interact
  _itemView(it) {
    if (!it) return null;
    return {
      slot: it.slot,
      name: it.name,
      count: it.count,
      metadata: it.metadata ?? null,
      display_name: it.displayName || it.name,
    };
  }

  inventory() {
    const bot = this._requireBot();
    const raw = bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : [];
    const slots = bot.inventory && Array.isArray(bot.inventory.slots) ? bot.inventory.slots : [];
    const equipment = {
      head: this._itemView(slots[5]),
      torso: this._itemView(slots[6]),
      legs: this._itemView(slots[7]),
      feet: this._itemView(slots[8]),
      offhand: this._itemView(slots[45]),
    };
    return {
      items: raw.map((it) => this._itemView(it)),
      total_count: raw.reduce((sum, it) => sum + (Number(it.count) || 0), 0),
      held_slot: typeof bot.quickBarSlot === 'number' ? bot.quickBarSlot : null,
      held_item: this._itemView(bot.heldItem),
      equipment,
      food: num(bot.food),
      health: num(bot.health),
    };
  }

  // 背包整理（G04）：只做同物品、同 metadata 的散叠合并；点击序列全在脚本内确定执行。
  async sortInventory() {
    const bot = this._requireBot();
    sanitizeContainer(bot.inventory);
    const inv = bot.inventory || {};
    const raw = typeof inv.items === 'function' ? inv.items() : [];
    // 主背包 9–35 + 快捷栏 36–44；不动合成格/护甲/副手槽。
    const stacks = new Map();
    for (const it of raw) {
      if (!it || !Number.isInteger(it.slot) || it.slot < 9 || it.slot > 44) continue;
      stacks.set(it.slot, { slot: it.slot, name: it.name, metadata: it.metadata ?? 0, count: Number(it.count) || 0 });
    }
    const maxStackOf = (name) => {
      const def = bot.registry && bot.registry.itemsByName ? bot.registry.itemsByName[name] : null;
      const n = def && Number.isFinite(def.stackSize) ? def.stackSize : 64;
      return n > 0 ? n : 64;
    };
    const groups = new Map();
    for (const st of stacks.values()) {
      if (st.count <= 0) continue;
      const key = `${st.name}\u0000${st.metadata}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(st);
    }
    let merges = 0;
    let clicks = 0;
    for (const group of groups.values()) {
      const max = maxStackOf(group[0].name);
      if (max <= 1 || group.length < 2) continue;
      group.sort((a, b) => a.slot - b.slot);
      // 只合并散叠（非满叠）；满叠不动，最后最多剩一叠散叠。
      for (let guard = 0; guard < 64; guard += 1) {
        const partial = group.filter((s) => s.count > 0 && s.count < max);
        if (partial.length < 2) break;
        const target = partial[0];
        const source = partial[1];
        const s = source.count;
        const t = target.count;
        const room = max - t;
        const moved = Math.min(s, room);
        await bot.clickWindow(source.slot, 0, 0); // 左键拾起源叠
        await bot.clickWindow(target.slot, 0, 0); // 左键放到目标叠（服务端自动合并到上限）
        clicks += 2;
        if (moved < s) {
          await bot.clickWindow(source.slot, 0, 0); // 目标已满，余量放回原槽
          clicks += 1;
        }
        target.count = t + moved;
        source.count = s - moved;
        merges += 1;
      }
    }
    return { sorted: { merges, clicks }, inventory: this.inventory() };
  }

  async equip(itemName, destination) {
    const bot = this._requireBot();
    const name = String(itemName == null ? '' : itemName).trim();
    let dest = String(destination == null ? 'hand' : destination).trim().toLowerCase();
    const allowed = ['hand', 'head', 'torso', 'legs', 'feet', 'off-hand', 'offhand'];
    if (!name) throw Object.assign(new Error('invalid_item'), { code: 'invalid_item' });
    if (!allowed.includes(dest)) throw Object.assign(new Error('invalid_destination'), { code: 'invalid_destination' });
    // L2 目录写 off-hand，mineflayer 的 armorSlots 也是 off-hand；兼容两种写法。
    if (dest === 'offhand') dest = 'off-hand';
    sanitizeContainer(bot.inventory);
    const syncWindow = async () => {
      if (typeof bot._syncWindow !== 'function') return;
      try { await bot._syncWindow(bot.inventory); } catch (_) { /* 核对失败按未装备处理 */ }
    };
    // 点击前先对齐服务端窗口状态：stateId 过期时第一次点击会被服务端忽略，物品留在原槽位。
    await syncWindow();
    let lastDetail = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const items = bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : [];
      const item = items.find((it) => it.name === name);
      if (!item) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
      await bot.equip(item, dest);
      // 写后核对：服务端会拒绝把非护甲放进护甲槽并回滚（如 apple→head），此时客户端预测已落空。
      // 同步一次背包窗口再核对目标槽位，未落入则如实返回 wrong_item。
      await syncWindow();
      const destSlot = typeof bot.getEquipmentDestSlot === 'function' ? bot.getEquipmentDestSlot(dest) : null;
      if (!Number.isInteger(destSlot) || !Array.isArray(bot.inventory && bot.inventory.slots)) {
        return { equipped: { name, destination: dest }, inventory: this.inventory() };
      }
      const landed = bot.inventory.slots[destSlot];
      if (landed && landed.name === name) {
        return { equipped: { name, destination: dest }, inventory: this.inventory() };
      }
      lastDetail = { item: name, destination: dest, actual: landed ? landed.name : null };
    }
    throw Object.assign(new Error('wrong_item'), {
      code: 'wrong_item',
      detail: lastDetail || { item: name, destination: dest, actual: null },
    });
  }

  async toss(itemName, count) {
    const bot = this._requireBot();
    const name = String(itemName == null ? '' : itemName).trim();
    if (!name) throw Object.assign(new Error('invalid_item'), { code: 'invalid_item' });
    const n = Number(count);
    if (!Number.isInteger(n) || n < 1) throw Object.assign(new Error('invalid_count'), { code: 'invalid_count' });
    const items = bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : [];
    const item = items.find((it) => it.name === name);
    if (!item) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
    if (n > item.count) throw Object.assign(new Error('invalid_count'), { code: 'invalid_count' });
    // mineflayer 的 toss(itemType, ...) 需要数值 itemType（registry id），即 Item.type。
    // 旧代码传 item.id（字符串名/非 id），会触发 "Invalid itemType" 断言并返回 500。
    const itemType = item.type ?? item.id;
    await bot.toss(itemType, item.metadata ?? null, n);
    return { tossed: { name, count: n }, inventory: this.inventory() };
  }

  async eat(itemName) {
    const bot = this._requireBot();
    const items = bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : [];
    const foodsByName = bot.registry && bot.registry.foodsByName ? bot.registry.foodsByName : null;
    const isFood = (item) => (foodsByName ? Boolean(foodsByName[item.name]) : false);
    let item;
    if (itemName) {
      const name = String(itemName).trim();
      item = items.find((it) => it.name === name);
      if (!item) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
      if (!isFood(item)) throw Object.assign(new Error('not_food'), { code: 'not_food' });
    } else {
      item = items.find((it) => isFood(it));
      if (!item) throw Object.assign(new Error('no_food'), { code: 'no_food' });
    }
    // mineflayer 在 food===20 时对普通食物抛 "Food is full"（无 code → 500）。
    // 前置转成带 code 的业务错误，让 server 映射为 400，避免内部错误外泄。
    const gameMode = bot.game && bot.game.gameMode;
    if (gameMode !== 'creative' && !ALWAYS_CONSUMABLES.has(item.name) && num(bot.food) === 20) {
      throw Object.assign(new Error('food_full'), { code: 'food_full' });
    }
    const before = num(bot.food);
    sanitizeContainer(bot.inventory);
    await bot.equip(item, 'hand');
    await bot.consume();
    return { ate: { name: item.name, count: 1 }, food_before: before, food_after: num(bot.food) };
  }

  async interact(x, y, z) {
    const bot = this._requireBot();
    const nx = num(x);
    const ny = num(y);
    const nz = num(z);
    if (nx === null || ny === null || nz === null) {
      throw Object.assign(new Error('invalid_target'), { code: 'invalid_target' });
    }
    const { Vec3 } = require('vec3');
    const pos = new Vec3(Math.floor(nx), Math.floor(ny), Math.floor(nz));
    const block = typeof bot.blockAt === 'function' ? bot.blockAt(pos) : null;
    if (!block) throw Object.assign(new Error('block_missing'), { code: 'block_missing' });
    const name = String(block.name || '');
    // L1 G07：只操作门/活板门/栅栏门/按钮/拉杆，不碰未知机关。
    if (!/(?:^|_)(?:door|trapdoor|fence_gate|button|lever)$/.test(name)) {
      throw Object.assign(new Error('not_interactable'), { code: 'not_interactable' });
    }
    const p = bot.entity && bot.entity.position;
    if (p && Math.sqrt((p.x - pos.x) ** 2 + (p.y - pos.y) ** 2 + (p.z - pos.z) ** 2) > 5) {
      throw Object.assign(new Error('out_of_range'), { code: 'out_of_range' });
    }
    await bot.activateBlock(block);
    return { interacted: { name, x: pos.x, y: pos.y, z: pos.z } };
  }

  // G07 举盾格挡：按住使用键 hold_ms 毫秒后释放，期间记录服务端同步的格挡状态。
  async shield(opts = {}) {
    const bot = this._requireBot();
    if (this.dead) throw Object.assign(new Error('dead'), { code: 'dead' });
    if (opts.offhand !== undefined && typeof opts.offhand !== 'boolean') {
      throw Object.assign(new Error('invalid_option'), { code: 'invalid_option' });
    }
    const offhand = opts.offhand === true;
    const slots = bot.inventory && Array.isArray(bot.inventory.slots) ? bot.inventory.slots : [];
    const item = offhand ? slots[45] : bot.heldItem;
    const name = item && item.name ? String(item.name) : '';
    if (!(name === 'shield' || name.endsWith('_shield'))) {
      throw Object.assign(new Error('no_shield'), { code: 'no_shield' });
    }
    const holdMs = Math.max(0, Math.min(60000, num(opts.hold_ms) ?? 1000));
    if (typeof bot.activateItem !== 'function' || typeof bot.deactivateItem !== 'function') {
      throw Object.assign(new Error('shield_unsupported'), { code: 'shield_unsupported' });
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try { bot.deactivateItem(); } catch (err) { /* ignore */ }
    };
    const handle = { release };
    this._shield = handle;
    const startedAt = Date.now();
    bot.activateItem(offhand);
    const isBlocking = () => Boolean(bot.usingHeldItem || (bot.entity && bot.entity.usingItem));
    return await new Promise((resolve) => {
      let observedMs = 0;
      let everBlocking = false;
      const sample = setInterval(() => {
        if (isBlocking()) {
          everBlocking = true;
          observedMs += 100;
        }
      }, 100);
      const timer = setTimeout(() => {
        clearInterval(sample);
        const held = Date.now() - startedAt;
        release();
        if (this._shield === handle) this._shield = null;
        resolve({
          shield: name,
          offhand,
          blocking: everBlocking,
          hold_ms: held,
          observed_ms: Math.min(observedMs, held),
          released: true,
        });
      }, holdMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  // G06 转向：真实设置角色视线/朝向到指定点，返回实际 yaw/pitch（度）。
  async turn(opts = {}) {
    const bot = this._requireBot();
    if (this.dead) throw Object.assign(new Error('dead'), { code: 'dead' });
    const x = num(opts.x);
    const y = num(opts.y);
    const z = num(opts.z);
    if (x === null || y === null || z === null) {
      throw Object.assign(new Error('invalid_target'), { code: 'invalid_target' });
    }
    if (typeof bot.lookAt !== 'function') {
      throw Object.assign(new Error('look_unsupported'), { code: 'look_unsupported' });
    }
    const { Vec3 } = require('vec3');
    await bot.lookAt(new Vec3(x, y, z), true);
    const deg = (rad) => round((Number(rad) || 0) * 180 / Math.PI);
    const p = bot.entity && bot.entity.position;
    return {
      looked_at: { x, y, z },
      yaw_deg: bot.entity && bot.entity.yaw !== undefined ? deg(bot.entity.yaw) : null,
      pitch_deg: bot.entity && bot.entity.pitch !== undefined ? deg(bot.entity.pitch) : null,
      position: p ? { x: round(p.x), y: round(p.y), z: round(p.z) } : null,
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
    if (this.dead) {
      const err = new Error('dead');
      err.code = 'dead';
      throw err;
    }
    if (!this._guardPosition(bot)) {
      throw Object.assign(new Error('invalid_position'), { code: 'invalid_position' });
    }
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
    if (opts.sneak !== undefined && typeof opts.sneak !== 'boolean') {
      throw Object.assign(new Error('invalid_option'), { code: 'invalid_option' });
    }
    const sneak = opts.sneak === true;
    if (opts.avoid_water !== undefined && typeof opts.avoid_water !== 'boolean') {
      throw Object.assign(new Error('invalid_option'), { code: 'invalid_option' });
    }
    const avoidWater = opts.avoid_water === true;

    const range = num(opts.range) ?? 1;
    const timeoutMs = num(opts.timeout_ms) ?? DEFAULT_MOVE_TIMEOUT_MS;
    const requestId = opts.request_id || null;
    this.lastRequestId = requestId;

    const { goals } = require('mineflayer-pathfinder');
    const { Vec3 } = require('vec3');
    const motion = {
      requestId,
      target: { x, y, z, range },
      startedAt: Date.now(),
    };
    const pfMovements = this.movements || (bot.pathfinder && bot.pathfinder.movements) || null;
    // collectBlock 每次 collect() 都会把 pathfinder 的 movements 换成它自己那份；这里切回统一配置。
    if (this.movements && bot.pathfinder && typeof bot.pathfinder.setMovements === 'function'
      && bot.pathfinder.movements !== this.movements) {
      bot.pathfinder.setMovements(this.movements);
    }
    const restoreAvoid = avoidWater && pfMovements ? applyWaterAvoidance(bot, pfMovements) : null;
    this.motion = motion;
    if (typeof bot.on !== 'function') {
      if (restoreAvoid) restoreAvoid();
      if (this.motion === motion) this.motion = null;
      return Promise.reject(new Error('bot.on is required'));
    }

    const tuning = this.tuning;
    const trueDistance = () => {
      const p = bot.entity && bot.entity.position;
      if (!p) return null;
      const dx = p.x - x;
      const dy = p.y - y;
      const dz = p.z - z;
      return Math.sqrt(dx * dx + dy * dy + dz * dz);
    };

    // 到达判定：先按上游 GoalNear(range)，命中后再按“距请求坐标实际距离 ≤ range”核对；
    // 不满足时逐步收紧半径（最少 0.5 格），最多 maxRefinements 次。超时/叫停/断线/死亡显式收口。
    return await new Promise((resolve, reject) => {
      let timer = null;
      let stuckTimer = null;
      let settled = false;
      let radius = range;
      let refinements = 0;
      let replans = 0;
      let unstuckCount = 0;
      let pathTimeouts = 0;
      const stuck = { anchor: null, since: 0 };
      // 服务端拉回监测：记录最近一次采样位置与水平移动方向，统计窗口内的回退/跳变次数。
      const pullback = { lastPos: null, lastDir: null, times: [] };

      const clearTimers = () => {
        clearTimeout(timer);
        if (stuckTimer) clearInterval(stuckTimer);
        stuckTimer = null;
        if (typeof bot.removeListener === 'function') {
          bot.removeListener('goal_reached', onGoalReached);
          bot.removeListener('path_update', onPathUpdate);
          bot.removeListener('physicsTick', onPhysicsTick);
        }
      };
      const restoreSprint = () => {
        if (!sneak || !pfMovements) return;
        pfMovements.allowSprinting = true;
      };
      const releaseSneak = () => {
        if (sneak && typeof bot.setControlState === 'function') {
          try { bot.setControlState('sneak', false); } catch (err) { /* ignore */ }
          try { bot.setControlState('sprint', false); } catch (err) { /* ignore */ }
        }
        restoreSprint();
      };
      const finish = (result, extra = {}) => {
        if (settled) return;
        settled = true;
        clearTimers();
        releaseSneak();
        if (restoreAvoid) restoreAvoid();
        if (this.motion === motion) this.motion = null;
        if (process.env.MCAGENT_DEBUG) this.log(`DBG finish result=${result} pos=${JSON.stringify(bot.entity && bot.entity.position)}`);
        resolve({
          request_id: requestId,
          result,
          target: motion.target,
          elapsed_ms: Date.now() - motion.startedAt,
          ...(avoidWater ? { in_water: positionInWater(bot) } : {}),
          ...extra,
        });
      };
      const resetStuck = () => {
        const p = bot.entity && bot.entity.position;
        stuck.anchor = p ? { x: p.x, y: p.y, z: p.z } : null;
        stuck.since = Date.now();
        pullback.lastPos = p ? { x: p.x, y: p.y, z: p.z } : null;
        pullback.lastDir = null;
      };

      const onPhysicsTick = () => {
        if (settled) return;
        const p = bot.entity && bot.entity.position;
        if (!p) return;
        if (!pullback.lastPos) {
          pullback.lastPos = { x: p.x, y: p.y, z: p.z };
          return;
        }
        const dx = p.x - pullback.lastPos.x;
        const dy = p.y - pullback.lastPos.y;
        const dz = p.z - pullback.lastPos.z;
        pullback.lastPos = { x: p.x, y: p.y, z: p.z };
        const hd = Math.hypot(dx, dz);
        const dist = Math.hypot(dx, dy, dz);
        let pulled = false;
        // 相对上一拍前进方向明显回退（单帧横向位移 ≥ pullbackMinDistance）。
        if (hd >= tuning.pullbackMinDistance && pullback.lastDir) {
          const dot = dx * pullback.lastDir.x + dz * pullback.lastDir.z;
          if (dot <= -0.5 * hd) pulled = true;
        }
        // 单帧大跳变（传送/校正）；排除纯自由落体（横向很小且向下）。
        if (!pulled && dist >= tuning.pullbackJumpDistance
          && (hd >= tuning.pullbackMinDistance || dy > 0)) {
          pulled = true;
        }
        if (pulled) {
          const now = Date.now();
          pullback.times = pullback.times.filter((t) => now - t <= tuning.pullbackWindowMs);
          pullback.times.push(now);
          pullback.lastDir = null;
          if (pullback.times.length >= tuning.pullbackThreshold) {
            const distance = trueDistance();
            this.log(`move aborted: server pullback x${pullback.times.length} within ${tuning.pullbackWindowMs}ms`);
            finish('stuck', {
              distance: distance === null ? null : round(distance),
              replans,
              reason: 'server_pullback',
              pullbacks: pullback.times.length,
            });
            this.stop();
          }
          return;
        }
        if (hd > 0.05) pullback.lastDir = { x: dx / hd, z: dz / hd };
      };

      // pathfinder.setGoal 会 resetPath → clearControlStates，因此每次设目标后都要重设潜行。
      const applyGoal = (r) => {
        if (sneak && pfMovements) {
          // pathfinder 会在直线上强制 sprint，潜行时禁用冲刺（实测否则 sneak 与 sprint 同时为 true）。
          pfMovements.allowSprinting = false;
        }
        bot.pathfinder.setGoal(new goals.GoalNear(x, y, z, r));
        if (sneak && typeof bot.setControlState === 'function') {
          bot.setControlState('sprint', false);
          bot.setControlState('sneak', true);
        }
      };

      const onGoalReached = () => {
        const dist = trueDistance();
        if (process.env.MCAGENT_DEBUG) this.log(`DBG goal_reached dist=${dist} pos=${JSON.stringify(bot.entity && bot.entity.position)}`);
        if (dist !== null && dist <= range + 1e-6) {
          finish('arrived', { distance: round(dist) });
          return;
        }
        if (refinements < tuning.maxRefinements && radius > 0) {
          refinements += 1;
          radius = Math.max(0, radius - tuning.refineStep);
          resetStuck();
          // 不在 goal_reached 回调栈内直接改 pathfinder 状态，下一拍再重设更小半径目标
          setTimeout(() => {
            if (settled) return;
            try {
              applyGoal(radius);
            } catch (err) {
              finish('no_path', { distance: dist === null ? null : round(dist), reason: `refine_failed:${err.message}` });
            }
          }, 0);
          return;
        }
        finish('arrived', { distance: dist === null ? null : round(dist), within_range: false });
      };

      const onPathUpdate = (results) => {
        if (!results) return;
        if (process.env.MCAGENT_DEBUG) this.log(`DBG path_update status=${results.status} len=${Array.isArray(results.path) ? results.path.length : 'na'} pos=${JSON.stringify(bot.entity && bot.entity.position)}`);
        const emptyPath = !Array.isArray(results.path) || results.path.length === 0;
        if (results.status === 'noPath') {
          const dist = trueDistance();
          if (dist !== null && dist <= range + 1e-6) {
            finish('arrived', { distance: round(dist) });
            return;
          }
          finish('no_path', { distance: dist === null ? null : round(dist) });
            this.stop();
          return;
        }
        // 封闭空间里 A* 实测只发 status:"timeout" 且 path 为空（不发 noPath）；
        // 重试 1 次仍为空即判为不可达，避免白等超时。
        if (emptyPath && results.status !== 'success') {
          const dist = trueDistance();
          if (dist !== null && dist <= range + 1e-6) {
            finish('arrived', { distance: round(dist) });
            return;
          }
          if (pathTimeouts < 1) {
            pathTimeouts += 1;
            resetStuck();
            // 不在 path_update 回调栈内直接改 pathfinder 状态，下一拍再重设目标
            setTimeout(() => {
              if (settled) return;
              try {
                applyGoal(radius);
              } catch (err) {
                finish('no_path', { distance: dist === null ? null : round(dist), reason: `retry_failed:${err.message}` });
              }
            }, 0);
            return;
          }
          finish('no_path', { distance: dist === null ? null : round(dist), reason: 'path_timeout' });
          this.stop();
        }
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimers();
        releaseSneak();
        if (restoreAvoid) restoreAvoid();
        if (this.motion === motion) this.motion = null;
        reject(err);
      };

      motion.cancel = (reason) => finish(motionResult(reason));

      // 已在范围内直接算到达：角色站在耕地等非整格高方块上时脚底 floor(y) 会落在方块内部，
      // pathfinder 无法从该节点正常寻路，会一直卡到超时/stuck。
      const initialDistance = trueDistance();
      if (initialDistance !== null && initialDistance <= range + 1e-6) {
        finish('arrived', { distance: round(initialDistance) });
        return;
      }

      try {
        bot.on('goal_reached', onGoalReached);
        if (typeof bot.on === 'function') bot.on('path_update', onPathUpdate);
        if (typeof bot.on === 'function') bot.on('physicsTick', onPhysicsTick);
        timer = setTimeout(() => {
          const distance = trueDistance();
          finish('timeout', { distance: distance === null ? null : round(distance), replans });
          this.stop();
        }, timeoutMs);

        // G08：无位移卡住 → 每 5 秒窗口检查位移，不足阈值则重设同一目标（最多 maxReplans 次），
        // 仍不通则提前返回 stuck 并停止，由上层暂停并说明（≤30 秒）。
        resetStuck();
        stuckTimer = setInterval(() => {
          if (settled) return;
          const p = bot.entity && bot.entity.position;
          if (!p || !stuck.anchor) return;
          const elapsed = Date.now() - stuck.since;
          if (elapsed < tuning.stuckWindowMs) return;
          const moved = Math.sqrt(
            (p.x - stuck.anchor.x) ** 2 + (p.y - stuck.anchor.y) ** 2 + (p.z - stuck.anchor.z) ** 2
          );
          if (moved >= tuning.stuckMinProgress) {
            resetStuck();
            return;
          }
          if (replans < tuning.maxReplans) {
            replans += 1;
            unstuckCount += 1;
            resetStuck();
            try {
              applyGoal(radius);
            } catch (err) {
              finish('stuck', { distance: round(trueDistance() ?? 0), replans, reason: `replan_failed:${err.message}` });
            }
            return;
          }
          const dist = trueDistance();
          finish('stuck', {
            distance: dist === null ? null : round(dist),
            replans,
            replans_attempted: unstuckCount,
          });
          this.stop();
        }, tuning.stuckCheckMs);
        if (typeof stuckTimer.unref === 'function') stuckTimer.unref();

        try {
          applyGoal(range);
        } catch (err) {
          const e = new Error(`pathfinder_failed:${err.message}`);
          e.code = 'pathfinder_failed';
          fail(e);
        }
      } catch (err) {
        fail(err);
      }
    });
  }

  async swim(opts = {}) {
    // G06 游泳：上游 pathfinder 在 1 格深水面会走出水池乱跑（实测），改为确定性闭环脚本：
    // 朝目标水平方向按住 forward + (水中) jump，每 100ms 核对距离；不交给 LLM 微操。
    const bot = this._requireBot();
    if (this.dead) throw Object.assign(new Error('dead'), { code: 'dead' });
    if (!this._guardPosition(bot)) {
      throw Object.assign(new Error('invalid_position'), { code: 'invalid_position' });
    }
    const x = num(opts.x);
    const y = num(opts.y);
    const z = num(opts.z);
    if (x === null || y === null || z === null) {
      throw Object.assign(new Error('invalid_target'), { code: 'invalid_target' });
    }
    if (this.motion) throw Object.assign(new Error('busy'), { code: 'busy' });
    const range = num(opts.range) ?? 1;
    const timeoutMs = num(opts.timeout_ms) ?? 20000;
    const requestId = opts.request_id || null;
    this.lastRequestId = requestId;
    const motion = { type: 'swim', requestId, target: { x, y, z, range }, startedAt: Date.now() };
    this.motion = motion;
    const { Vec3 } = require('vec3');
    const control = (name, value) => {
      if (typeof bot.setControlState === 'function') {
        try { bot.setControlState(name, value); } catch (err) { /* ignore */ }
      }
    };
    const release = () => {
      control('forward', false);
      control('jump', false);
      control('sprint', false);
      control('sneak', false);
    };
    const distance = () => {
      const p = bot.entity && bot.entity.position;
      if (!p) return null;
      const dx = p.x - x;
      const dy = p.y - y;
      const dz = p.z - z;
      return Math.sqrt(dx * dx + dy * dy + dz * dz);
    };
    if (typeof bot.on !== 'function') return Promise.reject(new Error('bot.on is required'));
    return await new Promise((resolve) => {
      let settled = false;
      let tick = null;
      let timer = null;
      const finish = (result, extra = {}) => {
        if (settled) return;
        settled = true;
        clearInterval(tick);
        clearTimeout(timer);
        release();
        if (this.motion === motion) this.motion = null;
        if (process.env.MCAGENT_DEBUG) this.log(`DBG finish result=${result} pos=${JSON.stringify(bot.entity && bot.entity.position)}`);
        resolve({
          request_id: requestId,
          result,
          target: motion.target,
          elapsed_ms: Date.now() - motion.startedAt,
          ...extra,
        });
      };
      motion.cancel = (reason) => finish(motionResult(reason));
      timer = setTimeout(() => {
        const d = distance();
        finish('timeout', { distance: d === null ? null : round(d) });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      tick = setInterval(() => {
        if (settled) return;
        const p = bot.entity && bot.entity.position;
        if (!p) return;
        const d = distance();
        if (d !== null && d <= range + 1e-6) {
          finish('arrived', { distance: round(d) });
          return;
        }
        const dx = x - p.x;
        const dz = z - p.z;
        const dy = y - p.y;
        // 水平已对齐时：目标不在上方（或在范围内）才收口；溺水垂直上浮目标在上方，
        // 必须继续按住 jump 直到真正进入范围，否则原地立即 arrived 浮不上去。
        if (Math.hypot(dx, dz) < 0.05 && dy <= range + 1e-6) {
          finish('arrived', { distance: d === null ? null : round(d), within_range: false });
          return;
        }
        try {
          const eye = (bot.entity.height || 1.62);
          if (typeof bot.lookAt === 'function' && Vec3) bot.lookAt(new Vec3(x, p.y + eye, z), true);
        } catch (err) { /* ignore */ }
        const inWater = Boolean(bot.entity.isInWater);
        control('forward', true);
        control('jump', inWater || p.y < y + 0.5);
        control('sprint', false);
        control('sneak', false);
      }, 100);
    });
  }

  async walkThroughDoor(opts = {}) {
    // G12 过授权门：只操作白名单坐标的一扇门；门开确认后按住前进直线穿过门洞，
    // 全程确定性脚本（不交给 LLM 微操，也不依赖 pathfinder 的门支持）。
    const bot = this._requireBot();
    if (this.dead) throw Object.assign(new Error('dead'), { code: 'dead' });
    if (!this._guardPosition(bot)) {
      throw Object.assign(new Error('invalid_position'), { code: 'invalid_position' });
    }
    if (this.motion) throw Object.assign(new Error('busy'), { code: 'busy' });
    const nx = num(opts.x);
    const ny = num(opts.y);
    const nz = num(opts.z);
    const tx = num(opts.to_x);
    const ty = num(opts.to_y);
    const tz = num(opts.to_z);
    if (nx === null || ny === null || nz === null || tx === null || ty === null || tz === null) {
      throw Object.assign(new Error('invalid_target'), { code: 'invalid_target' });
    }
    const { Vec3 } = require('vec3');
    const pos = new Vec3(Math.floor(nx), Math.floor(ny), Math.floor(nz));
    const block = typeof bot.blockAt === 'function' ? bot.blockAt(pos) : null;
    if (!block) throw Object.assign(new Error('block_missing'), { code: 'block_missing' });
    const name = String(block.name || '');
    if (!/(?:door|trapdoor|fence_gate)$/.test(name)) {
      throw Object.assign(new Error('not_interactable'), { code: 'not_interactable' });
    }
    const p0 = bot.entity && bot.entity.position;
    if (!p0) throw Object.assign(new Error('not_connected'), { code: 'not_connected' });
    const startDist = Math.sqrt((p0.x - (nx + 0.5)) ** 2 + (p0.y - ny) ** 2 + (p0.z - (nz + 0.5)) ** 2);
    if (startDist > 4.5) {
      throw Object.assign(new Error('out_of_range'), { code: 'out_of_range' });
    }
    const timeoutMs = Math.min(15000, Math.max(500, num(opts.timeout_ms) ?? 4000));
    const requestId = opts.request_id || null;
    this.lastRequestId = requestId;
    const motion = { type: 'door', requestId, target: { x: Math.floor(nx), y: Math.floor(ny), z: Math.floor(nz) }, startedAt: Date.now() };
    this.motion = motion;
    const control = (k, v) => {
      if (typeof bot.setControlState === 'function') {
        try { bot.setControlState(k, v); } catch (err) { /* ignore */ }
      }
    };
    const release = () => {
      control('forward', false);
      control('sprint', false);
      control('jump', false);
    };
    const doorCenter = { x: nx + 0.5, y: ny, z: nz + 0.5 };
    const dir = { x: tx - doorCenter.x, z: tz - doorCenter.z };
    const dirLen = Math.hypot(dir.x, dir.z) || 1;
    dir.x /= dirLen;
    dir.z /= dirLen;
    const isOpen = () => {
      const b = typeof bot.blockAt === 'function' ? bot.blockAt(pos) : null;
      if (!b) return false;
      const props = typeof b.getProperties === 'function' ? b.getProperties() : {};
      return props.open === true || props.open === 'true';
    };
    return await new Promise((resolve) => {
      let settled = false;
      let tick = null;
      let timer = null;
      let lastUse = 0;
      let useTries = 0;
      const finish = (result, extra = {}) => {
        if (settled) return;
        settled = true;
        clearInterval(tick);
        clearTimeout(timer);
        release();
        if (this.motion === motion) this.motion = null;
        const p = bot.entity && bot.entity.position;
        resolve({
          request_id: requestId,
          result,
          passed: result === 'passed',
          door_open: isOpen(),
          position: p ? { x: round(p.x), y: round(p.y), z: round(p.z) } : null,
          elapsed_ms: Date.now() - motion.startedAt,
          ...extra,
        });
      };
      motion.cancel = (reason) => finish(motionResult(reason));
      timer = setTimeout(() => finish('timeout'), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      tick = setInterval(() => {
        if (settled) return;
        const p = bot.entity && bot.entity.position;
        if (!p) return;
        if (!isOpen()) {
          // 关着：每 600ms 尝试开一次（最多 3 次）
          if (useTries >= 3) {
            finish('door_not_open');
            return;
          }
          if (Date.now() - lastUse > 600) {
            lastUse = Date.now();
            useTries += 1;
            try {
              Promise.resolve(bot.activateBlock(block)).catch(() => {});
            } catch (err) { /* ignore */ }
          }
          return;
        }
        const rel = { x: p.x - doorCenter.x, z: p.z - doorCenter.z };
        const along = rel.x * dir.x + rel.z * dir.z;
        if (along >= 1.1) {
          finish('passed');
          return;
        }
        try {
          if (typeof bot.lookAt === 'function' && Vec3) {
            bot.lookAt(new Vec3(tx, p.y + (bot.entity.height || 1.62), tz), true);
          } else if (typeof bot.look === 'function') {
            bot.look(Math.atan2(-dir.x, -dir.z), 0, true);
          }
        } catch (err) { /* ignore */ }
        control('forward', true);
        control('sprint', false);
      }, 60);
    });
  }

  _clearFollowTimers() {
    const f = this._follow;
    if (!f) return;
    clearTimeout(f.timer);
    clearInterval(f.poll);
    this._follow = null;
  }

  follow(playerName, opts = {}) {
    const bot = this._requireBot();
    if (this.dead) throw Object.assign(new Error('dead'), { code: 'dead' });
    if (!this._guardPosition(bot)) {
      throw Object.assign(new Error('invalid_position'), { code: 'invalid_position' });
    }
    const name = String(playerName == null ? '' : playerName).trim();
    if (!name) throw Object.assign(new Error('invalid_player'), { code: 'invalid_player' });
    if (this.motion) throw Object.assign(new Error('busy'), { code: 'busy' });
    const target = bot.players && bot.players[name];
    const entity = target && target.entity;
    if (!entity) throw Object.assign(new Error('player_not_found'), { code: 'player_not_found' });
    const range = num(opts.range) ?? 2;
    const timeoutMs = num(opts.timeout_ms) ?? 60000;
    const requestId = opts.request_id || null;
    this.lastRequestId = requestId;
    const { goals } = require('mineflayer-pathfinder');
    const motion = { type: 'follow', requestId, player: name, range, startedAt: Date.now() };
    this.motion = motion;
    motion.cancel = (reason) => {
      if (this.motion === motion) this.motion = null;
      this._finishFollow(reason);
    };
    const finish = (reason) => {
      this._finishFollow(reason);
    };
    const timer = setTimeout(() => {
      if (this.motion === motion) {
        this._cancelMotion('timeout');
      }
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    const poll = setInterval(() => {
      if (this.motion !== motion) return;
      const now = bot.players && bot.players[name];
      if (!now || !now.entity) finish('player_left');
    }, 300);
    if (typeof poll.unref === 'function') poll.unref();
    this._follow = { timer, poll, player: name };
    try {
      bot.pathfinder.setGoal(new goals.GoalFollow(entity, range), true);
    } catch (err) {
      this._clearFollowTimers();
      this.motion = null;
      throw err;
    }
    return { following: true, player: name, range, request_id: requestId, timeout_ms: timeoutMs };
  }

  _finishFollow(reason) {
    const cur = this._follow;
    if (!cur) return;
    this._clearFollowTimers();
    const motion = this.motion;
    const player = cur.player || null;
    if (motion && motion.type === 'follow') this.motion = null;
    if (this.bot && this.bot.pathfinder) {
      try {
        this.bot.pathfinder.stop();
        this.bot.pathfinder.setGoal(null);
      } catch (err) {
        this.log(`follow stop failed: ${err.message}`);
      }
    }
    const normalized = reason === 'stop' ? 'stopped' : (reason || 'stopped');
    this.lastFollow = { ts: Date.now(), player, reason: normalized };
  }

  async flee(opts = {}) {
    const bot = this._requireBot();
    if (this.dead) throw Object.assign(new Error('dead'), { code: 'dead' });
    if (this.motion) throw Object.assign(new Error('busy'), { code: 'busy' });
    const p = bot.entity && bot.entity.position;
    if (!p) throw Object.assign(new Error('not_connected'), { code: 'not_connected' });
    const hazards = typeof bot.findBlocks === 'function'
      ? bot.findBlocks({ point: p, matching: (block) => HAZARD_BLOCKS.has(block.name), maxDistance: 6, count: 1 })
      : [];
    if (!hazards || hazards.length === 0) return { fled: false, reason: 'no_threat' };
    const h = hazards[0];
    let dx = p.x - h.x;
    let dz = p.z - h.z;
    const len = Math.sqrt(dx * dx + dz * dz);
    if (len < 0.01) {
      dx = 1;
      dz = 0;
    } else {
      dx /= len;
      dz /= len;
    }
    const target = { x: round(p.x + dx * 6), y: round(p.y), z: round(p.z + dz * 6) };
    const res = await this.move({
      x: target.x,
      y: target.y,
      z: target.z,
      range: 1,
      timeout_ms: num(opts.timeout_ms) ?? 5000,
      request_id: opts.request_id || 'flee',
    });
    return {
      fled: true,
      threat: { x: h.x, y: h.y, z: h.z },
      target,
      result: res.result,
      distance: res.distance ?? null,
      elapsed_ms: res.elapsed_ms,
    };
  }

  _cancelMotion(reason) {
    const motion = this.motion;
    if (!motion) return false;
    this.motion = null;
    if (typeof motion.cancel === 'function') motion.cancel(reason);
    return true;
  }

  stop() {
    const had = this._cancelMotion('stop');
    const shield = this._shield;
    if (shield) {
      this._shield = null;
      shield.release();
    }
    const bot = this.bot;
    if (bot && typeof bot.setControlState === 'function') {
      try { bot.setControlState('sneak', false); } catch (err) { /* ignore */ }
    }
    if (bot && bot.pathfinder) {
      try {
        // pathfinder.stop() 只置停止标记；随后的 setGoal(null) 走 resetPath →
        // stop() → fullStop()：清目标/路径、clearControlStates、归零水平速度并回中。
        // 只调 setGoal(null) 不会进 fullStop，实测叫停后残留 1 tick（约 0.33 格）惯性位移。
        bot.pathfinder.stop();
        bot.pathfinder.setGoal(null);
      } catch (err) {
        this.log(`pathfinder stop failed: ${err.message}`);
      }
    }
    return { stopped: true, had_motion: had, request_id: this.lastRequestId };
  }

  quit() {
    this.manualExit = true;
    clearTimeout(this.reconnectTimer);
    const bot = this.bot;
    this._stopWatchdog();
    this.watchdog.state = 'offline';
    this._stopBodyComponents(bot);
    this.recovery.releaseAll('quit');
    this._cancelMotion('quit');
    this._clearFollow();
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
    this.lastExitAt = Date.now();
    this.lastExitReason = 'manual_exit';
    return { quit: true, manual_exit: true };
  }

  login() {
    // 已在线/连接中：幂等返回，不新建第二个客户端
    if (this.state === 'connected' || this.state === 'connecting') {
      return { login: true, already_online: true, state: this.state };
    }
    // 只接管手动退出；意外断线仍由自动重连处理
    if (!this.manualExit) {
      const err = new Error('not_manual_exit');
      err.code = 'not_manual_exit';
      throw err;
    }
    this.manualExit = false;
    this.reconnectAttempt = 0;
    this.disconnectReason = null;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this._connect();
    return { login: true, already_online: false, state: this.state };
  }
}

function createSession(options) {
  return new Session(options);
}

module.exports = { Session, createSession };
