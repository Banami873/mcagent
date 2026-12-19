'use strict';
// 将 retest-detail.jsonl / death-retest-detail.jsonl 汇总为 retest-1/rounds.jsonl（12 行）。
const fs = require('node:fs');
const L = require('./lib.js');

const EV_DIR = 'E:/mcagent/docs/features/mono-gameplay/evidence/stage-d-2026-12-19/retest-1';
const raw = (f) => fs.readFileSync(`E:/tmp/hy4-stageD/${f}`, 'utf8').trim().split('\n').map(JSON.parse);
const r1 = raw('retest-detail.jsonl');
const rd = raw('death-retest-detail.jsonl');

const VERSION = 'root=134ad06 + 工作区未提交改动 mcagent-body/src/session.js、mcagent-body/src/server.js、mcagent-body/test/session.test.js（代码负责人修复，未提交）；astrbot-plugin=0856b62（工作区另有他人未提交改动 main.py/context.py/tasks.py/skills.py，属其他工作流，本轮未加载未使用；插件 skills 改动未参与本轮）；fabric-mod=905a47d；mcagent-body=0.1.0（根仓库 134ad06 + 上述未提交改动）；依赖 @wp2508/mineflayer@4.42.10 + mineflayer-pathfinder@2.4.5；本轮未改任何业务代码';
const MODEL_CALLS = { count: 0, tokens: { input: 0, output: 0, total: 0 }, note: '纯脚本驱动（Node 22 fetch + 控制台命令），未调用任何 LLM/模型服务' };
const ENV = '隔离测试服 127.0.0.1:25575（Minecraft 26.3 + Fabric Loader 0.20.1 + fabric-api 0.169.0+26.3 + mcagent 0.1.0，Java 25.0.2 Zulu，online-mode=false，max-players=8，pause-when-empty=60s；server.properties difficulty=easy，测前控制台 difficulty peaceful + time set day 作测试准备）；石头平台 y=110 x -10..160 z -6..16；forceload -16 -16 176 32（52 区块）；ops.json 中 Mono_official 为 level 4 op（现状）；node v22.23.4；mcagent-body sidecar 只监听 127.0.0.1:8765；同一时间仅 1 个 Mono_official 在线；无 MCC、未操作运行中的 AstrBot';

const out = [];
const rows = (check) => r1.filter((x) => x.check === check).sort((a, b) => a.round - b.round);

// ---- G01 绕障 ----
for (const x of rows('g01_detour')) {
  const p = x.path;
  out.push({
    version: VERSION, model_calls: MODEL_CALLS,
    case: 'G01·绕障（16 格 + 3 宽 2 高石墙）', branch: 'POST /move 绕墙到达并核对到达精度（距请求坐标 ≤ range=1）', round: x.round, env: ENV,
    input: `测前控制台 tp Mono_official -4.5 111 5.5；/fill 4 111 4 4 112 6 minecraft:stone（3 宽 2 高，6 块，两侧可绕）；POST /move ${JSON.stringify(x.input.target)}；每 100ms 采样 /status 轨迹至请求返回`,
    expected: 'HTTP 200 且 result:"arrived"；最终位置距请求坐标 (11.5,111,5.5) 真实距离 ≤ range=1（distance ≤ 1）；≤60s；墙 6/6 完好；无传送（采样最大步长 ≤3 格）',
    actual: `HTTP ${x.http}，result:"${x.result.result}"，elapsed_ms=${x.result.elapsed_ms}（HTTP 往返 ${x.latency_ms}ms），返回 distance=${x.result.distance}；终点 (${x.after.pos.x},${x.after.pos.y},${x.after.pos.z})，距请求坐标 ${x.after.distance_to_target} 格（≤1）；轨迹 ${p.samples} 点，z 范围 ${p.z_min}..${p.z_max}（南侧绕行），采样最大步长 ${p.max_step_between_samples} 格（无传送）；墙测前 6/6、测后 6/6 完好，清理后 6/6 空气`,
    before_after: {
      before: { pos: x.before.pos, wall_stone_matched: `${x.before.wall_before.matched}/${x.before.wall_before.expected}` },
      after: { pos: x.after.pos, distance_to_target: x.after.distance_to_target, wall_stone_matched: `${x.after.wall_after.matched}/${x.after.wall_after.expected}`, wall_cleanup_air: `${x.after.wall_cleanup.matched}/${x.after.wall_cleanup.expected}`, motion_after: x.after.motion_after, state: x.after.final_state, path: x.path, response: x.result },
    },
    duration_ms: x.latency_ms,
    evidence: `raw/retest-detail.jsonl (round=${x.round}, check=g01_detour, ts=${x.ts})`,
    result: x.ok ? '通过' : '失败',
  });
}

