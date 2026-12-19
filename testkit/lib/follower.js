'use strict';
// 辅助角色 TestFollower（不是 mono，不发命令、不说话），只为 /follow 成功路径提供在线目标。
const { createRequire } = require('node:module');
const cfg = require('../config');
const { waitFor, consoleCmd, sleep } = require('../lib');

async function start() {
  const req = createRequire(`${cfg.BODY_DIR}/package.json`);
  const { createBot } = req('@wp2508/mineflayer');
  const bot = createBot({
    host: '127.0.0.1',
    port: cfg.MC_PORT,
    username: 'TestFollower',
    auth: 'offline',
    version: '26.3',
    hideErrors: true,
  });
  const ready = await waitFor(() => (bot.entity ? true : null), 20000, 'follower spawn', 100);
  if (!ready.ok) {
    try { bot.quit(); } catch { /* ignore */ }
    throw new Error('辅助角色 TestFollower 未能进入测试服');
  }
  await consoleCmd(`tp TestFollower ${cfg.HOME.x + 2} ${cfg.HOME.y} ${cfg.HOME.z}`);
  await sleep(300);
  return { bot };
}

async function stop(handle) {
  if (!handle || !handle.bot) return;
  try { handle.bot.quit(); } catch { /* ignore */ }
  await sleep(200);
}

module.exports = { start, stop };
