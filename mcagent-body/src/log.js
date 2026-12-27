'use strict';

// sidecar 日志：同时输出到终端并追加写入文件，单文件超过上限时轮转到 .1（只保留一个旧文件）。
// 默认写到启动目录下 logs/body.log，可用环境变量 MCAGENT_LOG_FILE 覆盖。
// 文件不可写时静默降级为只输出终端，不影响请求处理。

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

function createFileLogger(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const filePath = options.filePath || env.MCAGENT_LOG_FILE || path.join(cwd, 'logs', 'body.log');
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : DEFAULT_MAX_BYTES;
  const consoleOut = options.console || console;
  const backupPath = `${filePath}.1`;

  function append(line) {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      let size = 0;
      try {
        size = fs.statSync(filePath).size;
      } catch (_) {
        size = 0;
      }
      if (size > 0 && size + Buffer.byteLength(line, 'utf8') > maxBytes) {
        try {
          fs.rmSync(backupPath, { force: true });
          fs.renameSync(filePath, backupPath);
        } catch (_) {
          // 轮转失败不阻塞写入
        }
      }
      fs.appendFileSync(filePath, line, 'utf8');
    } catch (_) {
      // 文件不可写不影响请求处理
    }
  }

  function log(message) {
    const text = String(message === undefined || message === null ? '' : message);
    consoleOut.log(`[body] ${text}`);
    append(`[${new Date().toISOString()}] ${text}\n`);
  }

  return { log, filePath, maxBytes };
}

module.exports = { createFileLogger, DEFAULT_MAX_BYTES };
