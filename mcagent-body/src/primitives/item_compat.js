'use strict';

// 26.3（1.21.9+）兼容：fork 的 Item.fromNotch 误把 sentByServer 传成 stackId，导致服务端下发的
// 带耐久物品同时带 legacy nbt{Damage:0}；而新协议的窗口点击（hashed slot）只认 components，
// 点到这类物品就抛 "Cannot hash legacy item NBT as a modern component patch"。
// 组件物品的语义以 components 为准，点击前把误挂的 nbt 清掉即可（不改变物品实际数据）。

function sanitizeItem(item) {
  if (item && item.nbt && Array.isArray(item.components)) item.nbt = null;
  return item;
}

function sanitizeContainer(container) {
  if (!container) return container;
  const slots = Array.isArray(container.slots) ? container.slots : null;
  if (slots) {
    for (const it of slots) sanitizeItem(it);
  }
  if (container.selectedItem) sanitizeItem(container.selectedItem);
  return container;
}

module.exports = { sanitizeItem, sanitizeContainer };
