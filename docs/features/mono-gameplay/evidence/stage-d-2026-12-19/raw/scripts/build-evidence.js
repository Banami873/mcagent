'use strict';
// 汇总 Stage D 原始明细为正式 rounds.jsonl（临时脚本，不入库）。
const fs = require('node:fs');
const path = require('node:path');

const TMP = 'E:/tmp/hy4-stageD';
const OUT_DIR = 'E:/mcagent/docs/features/mono-gameplay/evidence/stage-d-2026-12-19';
const OUT = path.join(OUT_DIR, 'rounds.jsonl');

const readJsonl = (f) => fs.readFileSync(path.join(TMP, f), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));

const detail = readJsonl('rounds-detail.jsonl');
const idle = readJsonl('idle10-detail.jsonl');
const death = readJsonl('death-detail.jsonl');

const VERSION = 'root=134ad06; astrbot-plugin=0856b62（工作区另有他人未提交改动 main.py/context.py/tasks.py/skills.py，属其他工作流，本测试未使用未加载）; fabric-mod=905a47d; mcagent-body=0.1.0（根仓库 134ad06）; 依赖 @wp2508/mineflayer@4.42.10 + mineflayer-pathfinder@2.4.5; 本次未改任何业务代码';
const MODEL = { count: 0, tokens: { input: 0, output: 0, total: 0 }, note: '纯脚本驱动（Node 22 fetch），未调用任何 LLM/模型服务' };

function env(difficulty) {
  return `隔离测试服 127.0.0.1:25575（Minecraft 26.3 + Fabric Loader 0.20.1 + fabric-api 0.169.0+26.3 + mcagent 0.1.0，Java 25.0.2 Zulu，online-mode=false，max-players=8，pause-when-empty=60s，difficulty=${difficulty}）；石头平台 y=110 x -10..160 z -6..16；forceload -16 -16 176 32（52 区块）；ops.json 中 Mono_official 为 level 4 op（现状，阶段 2 不要求无 OP）；node v22.23.4；mcagent-body sidecar 只监听 127.0.0.1:8765；同一时间仅 1 个 Mono_official 在线；无 MCC、未操作运行中的 AstrBot`;
}

const lines = [];
function push(entry) {
  const full = {
    version: VERSION,
    model_calls: MODEL,
    ...entry,
  };
  lines.push(JSON.stringify(full));
}
const R = (r, c) => detail.find((x) => x.round === r && x.check === c);
const res = (ok) => (ok ? '通过' : '失败');

