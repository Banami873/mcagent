'use strict';

// 统一失败原因枚举（L1 原语与 L2 动作共用）；对外回执的 reason 只取这里的值，
// 供上层决定继续、求助或换计划，不把底层异常文本当控制流。

const REASONS = Object.freeze([
  'ok',
  'no_path',
  'no_tool',
  'missing_materials',
  'station_required',
  'station_not_found',
  'inventory_full',
  'out_of_scope',
  'protected_block',
  'block_not_allowed',
  'out_of_range',
  'target_not_found',
  'target_occupied',
  'wrong_item',
  'no_held_item',
  'invalid_support',
  'not_interactable',
  'no_open_window',
  'food_full',
  'not_food',
  'unsupported_target',
  'capability_unavailable',
  'interrupted',
  'timeout',
  'verification_failed',
  'player_not_found',
  'not_found',
  'invalid_params',
  'not_connected',
  'dead',
  'unknown_error',
]);

// TaskError.code 与上游插件常见错误名到统一 reason 的映射。
const CODE_MAP = Object.freeze({
  block_missing: 'target_not_found',
  entity_not_found: 'target_not_found',
  item_not_found: 'target_not_found',
  no_food: 'target_not_found',
  target_alive: 'timeout',
  cancelled: 'interrupted',
  preempted: 'interrupted',
  NoItem: 'no_tool',
  UnresolvedDependency: 'capability_unavailable',
  PathStopped: 'interrupted',
  PathNoPath: 'no_path',
  NoPath: 'no_path',
  Timeout: 'timeout',
  missing_capability: 'capability_unavailable',
});

const KNOWN = new Set(REASONS);

function reasonOf(err) {
  if (err === null || err === undefined) return 'unknown_error';
  if (typeof err === 'string') return KNOWN.has(err) ? err : 'unknown_error';
  const raw = err.code || err.name || '';
  if (typeof raw === 'string' && KNOWN.has(raw)) return raw;
  if (typeof raw === 'string' && CODE_MAP[raw]) return CODE_MAP[raw];
  const message = String(err.message || '');
  if (/NoItem/.test(message)) return 'no_tool';
  if (/no.?path|path.*not.*found/i.test(message)) return 'no_path';
  if (/timeout|timed out/i.test(message)) return 'timeout';
  if (/full/i.test(message)) return 'inventory_full';
  return 'unknown_error';
}

module.exports = { REASONS, reasonOf };