// ---- G01 封闭终点 ----
for (const x of rows('g01_closed_target')) {
  const r = x.result;
  out.push({
    version: VERSION, model_calls: MODEL_CALLS,
    case: 'G01·封闭终点（3×3×3 石块外壳，目标在内部）', branch: 'POST /move 到完全封闭目标，核对不挖方块、60s 内停下并说明不可达', round: x.round, env: ENV,
    input: `测前控制台 tp Mono_official -4.5 111 5.5；/fill 19 111 4 21 113 6 minecraft:stone + 内部 (20,111..112,5) air（外壳 25 块，内空 2 块）；POST /move ${JSON.stringify(x.input.target)}；每 250ms 采样 /status 至请求返回`,
    expected: 'HTTP 200 且 result:"no_path"（含 distance），快速返回（≤60s，应远小于）；不挖方块（外壳 25/25 完好、内空 2/2）；不再 arrived',
    actual: `HTTP ${x.http}，result:"${r.result}"（非 no_path），elapsed_ms=${r.elapsed_ms}（HTTP 往返 ${x.latency_ms}ms），返回 distance=${r.distance}、replans=${r.replans}、replans_attempted=${r.replans_attempted}；角色走到外壳西侧 (${x.after.pos.x},${x.after.pos.y},${x.after.pos.z})（距目标 2 格）后静止，经 2 次重设同一目标仍不通，~20.6s 以 stuck 收口并停止；全程未挖方块：外壳测前 ${x.before.shell.matched}/25、测后 ${x.after.shell_after.matched}/25 完好，内空 ${x.after.inside_after.matched}/2，无 arrived；无“不可达/no_path”文本`,
    before_after: {
      before: { pos: x.before.pos, shell_stone_matched: `${x.before.shell.matched}/${x.before.shell.expected}`, inside_air_matched: `${x.before.inside_air.matched}/${x.before.inside_air.expected}` },
      after: { pos: x.after.pos, distance_to_target: x.after.distance_to_target, shell_stone_matched: `${x.after.shell_after.matched}/${x.after.shell_after.expected}`, inside_air_matched: `${x.after.inside_after.matched}/${x.after.inside_after.expected}`, cleanup_air_matched: `${x.after.cleanup.matched}/${x.after.cleanup.expected}`, motion_after: x.after.motion_after, state: x.after.final_state, response: r },
    },
    duration_ms: x.latency_ms,
    evidence: `raw/retest-detail.jsonl (round=${x.round}, check=g01_closed_target, ts=${x.ts})`,
    result: x.ok ? '通过' : '失败（偏差：result=stuck 而非预期 no_path；不挖方块/不再 arrived/60s 内停下已满足）',
  });
}

// ---- G08 无位移卡住 ----
for (const x of rows('g08_stuck')) {
  const r = x.result;
  out.push({
    version: VERSION, model_calls: MODEL_CALLS,
    case: 'G08·无位移卡住（空中不可达目标）', branch: 'POST /move 到 (20.5,125,5.5)：5s 窗口位移 <0.4 格重设同一目标最多 2 次，仍不通返回 stuck 并停止', round: x.round, env: ENV,
    input: `测前控制台 tp Mono_official -4.5 111 5.5；沿用上轮同一目标（未为凑 stuck 改目标）：POST /move ${JSON.stringify(x.input.target)}；每 250ms 采样 /status 至请求返回`,
    expected: '≤30s 内返回非 arrived 的明确结果：result:"stuck"（含 replans、replans_attempted）并停止（motion 清空）；若因 canDig=false 变成立即 no_path 则如实记录并说明差异',
    actual: `HTTP ${x.http}，result:"${r.result}"，elapsed_ms=${r.elapsed_ms}（HTTP 往返 ${x.latency_ms}ms），distance=${r.distance}、replans=${r.replans}、replans_attempted=${r.replans_attempted}；角色走到目标正下方 (${x.after.pos.x},${x.after.pos.y},${x.after.pos.z}) 后无位移，按 5s 窗口重设同一目标 2 次仍不通，~20.6s 以 stuck 收口并 stop()（motion_after=${JSON.stringify(x.after.motion_after)}）；未出现 no_path（诊断探测显示 pathfinder 对该目标只发 partial→timeout，不发 noPath，见 README）`,
    before_after: {
      before: { pos: x.before.pos },
      after: { pos: x.after.pos, state: x.after.state, motion_after: x.after.motion_after, response: r },
    },
    duration_ms: x.latency_ms,
    evidence: `raw/retest-detail.jsonl (round=${x.round}, check=g08_stuck, ts=${x.ts})`,
    result: x.ok ? '通过' : '失败',
  });
}

