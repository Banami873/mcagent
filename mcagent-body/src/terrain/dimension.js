'use strict';

// 自行编写的小工具，不复制上游源码。
// 行为对齐 Blockhead src/minecraft/protection.ts 的 normalizeDimension：去掉维度 id 的 minecraft: 前缀。

function normalizeDimension(dimension) {
  if (typeof dimension !== 'string') return 'overworld';
  return dimension.replace(/^minecraft:/, '');
}

module.exports = { normalizeDimension };
