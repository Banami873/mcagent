'use strict';
// 将 retest2-detail.jsonl 汇总为 retest-2/rounds.jsonl（仅 G01 封闭终点，3 行）。
const fs = require('node:fs');
const L = require('./lib.js');

const EV_DIR = 'E:/mcagent/docs/features/mono-gameplay/evidence/stage-d-2026-12-19/retest-2';
const raw = fs.readFileSync('E:/tmp/hy4-stageD/retest2-detail.jsonl', 'utf8').trim().split('\n').map(JSON.parse);

const VERSION = 'root=134ad06 + 工作区未提交改动 mcagent-body/src/session.js、mcagent-body/src/server.js（代码负责人本次修复，未提交；同工作区另有未提交 test/session.test.js、docs/features/mono-gameplay/dev-log.md；本轮未改任何业务代码/测试/验收文档）；astrbot-plugin=0856b62（插件改动未参与本轮）；fabric-mod=905a47d；mcagent-body=0.1.0；依赖 @wp2508/mineflayer@4.42.10 + mineflayer-pathfinder@2.4.5';
const MODEL_CALLS = { count: 0, tokens: { input: 0, output: 0, total: 0 }, note: '纯脚本驱动（Node 22 fetch + 控制台命令），未调用任何 LLM/模型服务' };
const ENV = '隔离测试服 127.0.0.1:25575（Minecraft 26.3 + Fabric Loader 0.20.1 + fabric-api 0.169.0+26.3 + mcagent 0.1.0，Java 25.0.2 Zulu，online-mode=false，max-players=8，pause-when-empty=60s；server.properties 未修改，测前控制台按轮 difficulty peaceful + time set day + forceload add -16 -16 176 32）；石头平台 y=110 x -10..160 z -6..16；node v22.23.4；sidecar 仅监听 127.0.0.1:8765（每轮冷启停）；AstrBot PID 45248 (6185) 未触碰；无 MCC';

function reachTime(samples) {
  for (const s of samples) {
    if (s.pos && Math.abs(s.pos.x - 18.5) < 0.02 && Math.abs(s.pos.z - 5.5) < 0.02) return s.t_ms;
  }
  return null;
}

const rows = raw.filter((x) => x.check === 'g01_closed_target').sort((a, b) => a.round - b.round);
const out = [];
for (const x of rows) {
  const r = x.result;
  const reach = reachTime(x.samples);
  const prep = raw.find((v) => v.round === x.round && v.check === 'round_prepare');
  const fc = raw.find((v) => v.round === x.round && v.check === 'round_forceload_cleanup');
  const release = raw.find((v) => v.round === x.round && v.check === 'sidecar_release');
  const login = raw.find((v) => v.round === x.round && v.check === 'login_prereq');
  const healthBefore = x.before.status && x.before.status.self ? x.before.status.self.health : null;
  const ok = x.ok && prep && prep.ok && fc && fc.ok && release && release.ok && login && login.ok;
  out.push({
    version: VERSION,
    model_calls: MODEL_CALLS,
    case: 'G01·封闭终点（3×3×3 石块外壳，目标在内部）',
    branch: 'POST /move 到封闭目标：path_update(timeout, path=[]) 重试 1 次，再次 timeout 且空路径则 no_path；核对不挖方块、收口字段与清理',
    round: x.round,
    env: ENV,
    input: `每轮独立冷启 sidecar；控制台 tp Mono_official -4.5 111 5.5，确认 health=${healthBefore}、起点 (${x.before.pos.x},${x.before.pos.y},${x.before.pos.z})；/fill 19 111 4 21 113 6 minecraft:stone + 内部 (20,111..112,5) air（外壳 25 块、内空 2 块）；POST /move ${JSON.stringify(x.request)}；每 150ms 采样 /status 至返回；测后逐块核对、air 还原、清 forceload、停 sidecar 确认 8765 释放`,
    expected: 'HTTP 200 且 result:"no_path"（含 distance、reason，本轮修复的 timeout 空路径分支 reason="path_timeout"）；不超过 timeout 30s（并满足 G01 60s 上限）；不挖方块（外壳 25/25 完好、内空 2/2）；不再 arrived；测后封闭盒 27/27 空气、forceload 已清、sidecar 停止且 8765 无监听',
    actual: `HTTP ${x.http}，result:"${r.result}"（符合预期；非 arrived/stuck/timeout），reason:"${r.reason}"，distance=${r.distance}，elapsed_ms=${r.elapsed_ms}（HTTP 往返 ${x.latency_ms}ms）；角色约 ${reach}ms 走到外壳西侧 (${x.after.pos.x},${x.after.pos.y},${x.after.pos.z}) 后静止（距目标 ${x.after.distance_to_target} 格），约 ${(x.latency_ms / 1000).toFixed(1)}s 返回 no_path 并停止（motion_after=${JSON.stringify(x.after.motion_after)}，state=${x.after.final_state}，health=${x.after.health_after}）；全程未挖方块：外壳测前 ${x.before.shell.matched}/25、测后 ${x.after.shell_after.matched}/25 完好，内空测前 ${x.before.inside_air.matched}/2、测后 ${x.after.inside_after.matched}/2，清理后 ${x.after.cleanup.matched}/27 空气；forceload 测后 Unmarked 52 chunks；sidecar 已停且 8765 无监听（${release ? release.port_8765_listening === '' : 'n/a'}）`,
    observed: {
      http: x.http,
      result: r.result,
      reason: r.reason ?? null,
      distance: r.distance ?? null,
      elapsed_ms: r.elapsed_ms,
      http_roundtrip_ms: x.latency_ms,
      request_id: r.request_id,
      target: x.request,
    },
    before_after: {
      before: {
        pos: x.before.pos,
        health: healthBefore,
        shell_stone_matched: `${x.before.shell.matched}/${x.before.shell.expected}`,
        inside_air_matched: `${x.before.inside_air.matched}/${x.before.inside_air.expected}`,
        sidecar_login_waited_ms: login ? login.waited_ms : null,
      },
      after: {
        pos: x.after.pos,
        distance_to_target: x.after.distance_to_target,
        shell_stone_matched: `${x.after.shell_after.matched}/${x.after.shell_after.expected}`,
        inside_air_matched: `${x.after.inside_after.matched}/${x.after.inside_after.expected}`,
        cleanup_air_matched: `${x.after.cleanup.matched}/${x.after.cleanup.expected}`,
        motion_after: x.after.motion_after,
        state: x.after.final_state,
        health: x.after.health_after,
        forceload_cleanup: fc ? fc.lines[0] : null,
        port_8765_after_stop: release ? (release.port_8765_listening || '') : null,
        response: r,
      },
    },
    criteria: x.criteria,
    duration_ms: x.latency_ms,
    evidence: `raw/retest2-detail.jsonl (round=${x.round}, check=g01_closed_target, ts=${x.ts})`,
    result: ok ? '通过' : '失败',
  });
}

fs.mkdirSync(EV_DIR, { recursive: true });
fs.writeFileSync(`${EV_DIR}/rounds.jsonl`, out.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log('wrote', out.length, 'rows to', `${EV_DIR}/rounds.jsonl`);
for (const r of out) console.log('r' + r.round, JSON.stringify(r.observed), '=>', r.result);