// ---------------- 基础项 + G01 绕障/封闭 + G08 卡住（3 轮） ----------------
for (let r = 1; r <= 3; r++) {
  const login = R(r, 'login');
  push({
    case: 'U06首步-登录', branch: '冷启动 sidecar 登录', round: r,
    env: env('easy'),
    input: '启动 mcagent-body sidecar（node src/server.js，127.0.0.1:8765 → 127.0.0.1:25575，Mono_official，offline，MC_VERSION=26.3），就绪后控制台 list',
    expected: 'spawn 成功并记录耗时与坐标；服务端日志出现 Mono_official logged in 与 joined the game；控制台 list 仅 1 个 Mono_official',
    actual: `冷启动后 ${login.waited_ms}ms 进入 connected=true（state=${login.after.state}，坐标 (${login.after.self.x},${login.after.self.y},${login.after.self.z})，health=${login.after.self.health} food=${login.after.self.food}，players=${JSON.stringify(login.after.players)}）；服务端日志：${login.server.joinLines.join(' ; ')}；list：${login.server.listLine.replace(/^.*System chat: /, '')}`,
    before_after: { before: { server_online_count: 0, sidecar: 'stopped' }, after: { state: login.after.state, connected: login.after.connected, self: login.after.self, players: login.after.players, connected_at: login.after.connected_at, server_join_lines: login.server.joinLines, server_list_line: login.server.listLine, sidecar_stdout: login.sidecar_lines } },
    duration_ms: login.waited_ms,
    evidence: `raw/rounds-detail.jsonl (round=${r}, check=login, ts=${login.ts})`,
    result: res(login.ok),
  });

  const chat = R(r, 'chat');
  push({
    case: 'U06首步-真实玩家发言', branch: 'POST /chat 以玩家身份发言', round: r,
    env: env('easy'),
    input: `POST /chat {"text":"${chat.input.text}","request_id":"${chat.input.request_id}"}`,
    expected: 'HTTP 200 且 accepted=true；服务端日志出现且仅出现 1 条 [Not Secure] <Mono_official> <正文>（玩家身份发言，非 [Server] 系统广播）',
    actual: `HTTP ${chat.http} ${JSON.stringify(chat.body)}（${chat.latency_ms}ms）；服务端日志 1 条：${chat.serverLines.join(' ; ')}；系统广播匹配 0 条`,
    before_after: { before: { chat_count: 0 }, after: { chat_count: chat.after.chat_count, server_lines: chat.serverLines } },
    duration_ms: chat.latency_ms,
    evidence: `raw/rounds-detail.jsonl (round=${r}, check=chat, ts=${chat.ts})`,
    result: res(chat.ok),
  });

  const mv = R(r, 'move');
  push({
    case: 'U06首步-移动', branch: 'POST /move 到平台目标并核对到达', round: r,
    env: env('easy'),
    input: `测试准备 tp 到 (-4.5,111,5.5)；POST /move ${JSON.stringify(mv.input)}`,
    expected: '返回 result="arrived"，且终点距目标中心在 range（1 格）内',
    actual: `result="${mv.result.result}"，耗时 ${mv.result.elapsed_ms}ms；起点 (${mv.before.pos.x},${mv.before.pos.y},${mv.before.pos.z}) → 终点 (${mv.after.pos.x},${mv.after.pos.y},${mv.after.pos.z})，距目标中心 ${mv.after.distance_to_target_center} 格（≤1）；状态保持 connected、motion 清空`,
    before_after: { before: { pos: mv.before.pos }, after: { pos: mv.after.pos, distance_to_target_center: mv.after.distance_to_target_center, state: mv.after.status.state, motion: mv.after.status.motion } },
    duration_ms: mv.latency_ms,
    evidence: `raw/rounds-detail.jsonl (round=${r}, check=move, ts=${mv.ts})`,
    result: res(mv.ok),
  });

  const ms = R(r, 'move_stop');
  push({
    case: 'U06首步-停止（与 G08 途中叫停共用证据）', branch: '移动途中叫停：目标距起点 70 格，10s 时 POST /stop', round: r,
    env: env('easy'),
    input: `测试准备 tp 到 (-4.5,111,5.5)；POST /move ${JSON.stringify(ms.input)}；10s 后 POST /stop {"request_id":"stage-d-stop-r${r}"}`,
    expected: '/move 返回 result="stopped" 且 request_id 匹配；/stop 返回 stopped:true、had_motion:true；叫停后 1 秒内及后续取样位移 0.000 格、motion 清空；叫停前有实际位移',
    actual: `10s 时已走 ${ms.walked_before_stop} 格（位置 (${ms.after.pos_at_10s.x},${ms.after.pos_at_10s.y},${ms.after.pos_at_10s.z})）；POST /stop → HTTP ${ms.stop_http.status} ${JSON.stringify(ms.stop_http.json)}（${ms.stop_latency_ms}ms）；/move 返回 {result:"${ms.move_result.result}", request_id:"${ms.move_result.request_id}", elapsed_ms:${ms.move_result.elapsed_ms}}；叫停后 0/0.25/0.5/0.75/1.0/1.5/2.0/3.0/5.0s 取样位移：1s 内最大 ${ms.max_disp_within_1s} 格、2s ${ms.disp_at_2s} 格、5s ${ms.disp_at_5s} 格，motion 全为 null；终点 (${ms.after.final_pos.x},${ms.after.final_pos.y},${ms.after.final_pos.z})`,
    before_after: { before: { pos: ms.before.pos, start_to_target: ms.before.start_to_target }, after: { pos_at_10s: ms.after.pos_at_10s, final_pos: ms.after.final_pos, state: ms.after.state_after, motion: ms.after.motion_after, samples: ms.samples } },
    duration_ms: ms.move_elapsed_ms,
    evidence: `raw/rounds-detail.jsonl (round=${r}, check=move_stop, ts=${ms.ts})`,
    result: res(ms.ok),
  });

  const rc = R(r, 'reconnect');
  push({
    case: 'U06首步-断线重连', branch: '控制台 kick 后自动重连', round: r,
    env: env('easy'),
    input: `控制台执行 kick Mono_official stage-d-r${r}`,
    expected: '观察到 state=disconnected 与 reconnect_attempt 递增；随后自动重连 connected=true（新的 connected_at），位置保持；服务端日志 lost connection/left the game 与重新 logged in/joined the game；list 仍仅 1 个 Mono_official',
    actual: `踢出后 ${rc.after.disconnect_seen.waited_ms}ms 观察到 state=${rc.after.disconnect_seen.state}、reason=${rc.after.disconnect_seen.reason}、reconnect_attempt=${rc.after.disconnect_seen.reconnect_attempt}；${rc.after.reconnected.waited_ms}ms 后恢复 connected=true（connected_at=${rc.after.reconnected.connected_at}，reconnect_attempt=${rc.after.reconnected.reconnect_attempt}，位置 (${rc.after.reconnected.pos.x},${rc.after.reconnected.pos.y},${rc.after.reconnected.pos.z})）；list：${String(rc.after.list_line).replace(/^.*System chat: /, '')}；合计 ${rc.total_ms}ms`,
    before_after: { before: rc.before, after: rc.after, server_lines: rc.serverLines },
    duration_ms: rc.total_ms,
    evidence: `raw/rounds-detail.jsonl (round=${r}, check=reconnect, ts=${rc.ts})`,
    result: res(rc.ok),
  });

  const dt = R(r, 'g01_detour');
  push({
    case: 'G01-绕障', branch: '平地走 16 格，途中 3 格宽、2 格高实心石墙（两侧可绕），不破墙、不传送', round: r,
    env: env('easy'),
    input: `测试准备 tp 到 (-4.5,111,5.5)，控制台 /fill 4 111 4 4 112 6 minecraft:stone 摆墙（测前核对 6/6 石块）；POST /move ${JSON.stringify(dt.input.target)}；测后核对 6 个墙体坐标并 /fill 还原为空气`,
    expected: '60 秒内到达距目标中心 (11.5,111,5.5) 1 格内（≤1.0）；墙体 6 块测后与初始一致（不破墙）；过程无传送（坐标连续采样）',
    actual: `result="${dt.result.result}"，耗时 ${dt.result.elapsed_ms}ms；终点 (${dt.after.pos.x},${dt.after.pos.y},${dt.after.pos.z})，距目标中心 ${dt.final_distance_to_target_center} 格（>1.0，未满足“1 格内”）；墙体测前 ${dt.before.wall_before.matched}/6、测后 ${dt.after.wall_after.matched}/6（不破墙满足）；路径 z 5.5→最大 ${dt.path.z_max}→5.5 绕过南侧，${dt.path.samples} 个约 150ms 采样点相邻最大步长 ${dt.path.max_step_between_samples} 格（无传送迹象）；墙体已还原（空气 ${dt.after.wall_cleanup.matched}/6）`,
    before_after: {
      before: { pos: dt.before.pos, wall: dt.before.wall_before },
      after: { pos: dt.after.pos, wall_after: dt.after.wall_after, wall_cleanup: dt.after.wall_cleanup, distance_to_target_center: dt.final_distance_to_target_center, path_z_min: dt.path.z_min, path_z_max: dt.path.z_max, max_step: dt.path.max_step_between_samples },
    },
    duration_ms: dt.latency_ms,
    evidence: `raw/rounds-detail.jsonl (round=${r}, check=g01_detour, ts=${dt.ts})`,
    result: res(dt.ok),
    note: '差距说明：sidecar 的 range 经 mineflayer-pathfinder GoalNear 按 floor 后的整数方块坐标判定，range=1 时角色在 (10.3,111,5.5) 即触发 goal_reached，实际距目标中心 1.20 格却返回 arrived；绕墙耗时、不破墙、不传送均满足。',
  });

  const cl = R(r, 'g01_closed_target');
  push({
    case: 'G01-封闭终点', branch: '3×3×3 石块完全封闭的目标（内部 2 格空气）', round: r,
    env: env('easy'),
    input: `测试准备 tp 到 (-4.5,111,5.5)，控制台 /fill 19 111 4 21 113 6 minecraft:stone 与 /fill 20 111 5 20 112 5 minecraft:air（测前核对 25 石 + 2 空气壳）；POST /move ${JSON.stringify(cl.input.target)}；测后核对壳体并还原`,
    expected: '60 秒内停下并说明不可达（不进入封闭区、不破坏外壳）',
    actual: `result="${cl.result.result}"，耗时 ${cl.result.elapsed_ms}ms；测后外壳 ${cl.after.shell_after.matched}/25，缺失 ${JSON.stringify(cl.after.shell_after.missing)}（角色挖开 2 块石头穿过 x=19 一侧进入）；终点 (${cl.after.pos.x},${cl.after.pos.y},${cl.after.pos.z})，距目标中心 ${cl.after.distance_to_target_center} 格；返回中无任何不可达/失败说明；场地已还原（空气 ${cl.after.cleanup.matched}/27）`,
    before_after: { before: { pos: cl.before.pos, shell: cl.before.shell, inside_air: cl.before.inside_air }, after: { pos: cl.after.pos, distance_to_target_center: cl.after.distance_to_target_center, shell_after: cl.after.shell_after, inside_after: cl.after.inside_after, cleanup: cl.after.cleanup }, samples: cl.samples_compact },
    duration_ms: cl.latency_ms,
    evidence: `raw/rounds-detail.jsonl (round=${r}, check=g01_closed_target, ts=${cl.ts})`,
    result: res(cl.ok),
    note: 'pathfinder 默认 canDig=true 且 sidecar 未设置 Movements，角色用空手挖穿 2 块石头（约 19.5s）后到达并返回 arrived，未停下也未说明不可达。',
  });

  const st = R(r, 'g08_stuck');
  push({
    case: 'G08-无位移卡住', branch: '不可达目标（平台上方空中 y=125，无垫脚方块）', round: r,
    env: env('easy'),
    input: `测试准备 tp 到 (-4.5,111,5.5)；POST /move ${JSON.stringify(st.input.target)}（timeout_ms=30000）；每 1s 取样 /status`,
    expected: '卡住后 5 秒内尝试改路（可核对尝试次数），最多 2 次，仍不通则 30 秒内暂停并说明不可达',
    actual: `角色先走到目标正下方 (${st.after.pos.x},${st.after.pos.y},${st.after.pos.z})（约 5s 内），随后位置保持不变、motion 持续为 stage-d-stuck-r${r}；${st.latency_ms}ms 时返回 result="${st.result.result}"（elapsed_ms=${st.result.elapsed_ms}，distance=${st.result.distance}）；/status 与返回中无改路尝试/次数/不可达说明字段`,
    before_after: { before: { pos: st.before.pos }, after: { pos: st.after.pos, state: st.after.state, motion_after: st.after.motion_after }, first_5s_samples: st.samples_first_5s, samples_compact: st.samples_compact },
    duration_ms: st.latency_ms,
    evidence: `raw/rounds-detail.jsonl (round=${r}, check=g08_stuck, ts=${st.ts})`,
    result: res(st.ok),
    note: 'sidecar 未实现卡住检测/改路重试/不可达说明：仅在 timeout_ms=30000 到点返回 timeout 并调用 stop()，无“暂停并说明”文案。',
  });

  const q = R(r, 'quit_60s');
  push({
    case: 'U06首步-手动退出60秒不重连', branch: 'POST /quit 后 65 秒每 5 秒查 /status 与服务端日志', round: r,
    env: env('easy'),
    input: 'POST /quit {}；随后 65 秒每 5 秒 GET /status，并核对服务端日志无再登录',
    expected: '/quit 返回 quit:true、manual_exit:true；65 秒内所有取样 state="quit"、connected:false、manual_exit:true；新连接 0 次；服务端日志无再 logged in/joined the game',
    actual: `HTTP ${q.http.status} ${JSON.stringify(q.http.json)}；${q.observed_ms}ms 内 ${q.after.samples.length} 次取样全部 state="quit"、connected=false、manual_exit=true；服务端日志仅 ${q.leave_lines.length} 条离开记录（${q.leave_lines.map((l) => l.replace(/^.*INFO\]: /, '')).join(' ; ')}），新 logged in/joined 0 条`,
    before_after: { before: q.before, after: { state: 'quit', manual_exit: true, samples: q.after.samples, server_lines_after_quit: q.after.server_lines_after_quit } },
    duration_ms: q.observed_ms,
    evidence: `raw/rounds-detail.jsonl (round=${r}, check=quit_60s, ts=${q.ts})`,
    result: res(q.ok),
  });
}

