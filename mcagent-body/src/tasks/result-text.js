'use strict';

// 结果文案配置：任务结果的一句话摘要（summary）、是否经内核核实（verified）与失败类别/对外句（failure_category/say）。
// 所有模板、状态映射、失败类别词表与长度阈值都放在 config/result-text.json（可用 MCAGENT_RESULT_TEXT_CONFIG 覆盖路径），
// 代码里只做查找与插值，不内嵌中文模板。

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '../../config/result-text.json');
const CONFIG_ENV_KEY = 'MCAGENT_RESULT_TEXT_CONFIG';

let cachedDefault = null;

function readConfigFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`无法读取结果文案配置 ${filePath}: ${err && err.message ? err.message : err}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`结果文案配置不是合法 JSON ${filePath}: ${err && err.message ? err.message : err}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`结果文案配置必须是对象 ${filePath}`);
  }
  return parsed;
}

// 启动时读取配置：options.configPath 优先，其次环境变量，最后默认配置文件。
function loadResultTextConfig(options = {}) {
  const configPath = options && options.configPath
    ? options.configPath
    : process.env[CONFIG_ENV_KEY];
  if (configPath) return readConfigFile(path.resolve(String(configPath)));
  if (!cachedDefault) cachedDefault = readConfigFile(DEFAULT_CONFIG_PATH);
  return cachedDefault;
}

// 内核/服务可直接传配置对象，也可传配置文件路径，或省略以加载默认配置。
function resolveResultTextConfig(value) {
  if (value === undefined || value === null) return loadResultTextConfig();
  if (typeof value === 'string') return readConfigFile(path.resolve(value));
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  throw new Error('结果文案配置必须是对象或文件路径');
}

function clip(value, max) {
  const text = String(value === undefined || value === null ? '' : value);
  if (typeof max === 'number' && Number.isFinite(max) && max > 0 && text.length > max) {
    return `${text.slice(0, max - 1)}…`;
  }
  return text;
}

function interpolate(template, vars) {
  return String(template === undefined || template === null ? '' : template)
    .replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => {
      const value = vars ? vars[key] : undefined;
      return value === undefined || value === null ? '' : String(value);
    })
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function primitiveVars(data) {
  const out = {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out;
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    }
  }
  return out;
}

function summaryStatusKey(config, status, reason) {
  const statusKeys = (config && config.status_keys) || {};
  const pausedReasons = Array.isArray(config && config.paused_reasons) ? config.paused_reasons : [];
  if (status === 'blocked' && typeof reason === 'string' && pausedReasons.includes(reason)) {
    return statusKeys.paused || 'paused';
  }
  return statusKeys[status] || status || 'completed';
}

// 任务自己在 data.summary 提供了就直接用；否则按任务名 + 状态 + 关键数据套配置模板。
function buildTaskSummary(config, input = {}) {
  const data = input.data;
  const max = config ? config.max_summary_length : undefined;
  if (data && typeof data === 'object' && typeof data.summary === 'string' && data.summary.trim()) {
    return clip(data.summary.trim(), max);
  }
  const key = summaryStatusKey(config, input.status, input.reason);
  const summary = (config && config.summary) || {};
  const taskTemplates = (summary.tasks && input.task && summary.tasks[input.task]) || null;
  const fallback = summary.fallback || {};
  const template = (taskTemplates && taskTemplates[key]) || fallback[key] || fallback.default || '';
  if (!template) return '';
  const taskTitle = input.taskTitle || input.task || '';
  const vars = {
    ...primitiveVars(data),
    task: taskTitle,
    task_title: taskTitle,
    task_name: input.task || '',
    status: key,
    reason: input.reason || '',
  };
  return clip(interpolate(template, vars), max);
}

function findCategoryByReason(reasons, reason) {
  if (!reason || typeof reason !== 'string') return null;
  if (Object.prototype.hasOwnProperty.call(reasons, reason)) return reasons[reason];
  // 兼容带前缀的原因（如 unload_no_path、move_timeout）：按配置词表里最长的命中项归类。
  const keys = Object.keys(reasons).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (key && reason.includes(key)) return reasons[key];
  }
  return null;
}

// 把任务原因归到失败类别并给出对外一句话；成功结果没有失败类别与对外句。
function classifyFailure(config, input = {}) {
  if (input.status === 'succeeded') return { category: null, say: null };
  const failure = (config && config.failure) || {};
  const reasons = failure.reasons || {};
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  let category = findCategoryByReason(reasons, reason);
  if (!category) {
    const statusCategories = failure.status_categories || {};
    category = statusCategories[input.status] || null;
  }
  const defaultCategory = failure.default_category || 'other';
  if (!category) category = defaultCategory;
  const categories = failure.categories || {};
  const def = categories[category] || categories[defaultCategory] || {};
  const taskTitle = input.taskTitle || input.task || '';
  const vars = {
    task: taskTitle,
    task_title: taskTitle,
    task_name: input.task || '',
    category,
    reason,
  };
  const say = interpolate(def.say || '', vars);
  return {
    category,
    say: say ? clip(say, config ? config.max_say_length : undefined) : null,
  };
}

// 核实标记：只有成功且任务自己明确给出 verified:true 才算经内核核实；其余（未核对/尽力而为/未知）都是 false。
function isVerifiedResult(result) {
  if (!result || result.status !== 'succeeded') return false;
  if (result.verified === true) return true;
  return Boolean(result.data && typeof result.data === 'object' && result.data.verified === true);
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  CONFIG_ENV_KEY,
  loadResultTextConfig,
  resolveResultTextConfig,
  buildTaskSummary,
  classifyFailure,
  isVerifiedResult,
};
