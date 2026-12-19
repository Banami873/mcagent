'use strict';
// 临时诊断（不入库）：探查 mineflayer-pathfinder 对封闭终点 / 空中目标实际发出的 path_update.status，
// 用于解释 closed/stuck 为何没走 session 的 noPath 分支。只看事件，不改业务代码。
const { createBot } = require('E:/mcagent/mcagent-body/node_modules/@wp2508/mineflayer');
const { pathfinder, Movements, goals } = require('E:/mcagent/mcagent-body/node_modules/mineflayer-pathfinder');
const L = require('./lib.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const bot = createBot({ host: '127.0.0.1', port: 25575, username: 'Mono_probe', auth: 'offline', version: '26.3', hideErrors: true });
  bot.loadPlugin(pathfinder);
  await new Promise((resolve, reject) => {
    bot.once('spawn', resolve);
    bot.once('error', reject);
    setTimeout(() => reject(new Error('spawn timeout')), 15000);
  });
  const mv = new Movements(bot);
  mv.canDig = false;
  mv.allow1by1towers = false;
  mv.scaffoldingBlocks = [];
  mv.allowFreeMotion = false;
  bot.pathfinder.setMovements(mv);

  const out = [];
  const t0Ref = { t: Date.now() };
  bot.on('path_update', (res) => {
    out.push({ t_ms: Date.now() - t0Ref.t, status: res.status, path_len: res.path ? res.path.length : null, time: Math.round((res.time || 0) * 10) / 10, visited: res.visitedNodes });
  });
  bot.on('goal_reached', () => out.push({ t_ms: Date.now() - t0Ref.t, event: 'goal_reached' }));

  const run = async (label, goal, ms) => {
    out.length = 0;
    out.push({ event: 'console_tp', label });
    await L.consoleCmd('tp Mono_probe -4.5 111 5.5');
    await sleep(1200);
    t0Ref.t = Date.now();
    bot.pathfinder.setGoal(goal);
    await sleep(ms);
    bot.pathfinder.stop();
    bot.pathfinder.setGoal(null);
    await sleep(300);
    const statuses = out.filter((x) => x.status).map((x) => x.status);
    const summary = { label, statuses: [...new Set(statuses)], counts: statuses.reduce((a, s) => { a[s] = (a[s] || 0) + 1; return a; }, {}), events: out.slice(0, 40) };
    console.log(JSON.stringify(summary));
    return summary;
  };

  // 1) 封闭终点
  await L.consoleCmd('fill 19 111 4 21 113 6 minecraft:stone');
  await L.consoleCmd('fill 20 111 5 20 112 5 minecraft:air');
  await sleep(300);
  const closed = await run('closed_target', new goals.GoalNear(20.5, 111, 5.5, 1), 12000);
  await L.consoleCmd('fill 19 111 4 21 113 6 minecraft:air');
  await sleep(300);
  // 2) 空中目标
  const air = await run('air_target', new goals.GoalNear(20.5, 125, 5.5, 1), 12000);

  const fs = require('node:fs');
  fs.writeFileSync('E:/tmp/hy4-stageD/probe-pathupdate.json', JSON.stringify({ closed, air }, null, 2));
  bot.quit();
  await sleep(800);
  process.exit(0);
})().catch((err) => { console.error('PROBE ERROR', err); process.exit(1); });