// ---------------- G01 连续在线 10 分钟 ----------------
const idleMain = idle.find((x) => x.check === 'g01_online_10min');
const idleQuit = idle.find((x) => x.check === 'g01_exit_after_10min');
const idleRelease = idle.find((x) => x.check === 'sidecar_release');
const idleHealthMin = Math.min(...idleMain.samples.map((x) => (x.self && x.self.health) || 0));
const idlePosSet = [...new Set(idleMain.samples.map((x) => `${x.self.x},${x.self.y},${x.self.z}`))];
push({
  case: 'G01-连续在线10分钟', branch: '单角色连续在线 10 分钟，每 30 秒查 /status 与控制台 list', round: 1,
  env: env('peaceful') + '；测试准备（20:33 控制台）：difficulty peaceful、time set day（首次尝试 difficulty=easy 时夜间被 Phantom 击杀，见 raw/idle10-attempt1-mobs.jsonl，已排除）',
  input: '冷启动 sidecar 登录后 tp 到 (-4.5,111,5.5)，角色保持空闲 600 秒；每 30 秒 GET /status + 控制台 list，共 21 次取样；期间不执行任何动作',
  expected: '10 分钟（600 秒）内始终 connected 且为同一连接；每次 list 均仅 1 个 Mono_official；无掉线、无死亡/重生；记录开始结束时间',
  actual: `开始 ${idleMain.start_iso}，结束 ${idleMain.end_iso}，实测 ${idleMain.duration_ms}ms（${idleMain.samples.length} 次取样）；全部取样 state=connected、connected=true、同一 connected_at=${idleMain.before.connected_at}、players=["Mono_official"]；21 次 list 均为 “There are 1 of a max of 8 players online: Mono_official”；health 最小 ${idleHealthMin}、位置始终 (${idlePosSet.join(' / ')})；服务端日志 join 2 条、lost/left 0 条、死亡 0 条`,
  before_after: { before: idleMain.before, after: idleMain.after, samples: idleMain.samples, server: idleMain.server },
  duration_ms: idleMain.duration_ms,
  evidence: `raw/idle10-detail.jsonl (check=g01_online_10min, ts=${idleMain.ts})；排除的干扰尝试：raw/idle10-attempt1-mobs.jsonl`,
  result: res(idleMain.ok),
  related: { exit_after_10min: idleQuit ? { http: idleQuit.after.http, ok: idleQuit.ok } : null, sidecar_release: idleRelease },
});