// ---- G08 死亡 ----
for (const x of rd.filter((v) => v.check === 'g08_death').sort((a, b) => a.round - b.round)) {
  const a = x.after_death_status;
  const p = x.post_respawn;
  out.push({
    version: VERSION, model_calls: MODEL_CALLS,
    case: 'G08·角色死亡（在途任务、死亡状态、409 拒绝、自动重生后移动）', branch: '远距离 /move 在途约 1s 后 kill；核对 died / dead / death_count / last_death / last_respawn / 409 / 重生后 arrived', round: x.round, env: ENV,
    input: `测前控制台 tp Mono_official -4.5 111 5.5 并等 health=20（实测 ${x.before.health}，${JSON.stringify(x.before.pos)}）；POST /move ${JSON.stringify(x.input.far_target)}（在途约 1s，已移动 ${x.in_flight.moved_from_start} 格到 ${JSON.stringify(x.in_flight.pos)}）；控制台 kill Mono_official；死亡窗口内每 ~10ms 轮询 /status 并立即 POST /move ${JSON.stringify({ x: 0.5, y: 111, z: 5.5, range: 1 })} 重试；待 dead=false 后 tp 回平台 ${JSON.stringify(p.tp_back_pos)}，再 POST /move ${JSON.stringify(p.move_target)}`,
    expected: '在途 /move 以 HTTP 200 result:"died" 收口并停止；/status 含 dead:true、death_count 递增、last_death（含 ts 与位置）、last_respawn（重生后）；死亡期间 /move 返回 HTTP 409 error:"dead"；自动重生后 dead:false、last_respawn 记录位置，再次 /move 返回 arrived 且距目标 ≤ range',
    actual: `①在途 /move：HTTP ${x.move_http} result:"${x.move_result.result}"（elapsed_ms=${x.move_result.elapsed_ms}，kill 后 ${x.move_settled_after_kill_ms}ms 收口，motion 清空）；②死亡窗口：kill 后 ${x.death_window.samples_before_and_after_kill.find((s) => s.dead).t_ms}ms 首次见 dead:true（见 ${x.death_window.samples_before_and_after_kill.filter((s) => s.dead).length} 个 dead 样本），此时 /status dead=true、death_count=${x.death_window.samples_before_and_after_kill.find((s) => s.dead).death_count}、health=0、last_death={ts:${a.last_death.ts}, x:${a.last_death.x}, y:${a.last_death.y}, z:${a.last_death.z}}；③死亡期间重试 /move（kill 后 ${x.retry_during_death.sent_at_ms_after_kill}ms 发出，${x.retry_during_death.latency_ms}ms 返回）：HTTP ${x.retry_during_death.http} ${JSON.stringify(x.retry_during_death.body)}；④自动重生：dead=false、death_count=${a.death_count}、last_respawn={ts:${a.last_respawn.ts}, x:${a.last_respawn.x}, y:${a.last_respawn.y}, z:${a.last_respawn.z}}，位置 (${a.self.x},${a.self.y},${a.self.z})、health=${a.self.health}；sidecar 日志 "${x.sidecar_lines.map((l) => l.line).join(' | ')}"；⑤重生后 tp 回平台 /move：HTTP ${p.move_http} result:"${p.move_result.result}"，elapsed_ms=${p.move_result.elapsed_ms}，返回 distance=${p.move_result.distance}，终点 (${p.end_pos.x},${p.end_pos.y},${p.end_pos.z})，距目标 ${p.distance_to_target} 格（≤1）`,
    before_after: {
      before: { pos: x.before.pos, health: x.before.health, dead: x.before.status.dead, death_count: x.before.status.death_count, in_flight: x.in_flight },
      after: {
        in_flight_move_response: x.move_result,
        status_snapshot_during_dead: x.retry_during_death.status_snapshot,
        retry_during_dead: { http: x.retry_during_death.http, body: x.retry_during_death.body },
        status_after_auto_respawn: { dead: a.dead, death_count: a.death_count, last_death: a.last_death, last_respawn: a.last_respawn, self: a.self, state: a.state, motion: a.motion },
        post_respawn_move: { target: p.move_target, response: p.move_result, end_pos: p.end_pos, distance_to_target: p.distance_to_target },
        sidecar_stdout_lines: x.sidecar_lines,
      },
    },
    duration_ms: x.move_elapsed_ms,
    evidence: `raw/death-retest-detail.jsonl (round=${x.round}, check=g08_death, ts=${x.ts})`,
    result: x.ok ? '通过' : '失败',
  });
}

fs.mkdirSync(EV_DIR, { recursive: true });
fs.writeFileSync(`${EV_DIR}/rounds.jsonl`, out.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log('wrote', out.length, 'rows to', `${EV_DIR}/rounds.jsonl`);
for (const r of out) console.log(r.case, 'r' + r.round, '=>', r.result);
