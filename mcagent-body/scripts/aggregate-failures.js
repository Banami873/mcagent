'use strict';

// 离线失败聚合：从插件审计 JSONL 和 sidecar 日志里按任务、按失败原因统计次数，
// 供人工复盘后把高频原因转成谓词、守卫或回归测试。不参与运行时，不新增依赖。

const fs = require('node:fs');
const path = require('node:path');

const FAILURE_STATUSES = new Set(['failed', 'blocked', 'cancelled', 'error']);
const FAILURE_KINDS = /(failed|blocked|cancelled|error|stalled)/;
const LOG_TASK_RE = /task=(\S+).*?status=(failed|blocked|cancelled|error)\b.*?reason=(\S+)/;

function walk(target, out = []) {
  let stat;
  try {
    stat = fs.statSync(target);
  } catch (_) {
    return out;
  }
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) walk(path.join(target, name), out);
  } else if (/\.(jsonl|log)$/i.test(target)) {
    out.push(target);
  }
  return out;
}

function collectFromJsonl(text, add) {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch (_) {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    const reason = typeof obj.reason === 'string' ? obj.reason.trim() : '';
    if (!reason || reason === 'ok') continue;
    const kind = typeof obj.kind === 'string' ? obj.kind : '';
    const status = typeof obj.status === 'string' ? obj.status : '';
    const failedKind = kind ? FAILURE_KINDS.test(kind) : true;
    const failedStatus = status ? FAILURE_STATUSES.has(status) : true;
    if (!failedKind && !failedStatus) continue;
    const task = typeof obj.task === 'string' && obj.task ? obj.task : '(未知任务)';
    add(task, reason);
  }
}

function collectFromLog(text, add) {
  for (const line of text.split(/\r?\n/)) {
    const m = LOG_TASK_RE.exec(line);
    if (m) add(m[1], m[3]);
  }
}

function aggregate(paths) {
  const counts = new Map();
  const add = (task, reason) => {
    const key = `${task}\u0000${reason}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  };
  for (const target of paths) {
    for (const file of walk(target)) {
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (_) {
        continue;
      }
      if (file.toLowerCase().endsWith('.jsonl')) collectFromJsonl(text, add);
      else collectFromLog(text, add);
    }
  }
  const rows = [...counts.entries()].map(([key, count]) => {
    const [task, reason] = key.split('\u0000');
    return { task, reason, count };
  });
  rows.sort((a, b) => b.count - a.count || a.task.localeCompare(b.task) || a.reason.localeCompare(b.reason));
  return rows;
}

function main(argv) {
  const args = argv.slice(2);
  const asJson = args.includes('--json');
  const paths = args.filter((a) => !a.startsWith('--'));
  if (paths.length === 0) {
    console.error('用法: node scripts/aggregate-failures.js <日志或目录> [...] [--json]');
    process.exit(2);
  }
  const rows = aggregate(paths);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return;
  }
  if (rows.length === 0) {
    console.log('没有找到带失败原因的记录。');
    return;
  }
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  console.log('任务\t原因\t次数\t占比');
  for (const row of rows) {
    const share = `${((row.count / total) * 100).toFixed(1)}%`;
    console.log(`${row.task}\t${row.reason}\t${row.count}\t${share}`);
  }
  console.log(`合计 ${total} 条失败记录`);
}

if (require.main === module) main(process.argv);

module.exports = { aggregate, walk };