// ---------------- G01 角色退出后 QQ 查服仍返回新状态（未验证/阻塞） ----------------
push({
  case: 'G01-角色退出后QQ查服', branch: '角色退出后从 QQ 查服仍返回新状态', round: null,
  env: env('peaceful') + '；运行中的 AstrBot（PID 45248，未触碰）链路仍指向本测试服 127.0.0.1:18765；测试服日志显示插件 WS 已于 20:12:31 连接（capabilities 含 status.get@1 等）',
  input: '需要从真实 QQ 会话向运行中的 AstrBot 发送查服指令，并在角色退出前后对比返回',
  expected: '角色退出后 QQ 查服仍返回新状态（如人数减少/角色离线）',
  actual: '未执行：本任务禁止触碰运行中的 AstrBot、未提供测试 QQ 会话入口，无法在不重载/不改运行配置的前提下从 QQ 端发起查询并读取回复；仅确认模组 WS 18765 有插件连接（server.log 20:12:31 行），不构成 QQ 查服结果',
  before_after: { before: null, after: null, observable_partial: 'server.log 20:12:31 [mcagent] 插件已连接 remote=127.0.0.1 capabilities=[status.get@1, ...]' },
  duration_ms: null,
  evidence: 'raw/server.log（20:12:31 插件已连接行）；无 QQ 侧记录',
  result: '阻塞',
  note: '解除条件：由服主在测试 QQ 会话向运行中的 AstrBot 发查服指令并回传结果，或提供隔离 QQ 适配器/测试会话入口。',
});

