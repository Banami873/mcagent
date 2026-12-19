'use strict';
// retest-2 收尾（临时）：逐块核对封闭盒已还原为空气、清 forceload、记录 list、stop 测试服。
const fs = require('node:fs');
const L = require('./lib.js');

const box = [];
for (let x = 19; x <= 21; x++) for (let y = 111; y <= 113; y++) for (let z = 4; z <= 6; z++) box.push([x, y, z]);

async function verifyBlocks(positions, blockId, tagPrefix) {
  const mark = await L.markLog();
  for (const [x, y, z] of positions) {
    await L.consoleCmd(`execute if block ${x} ${y} ${z} minecraft:${blockId} run say ${tagPrefix}_${x}_${y}_${z}`);
  }
  await L.waitForCount(mark, tagPrefix + '_', positions.length, 15000);
  const lines = await L.linesSince(mark);
  const re = new RegExp(tagPrefix + '_(-?\\d+_-?\\d+_-?\\d+)');
  const found = new Set();
  for (const l of lines) {
    const m = l.match(re);
    if (m) found.add(m[1]);
  }
  const missing = positions.map(([x, y, z]) => `${x}_${y}_${z}`).filter((k) => !found.has(k));
  return { block: blockId, expected: positions.length, matched: found.size, ok: found.size === positions.length, missing };
}

(async () => {
  const finalBoxAir = await verifyBlocks(box, 'air', 'RT2_FINAL_BOX');
  const mark = await L.markLog();
  await L.consoleCmd('forceload remove -16 -16 176 32');
  await L.consoleCmd('list');
  await L.sleep(700);
  const lines = await L.linesSince(mark);
  const out = {
    ts: L.nowIso(),
    final_box_air: finalBoxAir,
    cleanup_lines: lines.filter((l) => /Unmarked|players online|No force|force loaded/i.test(l)),
  };
  L.log('CLEANUP', JSON.stringify(out));
  fs.writeFileSync('E:/tmp/hy4-stageD/retest2-cleanup.json', JSON.stringify(out, null, 2));
  const r = await L.consoleCmd('stop');
  L.log('STOP_CMD', JSON.stringify(r));
})();
