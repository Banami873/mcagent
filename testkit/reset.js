'use strict';
// 快速重置：tp 回起点、clear 物品、kill 掉落物、还原 setblock/fill、forceload 清理。
// 只操作隔离测试服；所有命令经 25576 控制台回环发送，属于测试准备而非被测动作。
const cfg = require('./config');
const { consoleCmd, sleep, markLog, linesSince } = require('./lib');

function defaultCommands({ prepareLever = true, restoreBlocks = [] } = {}) {
  const cmds = [
    `tp ${cfg.PLAYER} ${cfg.HOME.x} ${cfg.HOME.y} ${cfg.HOME.z}`,
    `clear ${cfg.PLAYER}`,
    'kill @e[type=item]',
    'difficulty peaceful',
    'time set day',
    'weather clear',
    'forceload remove all',
    // 清掉上一轮 flee 用例放的岩浆，避免污染后续用例
    'setblock -1 111 5 air replace',
  ];
  for (const b of restoreBlocks) {
    cmds.push(`setblock ${b.x} ${b.y} ${b.z} ${b.state || 'stone'} replace`);
  }
  if (prepareLever) {
    cmds.push(`setblock ${cfg.LEVER.x} ${cfg.LEVER.y} ${cfg.LEVER.z} lever[facing=east,powered=false] replace`);
  }
  return cmds;
}

async function reset({ commands, prepareLever = true, restoreBlocks = [], settleMs = 700 } = {}) {
  const lines = commands || defaultCommands({ prepareLever, restoreBlocks });
  const mark = await markLog();
  const sent = [];
  for (const line of lines) {
    const r = await consoleCmd(line);
    sent.push({ line, ok: Boolean(r && r.ok) });
  }
  await sleep(settleMs);
  const out = (await linesSince(mark)).map((l) => l.replace(/^\[[^\]]+\]\s*\[[^\]]+\]:\s*/, ''));
  return { commands: sent, log_tail: out.slice(-12) };
}

module.exports = { reset, defaultCommands };
