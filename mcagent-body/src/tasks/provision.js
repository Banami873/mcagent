'use strict';

// 共享备货报价层（与具体任务无关）：任务只负责“勘察 + 给出备选方案及每个方案的物料需求”，
// 这里把方案需求与当前背包比对，算出每个方案的缺口，供 LLM 决定方案、通知人补料，
// 或调用共享的采集 / 合成 / 烧炼能力把缺口补齐。任务本身不实现采集与制作。

function bareName(name) {
  return String(name || '').replace(/^minecraft:/, '');
}

function inventoryMap(inventory) {
  const map = new Map();
  const items = inventory && Array.isArray(inventory.items) ? inventory.items : [];
  for (const it of items) {
    if (!it) continue;
    const count = Number(it.count) || 0;
    if (count <= 0) continue;
    const key = bareName(it.name);
    map.set(key, (map.get(key) || 0) + count);
  }
  return map;
}

function normalizeNeeds(needs) {
  const list = Array.isArray(needs) ? needs : [];
  const merged = new Map();
  for (const need of list) {
    if (!need) continue;
    const accepts = Array.isArray(need.accepts) && need.accepts.length > 0
      ? [...new Set(need.accepts.map((n) => bareName(n)).filter(Boolean))]
      : null;
    const item = bareName(need.item) || (accepts ? accepts[0] : '');
    if (!item) continue;
    const count = Math.max(0, Math.ceil(Number(need.count) || 0));
    if (count <= 0) continue;
    const key = accepts ? `any:${accepts.slice().sort().join('|')}` : `item:${item}`;
    const prev = merged.get(key);
    if (prev) {
      prev.count += count;
    } else {
      merged.set(key, {
        item,
        ...(accepts ? { accepts } : {}),
        count,
      });
    }
  }
  return [...merged.values()];
}

// options: [{ id, label, needs:[{item, count, accepts?}], applicable?:bool, note? }]
// 返回每个方案的 need/have/shortfall、推荐方案（第一个已满足的）与最接近满足的方案。
// accepts 表示“任意一种都算”：have 取这些物品的总数。
function quoteOptions(options, inventory) {
  const have = inventoryMap(inventory);
  const quoted = (Array.isArray(options) ? options : []).map((opt) => {
    const needs = normalizeNeeds(opt.needs).map(({ item, accepts, count }) => {
      const owned = accepts
        ? accepts.reduce((sum, name) => sum + (have.get(name) || 0), 0)
        : (have.get(item) || 0);
      return {
        item,
        ...(accepts ? { accepts } : {}),
        need: count,
        have: owned,
        shortfall: Math.max(0, count - owned),
      };
    });
    const shortfallTotal = needs.reduce((sum, n) => sum + n.shortfall, 0);
    const applicable = opt.applicable !== false;
    return {
      id: opt.id,
      label: opt.label || opt.id,
      ...(opt.note ? { note: opt.note } : {}),
      applicable,
      needs,
      shortfall_total: shortfallTotal,
      satisfied: applicable && shortfallTotal === 0,
    };
  });
  const satisfied = quoted.filter((q) => q.satisfied).map((q) => q.id);
  const usable = quoted.filter((q) => q.applicable);
  const closest = usable.slice().sort((a, b) => a.shortfall_total - b.shortfall_total)[0] || null;
  return {
    options: quoted,
    recommended: satisfied.length > 0 ? satisfied[0] : null,
    satisfied,
    closest: closest ? closest.id : null,
  };
}

function missingOf(quotedOption) {
  if (!quotedOption || !Array.isArray(quotedOption.needs)) return [];
  return quotedOption.needs
    .filter((n) => n.shortfall > 0)
    .map(({ item, need, have, shortfall }) => ({ item, need, have, shortfall }));
}

// 给 LLM / 人看的一行摘要：每个方案列出物料与缺口。
function formatQuote(quoted) {
  const lines = [];
  for (const opt of quoted && Array.isArray(quoted.options) ? quoted.options : []) {
    if (opt.applicable === false) {
      lines.push(`${opt.id}(${opt.label}): 不适用${opt.note ? `（${opt.note}）` : ''}`);
      continue;
    }
    const parts = opt.needs.map((n) => `${n.item} ${n.have}/${n.need}${n.shortfall > 0 ? `(缺 ${n.shortfall})` : ''}`);
    lines.push(`${opt.id}(${opt.label}): ${parts.length ? parts.join('，') : '无需物料'}${opt.satisfied ? ' [可开工]' : ''}`);
  }
  return lines.join('\n');
}

module.exports = { bareName, inventoryMap, normalizeNeeds, quoteOptions, missingOf, formatQuote };
