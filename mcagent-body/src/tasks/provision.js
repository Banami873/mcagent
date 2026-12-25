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

// 缺料请求：把任何“缺料阻塞”统一成可对接的结构（采集脚本 / 备货通知 / 聊天播报都读这一份）。
// 字段：items[{item, accepts?, need, have, shortfall}]、可选 options/recommended/closest/quote_text、summary（可直接发聊天）。
function normalizeMissing(missing) {
  const list = Array.isArray(missing) ? missing : [];
  const out = [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const accepts = Array.isArray(m.accepts) && m.accepts.length > 0
      ? [...new Set(m.accepts.map((n) => bareName(n)).filter(Boolean))]
      : null;
    const item = bareName(m.item) || (accepts ? accepts[0] : '');
    if (!item) continue;
    const need = Math.max(0, Math.ceil(Number(m.need) || 0));
    const have = Math.max(0, Math.floor(Number(m.have) || 0));
    const shortfall = m.shortfall !== undefined
      ? Math.max(0, Math.ceil(Number(m.shortfall) || 0))
      : Math.max(0, need - have);
    if (shortfall <= 0) continue;
    out.push({ item, ...(accepts ? { accepts } : {}), need: need || shortfall + have, have, shortfall });
  }
  return out;
}

function formatNeedSummary(input = {}) {
  const task = input.task || '任务';
  const option = input.option !== undefined && input.option !== null ? `，方案 ${input.option}` : '';
  const items = Array.isArray(input.items) ? input.items : [];
  const parts = items.map((n) => `${n.item} 需 ${n.need} 有 ${n.have} 缺 ${n.shortfall}`);
  const head = `缺料（${task}${option}）：${parts.length > 0 ? parts.join('；') : '物料不足'}`;
  const options = Array.isArray(input.options) ? input.options : [];
  const usable = options.filter((o) => o && o.applicable !== false);
  if (usable.length > 1) {
    const better = usable
      .filter((o) => o.id !== input.option)
      .sort((a, b) => (a.shortfall_total || 0) - (b.shortfall_total || 0))[0];
    if (better) {
      const shortText = better.shortfall_total > 0 ? `缺口 ${better.shortfall_total}` : '已满足';
      return `${head}；可换方案 ${better.id}（${shortText}）或备货后重试`;
    }
  }
  return head;
}

// input: { task, region?, option?, missing, options?, recommended?, closest?, quote_text?, detail?, at? }
function createMaterialRequest(input = {}) {
  const items = normalizeMissing(input.missing);
  const options = Array.isArray(input.options) ? input.options : null;
  const request = {
    kind: 'material_request',
    task: input.task || null,
    ...(input.region ? { region: input.region } : {}),
    reason: 'missing_materials',
    ...(input.option !== undefined && input.option !== null ? { option: input.option } : {}),
    items,
    ...(options
      ? {
          options,
          recommended: input.recommended !== undefined ? input.recommended : null,
          closest: input.closest !== undefined ? input.closest : null,
        }
      : {}),
    ...(input.quote_text ? { quote_text: input.quote_text } : {}),
    ...(input.detail ? { detail: input.detail } : {}),
    summary: formatNeedSummary({ task: input.task, option: input.option, items, options }),
    ...(input.at ? { at: input.at } : {}),
  };
  return request;
}

module.exports = {
  bareName,
  inventoryMap,
  normalizeNeeds,
  quoteOptions,
  missingOf,
  formatQuote,
  normalizeMissing,
  formatNeedSummary,
  createMaterialRequest,
};
