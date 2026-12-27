'use strict';

// 来源：Embark-Ai（https://github.com/Syrthax/Embark-Ai），提交 67734237187315b668204df94d98be9a1ff2f149
// Copyright (c) 2026 Sarthak G，MIT License（见仓库 LICENSE；上游 package.json 写 ISC，以 LICENSE 为准）
// 本项目改动：CommonJS 化与字符串日志；阈值、时钟与 hp 读取可注入以便测试；跳过非有限血量；
// 只检测并上报，不直接执行恢复。

const HP_DROP_THRESHOLD = 2;
const HP_WINDOW_MS = 2000;
const TRIGGER_COOLDOWN_MS = 8000;

function createHealthIntegrityWatchdog(bot, log, onSilentDamage, getLastReactionAt, options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const dropThreshold = Number.isFinite(options.dropThreshold) ? options.dropThreshold : HP_DROP_THRESHOLD;
  const windowMs = Number.isFinite(options.windowMs) ? options.windowMs : HP_WINDOW_MS;
  const triggerCooldownMs = Number.isFinite(options.triggerCooldownMs)
    ? options.triggerCooldownMs : TRIGGER_COOLDOWN_MS;
  const history = [];
  let lastTriggerAt = 0;

  function tick() {
    const hp = bot && bot.health;
    if (typeof hp !== 'number' || !Number.isFinite(hp)) return;
    const now = nowFn();

    history.push({ hp, at: now });
    while (history.length > 0 && (now - history[0].at) > windowMs) history.shift();
    if (history.length < 2) return;

    const oldest = history[0].hp;
    const current = history[history.length - 1].hp;
    const dropped = oldest - current;
    if (dropped <= dropThreshold) return;

    let lastReaction = 0;
    try {
      lastReaction = typeof getLastReactionAt === 'function' ? Number(getLastReactionAt()) || 0 : 0;
    } catch (_) {
      lastReaction = 0;
    }
    if ((now - lastReaction) < windowMs) return;
    if ((now - lastTriggerAt) < triggerCooldownMs) return;

    lastTriggerAt = now;
    if (typeof log === 'function') {
      log(`silent_damage_detected hpDropped=${Number(dropped.toFixed(1))} hpNow=${Number(current.toFixed(1))} windowMs=${windowMs} lastReactionMsAgo=${now - lastReaction}`);
    }
    try {
      onSilentDamage({ hpDropped: Number(dropped.toFixed(1)), hpNow: current, windowMs });
    } catch (err) {
      if (typeof log === 'function') {
        log(`silent_damage_handler_failed ${err && err.message ? err.message : String(err)}`);
      }
    }
  }

  return { tick };
}

module.exports = {
  createHealthIntegrityWatchdog,
  HP_DROP_THRESHOLD,
  HP_WINDOW_MS,
  TRIGGER_COOLDOWN_MS,
};
