'use strict';
// 统一 runner：一个 sidecar 会话内顺序执行多个 HTTP 检查，输出 JSONL。
// 字段固定：route/case/round/input/http_status/response/state_before/state_after/duration_ms/result/notes。
const fs = require('node:fs');
const path = require('node:path');
const { log, sleep, status, side, request, consoleCmd, snapshot, appendJsonl, nowIso } = require('./lib');
const { cases } = require('./cases/l1');

function rowFor(spec, res, round, before, after, verdict) {
  return {
    route: spec.route,
    case: spec.case,
    round,
    input: spec.input,
    http_status: res.status,
    response: res.json,
    state_before: before,
    state_after: after,
    duration_ms: res.duration_ms,
    result: verdict.ok ? '通过' : '失败',
    notes: verdict.notes || '',
  };
}

async function runRound({ round, outFile, fullWait, followerOnline, sidecarHandle }) {
  const rows = [];
  const ctx = {
    request: (method, route, body, timeoutMs) => request(method, `http://127.0.0.1:8765${route}`, body, timeoutMs),
  };
  const specs = cases().filter((c) => fullWait || !c.fullWait);
  let crashed = false;
  for (const spec of specs) {
    const started = Date.now();
    let before = null;
    let res = null;
    let after = null;
    let verdict;
    if (crashed || (sidecarHandle && sidecarHandle.child.exitCode !== null)) {
      crashed = true;
      res = { status: 0, json: { error: 'sidecar_crashed' }, duration_ms: 0 };
      verdict = { ok: false, notes: `sidecar 已崩溃（exit_code=${sidecarHandle && sidecarHandle.child.exitCode}），本用例阻塞；见 E:/tmp/mcagent-testkit/sidecar.log` };
      const row = rowFor(spec, res, round, null, null, verdict);
      row.result = '阻塞';
      rows.push(row);
      appendJsonl(outFile, row);
      log(`[r${round}] ${row.route} / ${row.case} → 阻塞（sidecar 已崩溃）`);
      continue;
    }
    try {
      before = snapshot(await status());
      if (spec.needsFollower && !followerOnline) {
        res = { status: 0, json: { error: 'follower_unavailable' }, duration_ms: 0 };
        verdict = { ok: false, notes: '辅助角色 TestFollower 未在线：跳过成功路径（记未验证），错误码分支仍已覆盖' };
      } else {
        if (typeof spec.waitBefore === 'function') await spec.waitBefore(ctx);
        if (Array.isArray(spec.prepare)) {
          for (const line of spec.prepare) {
            await consoleCmd(line);
            await sleep(spec.prepareStepMs ?? 120);
          }
          await sleep(spec.prepareDelayMs ?? 600);
        }
        res = await ctx.request(spec.method, spec.path, spec.body, spec.timeoutMs ?? 15000);
        verdict = await spec.expect(res, ctx);
      }
      after = snapshot(await status());
    } catch (err) {
      res = res || { status: 0, json: { error: 'runner_error', detail: err.message }, duration_ms: Date.now() - started };
      verdict = { ok: false, notes: `runner 异常：${err.message}` };
    }
    if (sidecarHandle && sidecarHandle.child.exitCode !== null) {
      crashed = true;
      verdict.notes += `；本用例执行后 sidecar 崩溃（exit_code=${sidecarHandle.child.exitCode}），见 E:/tmp/mcagent-testkit/sidecar.log`;
    }
    const row = rowFor(spec, res, round, before, after, verdict);
    if (spec.needsFollower && !followerOnline) row.result = '未验证';
    rows.push(row);
    appendJsonl(outFile, row);
    log(`[r${round}] ${row.route} / ${row.case} → ${row.result}（${row.http_status}, ${row.duration_ms}ms）`);
  }
  return rows;
}

async function run({ outFile, rounds = 1, fullWait = false, followerOnline = false, sidecarHandle = null }) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, '');
  const all = [];
  const t0 = Date.now();
  for (let round = 1; round <= rounds; round += 1) {
    const rows = await runRound({ round, outFile, fullWait, followerOnline, sidecarHandle });
    all.push(...rows);
  }
  const summary = {
    started_at: new Date(t0).toISOString(),
    finished_at: nowIso(),
    total_duration_ms: Date.now() - t0,
    rounds,
    full_wait: fullWait,
    rows: all.length,
    passed: all.filter((r) => r.result === '通过').length,
    failed: all.filter((r) => r.result === '失败').length,
    blocked: all.filter((r) => r.result === '阻塞').length,
    unverified: all.filter((r) => r.result === '未验证').length,
    by_route: Object.fromEntries([...new Set(all.map((r) => r.route))].map((route) => {
      const rs = all.filter((r) => r.route === route);
      return [route, { passed: rs.filter((r) => r.result === '通过').length, total: rs.length }];
    })),
  };
  return { rows: all, summary };
}

module.exports = { run, rowFor };