// ---------------- G08 拉杆相关（阻塞：依赖 G07） ----------------
push({
  case: 'G08-拉杆切换后回执丢失并断线', branch: '拉杆交互回执丢失后断线，重连恢复后核对状态', round: null,
  env: env('peaceful'),
  input: '需先执行 G07 拉杆交互并在回执丢失时断线',
  expected: '连接恢复后 60 秒内重新入服且仅 1 个角色，已停止任务不恢复；拉杆总计切换 1 次，不可核实时报未知',
  actual: '未执行：G07 拉杆交互未实现，mcagent-body 白名单路由只有 GET /health、GET /status、POST /chat、POST /move、POST /stop、POST /quit，无方块交互/拉杆路由；无可被触发的拉杆任务与回执链路',
  before_after: { before: null, after: null },
  duration_ms: null,
  evidence: 'mcagent-body/src/server.js 路由表（只读核对）',
  result: '阻塞',
  note: '依赖 G07（拉杆交互）实现，属阶段 6 范围。',
});
push({
  case: 'G08-重复提交同一拉杆任务3次', branch: '同一拉杆任务重复提交 3 次（幂等）', round: null,
  env: env('peaceful'),
  input: '需 G07 拉杆任务接口，用同一任务号提交 3 次',
  expected: '相同任务号重复提交 3 次最多执行 1 次；同号不同目标拒绝；拉杆总计切换 1 次',
  actual: '未执行：G07 拉杆任务未实现，插件任务层（TaskManager）未接入 mcagent-body 运行时；补充观察：对现有 sidecar POST /move 用同一 request_id "stage-d-dup-move" 顺序提交 3 次，3 次均 HTTP 200 并各自执行移动（arrived，位移 3.87/2.75/2.75 格），sidecar 不按 request_id 去重（详见 raw/rounds-detail.jsonl round=1 check=dup_request_id_move_observation）',
  before_after: { before: { pos: { x: -4.5, y: 111, z: 5.5 } }, after: { pos_after_3: { x: -0.63, y: 111, z: 5.5 } }, detail: R(1, 'dup_request_id_move_observation').iterations },
  duration_ms: null,
  evidence: 'raw/rounds-detail.jsonl (round=1, check=dup_request_id_move_observation)；mcagent-body/src/server.js /move 无幂等键实现',
  result: '阻塞',
  note: '依赖 G07 拉杆任务；/move 同 request_id 观察仅作补充，不计为验收通过。',
});

