'use strict';

// L1 look_at：复用 mineflayer 内置 bot.lookAt；只做参数与可用性包装。

const { TaskError } = require('../tasks/errors');

function vec() {
  const { Vec3 } = require('vec3');
  return Vec3;
}

function lookAt(bot, target, options = {}) {
  if (!bot || typeof bot.lookAt !== 'function') {
    throw new TaskError('capability_unavailable', '执行器不支持视角转向');
  }
  const Vec3 = vec();
  const p = new Vec3(target.x, target.y, target.z);
  return bot.lookAt(p, options.force === true);
}

module.exports = { lookAt };
