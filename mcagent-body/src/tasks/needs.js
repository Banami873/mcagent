'use strict';

// 缺料请求板：收集任务因缺料阻塞时发出的 material_request，供外部消费方取用：
// - 将来其他搜集物资的脚本：轮询 GET /tasks/needs，取 items 去备料，完成后 POST /tasks/needs/ack；
// - 聊天播报：读 summary / quote_text 发到游戏或群里让人备货。
// 只做内存队列，进程重启即清空；不主动外发网络请求。

const MAX_TEXT = 240;

function clip(value, max = MAX_TEXT) {
  const text = String(value === undefined || value === null ? '' : value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function createNeedBoard(options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 50;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const entries = [];
  let seq = 0;

  function add(request) {
    if (!request || typeof request !== 'object') return null;
    seq += 1;
    const entry = {
      id: `need-${seq}`,
      status: 'pending',
      created_at: now(),
      ...request,
      ...(request.summary ? { summary: clip(request.summary) } : {}),
      ...(request.detail ? { detail: clip(request.detail) } : {}),
    };
    entries.push(entry);
    while (entries.length > limit) entries.shift();
    return { ...entry };
  }

  function list(opts = {}) {
    const all = Boolean(opts && opts.all === true);
    return entries.filter((e) => all || e.status === 'pending').map((e) => ({ ...e }));
  }

  function ack(id, meta = {}) {
    const entry = entries.find((e) => e.id === id);
    if (!entry) return null;
    if (entry.status === 'pending') {
      entry.status = 'acked';
      entry.acked_at = now();
      if (meta.by) entry.acked_by = clip(meta.by, 64);
      if (meta.note) entry.acked_note = clip(meta.note, 200);
    }
    return { ...entry };
  }

  function clear() {
    const cleared = entries.filter((e) => e.status === 'pending').length;
    entries.length = 0;
    return { cleared };
  }

  return { add, list, ack, clear };
}

module.exports = { createNeedBoard };