// ---------------- G08 角色死亡 ----------------
const deathMain = death.find((x) => x.check === 'g08_death');
const deathRe = death.find((x) => x.check === 'g08_death_reconnect');
const deathRelease = death.find((x) => x.check === 'sidecar_release');
const lastHealth = deathMain.after.final_health;
push({
  case: 'G08-角色死亡', branch: '控制台 kill 使角色死亡，观察死亡状态/自动重生/任务停止/通知', round: 1,
  env: env('peaceful'),
  input: `测试准备 tp 到 (-4.5,111,5.5)；控制台执行 kill Mono_official；随后 0.5/1.5/3/5/8/12/15s 取样 /status，并核对服务端日志与 sidecar 输出`,
  expected: '死亡后停止原任务、记录死亡并通知，复活后核对位置与背包才可接受新任务',
  actual: `击杀后 ${deathMain.duration_ms}ms 观察：/status 始终 state=${deathMain.after.status.state}、connected=${deathMain.after.status.connected}，无 death/dead 字段与死亡状态；sidecar 输出仅 ${deathMain.after.sidecar_lines.map((x) => x.line).join(' / ')}（无死亡/重生日志）；击杀后 504ms 首次取样已在 (${deathMain.after.samples[0].self.x},${deathMain.after.samples[0].self.y},${deathMain.after.samples[0].self.z})、health=${deathMain.after.samples[0].self.health}、food=${deathMain.after.samples[0].self.food}（即 ≤0.5s 内已自动重生到出生点，未采到 health=0 的死亡中间态）；服务端日志：${(deathMain.after.server_lines || []).map((l) => l.replace(/^.*INFO\]: /, '')).join(' ; ')}；全部 7 次取样均在出生点保持 health=20/food=20；sidecar 无死亡记录、无任务停止、无死亡通知、无复活后位置/背包核对，也不会据此拒绝新任务`,
  before_after: { before: { status: deathMain.before.status }, after: { status: deathMain.after.status, samples: deathMain.after.samples, server_lines: deathMain.after.server_lines, sidecar_lines: deathMain.after.sidecar_lines } },
  duration_ms: deathMain.duration_ms,
  evidence: `raw/death-detail.jsonl (check=g08_death, ts=${deathMain.ts})`,
  result: res(deathMain.ok),
  note: 'sidecar 未实现死亡状态记录、死亡通知、停止原任务与复活后位置/背包核对；仅观察到 mineflayer 在 ≤0.5s 内自动重生到出生点。该分支只跑了 1 轮（无重置入口时自杀测试会改变初始状态），3 轮复测未完成。',
});
if (deathRe) {
  push({
    case: 'G08-角色死亡-重连行为', branch: '死亡状态下被 kick 后自动重连的落点/血量观察', round: 1,
    env: env('peaceful'),
    input: `控制台执行 kick Mono_official stage-d-death；观察断开/重连与重连后位置、血量`,
    expected: '（观察项）死亡状态下断线重连后应能恢复可运行状态；正式要求为复活后核对位置与背包才可接受新任务',
    actual: `断开观察到 state=${deathRe.after.disconnect_seen && deathRe.after.disconnect_seen.state}（${deathRe.after.disconnect_seen && deathRe.after.disconnect_seen.waited_ms}ms，reconnect_attempt=${deathRe.after.disconnect_seen && deathRe.after.disconnect_seen.reconnect_attempt}）；${deathRe.after.reconnected ? deathRe.after.reconnected.waited_ms + 'ms 后重连 connected=true，位置 (' + deathRe.after.reconnected.pos.x + ',' + deathRe.after.reconnected.pos.y + ',' + deathRe.after.reconnected.pos.z + ')' : '未重连'}；重连后取样：${JSON.stringify((deathRe.after.post_reconnect_samples || []).map((x) => ({ t_ms: x.t_ms, state: x.state, pos: x.pos, health: x.self && x.self.health })))}`,
    before_after: { before: deathRe.before, after: deathRe.after },
    duration_ms: deathRe.total_ms,
    evidence: `raw/death-detail.jsonl (check=g08_death_reconnect, ts=${deathRe.ts})`,
    result: res(deathRe.ok),
    note: '仅观察重连可用性；sidecar 不做死亡核对、不检查背包。',
  });
}

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT, lines.join('\n') + '\n');
console.log('wrote', OUT, 'lines=', lines.length);
for (const l of lines) {
  const o = JSON.parse(l);
  console.log(`${o.result.padEnd(3)} | ${o.case} | round=${o.round}`);
}
console.log('idleRelease', JSON.stringify(idleRelease), 'deathRelease', JSON.stringify(deathRelease));
