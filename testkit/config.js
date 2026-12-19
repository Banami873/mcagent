'use strict';
// testkit 统一配置。默认只指向隔离测试服与本机回环，不连正式服。
// 所有路径/端口可用环境变量覆盖；临时日志与下载一律放在 E:/tmp。
const path = require('node:path');

const ROOT = __dirname;
const REPO = process.env.MCAGENT_ROOT || 'E:/mcagent';
const BODY_DIR = process.env.MCAGENT_BODY_DIR || `${REPO}/mcagent-body`;
const SERVER_DIR = process.env.MCAGENT_SERVER_DIR || `${REPO}/tools/testserver`;
const PLUGIN_DIR = process.env.MCAGENT_PLUGIN_DIR || `${REPO}/astrbot-plugin`;
const JAVA = process.env.MCAGENT_JAVA || 'E:/tools/mcenv/zulu25.32.21-ca-jdk25.0.2-win_x64/bin/java.exe';
const TMP = process.env.MCAGENT_TMP || 'E:/tmp/mcagent-testkit';

const SIDE_PORT = Number(process.env.MCAGENT_SIDE_PORT || 8765);
const CTRL_PORT = Number(process.env.MCAGENT_CTRL_PORT || 25576);
const MC_PORT = Number(process.env.MCAGENT_MC_PORT || 25575);
const SIDE = process.env.MCAGENT_SIDE_URL || `http://127.0.0.1:${SIDE_PORT}`;
const CTRL = process.env.MCAGENT_CTRL_URL || `http://127.0.0.1:${CTRL_PORT}`;

const PLAYER = process.env.MCAGENT_PLAYER || 'Mono_official';
const HOME = { x: -2.5, y: 111, z: 5.5 };
const LEVER = { x: 0, y: 111, z: 5 };

// 冒烟 1 次/路由；正式验收才用 3 轮，且硬等待只在 --full-wait 开启。
const MODES = {
  smoke: { rounds: 1, fullWait: false },
  accept: { rounds: 3, fullWait: true },
};

module.exports = {
  ROOT, REPO, BODY_DIR, SERVER_DIR, PLUGIN_DIR, JAVA, TMP,
  SIDE_PORT, CTRL_PORT, MC_PORT, SIDE, CTRL, PLAYER, HOME, LEVER, MODES,
  LOG_SERVER: `${TMP}/server.log`,
  LOG_SIDECAR: `${TMP}/sidecar.log`,
  LOG_FOLLOWER: `${TMP}/follower.log`,
};
