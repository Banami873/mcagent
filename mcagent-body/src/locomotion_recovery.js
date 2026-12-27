'use strict';

// 来源：Embark-Ai（https://github.com/Syrthax/Embark-Ai），提交 67734237187315b668204df94d98be9a1ff2f149
// Copyright (c) 2026 Sarthak G，MIT License（见仓库 LICENSE；上游 package.json 写 ISC，以 LICENSE 为准）
// 本项目改动：CommonJS 化与字符串日志；时长可注入以便测试；不依赖任务系统，只操作原始控制状态；
// 环境扫描可传入（兼容我方 environment_perception 的 valid/escapeVector 结构）。

const DEFAULT_BURST_MS = 500;

function createLocomotionRecovery(bot, log, options = {}) {
  const burstMsDefault = Number.isFinite(options.burstMs) && options.burstMs >= 0
    ? options.burstMs : DEFAULT_BURST_MS;
  const stepDelayMs = Number.isFinite(options.stepDelayMs) && options.stepDelayMs >= 0
    ? options.stepDelayMs : 150;
  const delay = typeof options.delay === 'function'
    ? options.delay
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function logLine(msg) {
    if (typeof log === 'function') log(msg);
  }

  async function burst(controls, ms = burstMsDefault) {
    for (const [k, v] of Object.entries(controls)) {
      try { bot.setControlState(k, v); } catch (_) { /* ignore */ }
    }
    await delay(ms);
    try {
      if (typeof bot.clearControlStates === 'function') bot.clearControlStates();
      else {
        for (const k of Object.keys(controls)) {
          try { bot.setControlState(k, false); } catch (_) { /* ignore */ }
        }
      }
    } catch (_) { /* ignore */ }
  }

  function orient(yaw) {
    try { if (bot.entity) bot.entity.yaw = yaw; } catch (_) { /* ignore */ }
  }

  async function tryJumpEscape(label = 'unstuck') {
    logLine(`escape_attempt method=jump label=${label}`);
    await burst({ jump: true, forward: true, sprint: true }, Math.min(burstMsDefault, 450));
    logLine(`locomotion_escape method=jump label=${label}`);
  }

  async function tryStrafeEscape(direction = 'left', label = 'unstuck') {
    logLine(`escape_attempt method=strafe_${direction} label=${label}`);
    const ctrl = direction === 'left' ? { left: true } : { right: true };
    await burst({ ...ctrl, jump: true }, burstMsDefault);
    logLine(`locomotion_escape method=strafe_${direction} label=${label}`);
  }

  async function tryReverseEscape(label = 'unstuck') {
    logLine(`escape_attempt method=reverse label=${label}`);
    await burst({ back: true, jump: true }, burstMsDefault);
    logLine(`locomotion_escape method=reverse label=${label}`);
  }

  async function tryPerturbEscape(label = 'unstuck') {
    logLine(`escape_attempt method=perturb label=${label}`);
    orient(Math.random() * Math.PI * 2);
    await burst({ forward: true, sprint: true, jump: true }, burstMsDefault);
    logLine(`locomotion_escape method=perturb label=${label}`);
  }

  async function tryClimbEscape(label = 'unstuck') {
    logLine(`escape_attempt method=climb label=${label}`);
    for (let i = 0; i < 4; i += 1) {
      await burst({ forward: true, jump: true, sprint: true }, Math.min(burstMsDefault, 320));
      if (stepDelayMs > 0) await delay(Math.min(stepDelayMs, 80));
    }
    logLine(`locomotion_escape method=climb label=${label}`);
  }

  async function tryDirectedEscape(awayFromX, awayFromZ, label = 'directed') {
    const pos = bot && bot.entity && bot.entity.position;
    if (!pos) return tryPerturbEscape(label);
    const dx = pos.x - awayFromX;
    const dz = pos.z - awayFromZ;
    const len = Math.sqrt(dx * dx + dz * dz);
    if (len < 0.01) return tryPerturbEscape(label);
    const yaw = Math.atan2(-(dx / len), -(dz / len));
    logLine(`escape_attempt method=directed label=${label}`);
    orient(yaw);
    await burst({ forward: true, sprint: true, jump: true }, burstMsDefault);
    logLine(`locomotion_escape method=directed label=${label}`);
  }

  async function runEscapeSequence(label = 'sequence', perception = null) {
    logLine(`escape_attempt method=sequence_start label=${label}`);
    const safePerception = perception && perception.valid !== false ? perception : null;
    if (safePerception && safePerception.escapeVector) {
      const ev = safePerception.escapeVector;
      if (ev.dx !== 0 || ev.dz !== 0) {
        orient(Math.atan2(-ev.dx, -ev.dz));
        logLine(`escape_oriented direction=${ev.direction} label=${ev.label} score=${ev.score}`);
      }
    }
    await tryJumpEscape(label);
    if (stepDelayMs > 0) await delay(stepDelayMs);
    await tryStrafeEscape('left', label);
    if (stepDelayMs > 0) await delay(stepDelayMs);
    await tryStrafeEscape('right', label);
    if (stepDelayMs > 0) await delay(stepDelayMs);
    await tryReverseEscape(label);
    if (stepDelayMs > 0) await delay(stepDelayMs);
    await tryPerturbEscape(label);
    logLine(`escape_success method=sequence_complete label=${label}`);
  }

  async function runHazardEscape(stuckClass, perception = null, label = 'hazard_escape') {
    logLine(`escape_attempt method=hazard_specific stuckClass=${stuckClass} label=${label}`);
    const safePerception = perception && perception.valid !== false ? perception : null;
    switch (stuckClass) {
      case 'lava_immobilization':
      case 'lava_proximity': {
        const ev = safePerception && safePerception.escapeVector;
        if (ev) {
          const pos = bot && bot.entity && bot.entity.position;
          const px = pos && Number.isFinite(pos.x) ? pos.x : 0;
          const pz = pos && Number.isFinite(pos.z) ? pos.z : 0;
          await tryDirectedEscape(px - ev.dx * 5, pz - ev.dz * 5, label);
        } else {
          await tryPerturbEscape(label);
        }
        await tryClimbEscape(label);
        break;
      }
      case 'collision_deadlock':
        await runEscapeSequence(label, safePerception);
        break;
      case 'terrain_deadlock':
        await tryJumpEscape(label);
        if (stepDelayMs > 0) await delay(Math.min(stepDelayMs, 200));
        await tryPerturbEscape(label);
        break;
      case 'liquid_drag':
        await tryClimbEscape(label);
        break;
      case 'suffocation_hazard':
        await tryReverseEscape(label);
        if (stepDelayMs > 0) await delay(Math.min(stepDelayMs, 200));
        await tryJumpEscape(label);
        break;
      default:
        await runEscapeSequence(label, safePerception);
    }
    logLine(`escape_success method=hazard_escape_done stuckClass=${stuckClass} label=${label}`);
  }

  return {
    tryJumpEscape,
    tryStrafeEscape,
    tryReverseEscape,
    tryPerturbEscape,
    tryClimbEscape,
    tryDirectedEscape,
    runEscapeSequence,
    runHazardEscape,
  };
}

module.exports = { createLocomotionRecovery, DEFAULT_BURST_MS };
