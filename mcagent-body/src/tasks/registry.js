'use strict';

const { TaskError } = require('./errors');

// 优先级带（见 docs/features/mono-gameplay/TASK-FRAMEWORK.md 第 7 节）。
const PRIORITY_BANDS = Object.freeze({
  safety: 1000,
  self_preserve: 900,
  defense: 800,
  user: 500,
  maintenance: 300,
  autonomous: 100,
});
const ALLOWED_PRIORITIES = new Set(Object.values(PRIORITY_BANDS));
const PREEMPT_MODES = new Set(['restart-step', 'restart-task']);
const TASK_NAME_RE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;
const PARAM_NAME_RE = /^[a-z][a-z0-9_]*$/;
// 允许 Unicode 名称（如登记地点的中文名），但不允许空白与控制字符。
const ID_VALUE_RE = /^[\p{L}\p{N}_.:-]{1,64}$/u;
const FACING_VALUES = Object.freeze(['north', 'south', 'east', 'west', 'up', 'down']);
const DEFAULT_TIMEOUT_MS = 600000;
const RAW_LIST_KEY_RE = /^(coords?|coordinates?|positions?|waypoints?|cells|points|blocks?|block_?list|targets?)$/i;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toCapabilitySet(caps) {
  if (caps instanceof Set) return caps;
  if (Array.isArray(caps)) return new Set(caps);
  if (caps && typeof caps[Symbol.iterator] === 'function') return new Set(caps);
  return new Set();
}

function isCoordTriple(v) {
  if (Array.isArray(v)) {
    return v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
  }
  if (isPlainObject(v)) {
    const keys = Object.keys(v);
    if (keys.length !== 3) return false;
    return ['x', 'y', 'z'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]));
  }
  return false;
}

// 拒绝任何逐块/逐点坐标列表：语义参数只能用登记 ID、数量、枚举等，坐标由脚本编译。
function findRawCoordinatePath(value, path = 'params', keyName = '') {
  if (Array.isArray(value)) {
    if (value.length > 0 && keyName && RAW_LIST_KEY_RE.test(keyName)) return path;
    if (value.length > 0 && value.every(isCoordTriple)) return path;
    for (let i = 0; i < value.length; i += 1) {
      const hit = findRawCoordinatePath(value[i], `${path}[${i}]`, '');
      if (hit) return hit;
    }
    return null;
  }
  if (isPlainObject(value)) {
    if (isCoordTriple(value)) return path;
    for (const [k, v] of Object.entries(value)) {
      if (Array.isArray(v) && v.length > 0 && RAW_LIST_KEY_RE.test(k)) return `${path}.${k}`;
      const hit = findRawCoordinatePath(v, `${path}.${k}`, k);
      if (hit) return hit;
    }
  }
  return null;
}

function parseDescriptor(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new TaskError('invalid_definition', '参数描述必须为非空字符串');
  }
  let text = raw.trim();
  let optional = false;
  if (text.endsWith('?')) {
    optional = true;
    text = text.slice(0, -1);
  }
  if (!text) throw new TaskError('invalid_definition', `非法参数描述: ${raw}`);

  let validate;
  if (text === 'bool') {
    validate = (v) => typeof v === 'boolean';
  } else if (text === 'string') {
    validate = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 256;
  } else if (text === 'int') {
    validate = (v) => Number.isInteger(v);
  } else {
    const intMin = /^int>=(-?\d+)$/.exec(text);
    const numMin = /^number>=(-?\d+(?:\.\d+)?)$/.exec(text);
    if (intMin) {
      const min = Number(intMin[1]);
      validate = (v) => Number.isInteger(v) && v >= min;
    } else if (text === 'number') {
      validate = (v) => typeof v === 'number' && Number.isFinite(v);
    } else if (numMin) {
      const min = Number(numMin[1]);
      validate = (v) => typeof v === 'number' && Number.isFinite(v) && v >= min;
    } else if (text === 'facing') {
      validate = (v) => FACING_VALUES.includes(v);
    } else if (text.startsWith('enum:')) {
      const values = text.slice(5).split('|').filter((s) => s.length > 0);
      if (values.length === 0) throw new TaskError('invalid_definition', `enum 取值不能为空: ${raw}`);
      validate = (v) => typeof v === 'string' && values.includes(v);
    } else if (text === 'id' || text === 'species' || text.endsWith('_id')) {
      validate = (v) => typeof v === 'string' && ID_VALUE_RE.test(v);
    } else {
      throw new TaskError('invalid_definition', `未知参数类型: ${raw}`);
    }
  }
  return { raw: raw.trim(), optional, validate };
}

function compileSchema(schema) {
  if (!isPlainObject(schema)) throw new TaskError('invalid_definition', 'params schema 必须为对象');
  const compiled = new Map();
  for (const [key, raw] of Object.entries(schema)) {
    if (!PARAM_NAME_RE.test(key)) throw new TaskError('invalid_definition', `非法参数名: ${key}`);
    compiled.set(key, parseDescriptor(raw));
  }
  return compiled;
}

function validateParams(compiled, rawParams, customValidate, ctx) {
  const params = rawParams === undefined || rawParams === null ? {} : rawParams;
  if (!isPlainObject(params)) throw new TaskError('invalid_params', '参数必须为对象');
  const rawHit = findRawCoordinatePath(params);
  if (rawHit) {
    throw new TaskError('raw_coordinates_rejected', `不接受逐块坐标/坐标列表参数: ${rawHit}`, { path: rawHit });
  }
  for (const key of Object.keys(params)) {
    if (!compiled.has(key)) {
      throw new TaskError('invalid_params', `未知参数: ${key}`, { param: key, reason: 'unknown_param' });
    }
  }
  const out = {};
  for (const [key, spec] of compiled) {
    const present = Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined;
    if (!present) {
      if (spec.optional) continue;
      throw new TaskError('invalid_params', `缺少参数: ${key}`, { param: key, reason: 'missing_param' });
    }
    if (!spec.validate(params[key])) {
      throw new TaskError('invalid_params', `参数 ${key} 不符合类型 ${spec.raw}`, { param: key, expected: spec.raw });
    }
    out[key] = params[key];
  }
  if (typeof customValidate === 'function') {
    let res;
    try {
      res = customValidate(out, ctx);
    } catch (err) {
      if (err instanceof TaskError) throw err;
      throw new TaskError('invalid_params', (err && err.message) || '参数校验失败');
    }
    if (res && typeof res.then === 'function') {
      throw new TaskError('invalid_definition', 'validate 必须为同步函数');
    }
    if (res === false) throw new TaskError('invalid_params', '参数校验未通过');
    if (typeof res === 'string' && res.trim()) throw new TaskError('invalid_params', res.trim());
  }
  return out;
}

function createRegistry() {
  const defs = new Map();
  const compiled = new Map();

  function define(input) {
    if (!isPlainObject(input)) throw new TaskError('invalid_definition', '任务定义必须为对象');
    const { name } = input;
    if (typeof name !== 'string' || !TASK_NAME_RE.test(name)) {
      throw new TaskError('invalid_definition', `非法任务名: ${String(name)}`);
    }
    if (defs.has(name)) throw new TaskError('duplicate_task', `任务重复注册: ${name}`, { name });
    if (!Number.isInteger(input.version) || input.version < 1) {
      throw new TaskError('invalid_definition', 'version 必须为正整数');
    }
    if (typeof input.title !== 'string' || !input.title.trim()) {
      throw new TaskError('invalid_definition', 'title 必须为非空字符串');
    }
    if (typeof input.run !== 'function') throw new TaskError('invalid_definition', 'run 必须为函数');
    if (input.priority === undefined || !ALLOWED_PRIORITIES.has(input.priority)) {
      throw new TaskError('invalid_definition', `priority 必须为优先级带取值: ${[...ALLOWED_PRIORITIES].join('/')}`);
    }
    const preempt = input.preempt === undefined ? 'restart-step' : input.preempt;
    if (!PREEMPT_MODES.has(preempt)) {
      throw new TaskError('invalid_definition', 'preempt 必须为 restart-step 或 restart-task');
    }
    const timeoutMs = input.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : input.timeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TaskError('invalid_definition', 'timeoutMs 必须为正数');
    }
    const requires = input.requires === undefined ? [] : input.requires;
    if (!Array.isArray(requires) || requires.some((r) => typeof r !== 'string' || !r.trim())) {
      throw new TaskError('invalid_definition', 'requires 必须为非空字符串数组');
    }
    if (input.experimental !== undefined && typeof input.experimental !== 'boolean') {
      throw new TaskError('invalid_definition', 'experimental 必须为布尔值');
    }
    if (input.validate !== undefined && typeof input.validate !== 'function') {
      throw new TaskError('invalid_definition', 'validate 必须为函数');
    }
    const paramsRaw = input.params === undefined ? {} : input.params;
    const schemaMap = compileSchema(paramsRaw);
    const def = Object.freeze({
      name,
      version: input.version,
      title: input.title.trim(),
      params: Object.freeze({ ...paramsRaw }),
      priority: input.priority,
      preempt,
      timeoutMs,
      requires: Object.freeze([...new Set(requires)]),
      experimental: Boolean(input.experimental),
      run: input.run,
      validate: input.validate || null,
    });
    defs.set(name, def);
    compiled.set(name, schemaMap);
    return def;
  }

  function get(name) {
    return defs.get(name) || null;
  }

  function has(name) {
    return defs.has(name);
  }

  function names() {
    return [...defs.keys()];
  }

  function validate(name, params, ctx) {
    const def = defs.get(name);
    if (!def) throw new TaskError('unknown_task', `未知任务: ${String(name)}`, { name });
    return validateParams(compiled.get(name), params, def.validate, ctx);
  }

  function availability(name, capabilities) {
    const def = defs.get(name);
    if (!def) return { ok: false, code: 'unknown_task', name };
    if (def.experimental) return { ok: false, code: 'task_unavailable', reason: 'experimental', name };
    const caps = toCapabilitySet(capabilities);
    const missing = def.requires.filter((r) => !caps.has(r));
    if (missing.length > 0) return { ok: false, code: 'missing_capability', missing, name };
    return { ok: true, name };
  }

  function catalog(capabilities) {
    const caps = toCapabilitySet(capabilities);
    const out = [];
    for (const def of defs.values()) {
      if (def.experimental) continue;
      if (!def.requires.every((r) => caps.has(r))) continue;
      out.push({
        name: def.name,
        title: def.title,
        version: def.version,
        params: { ...def.params },
        priority: def.priority,
        requires: [...def.requires],
        timeoutMs: def.timeoutMs,
      });
    }
    return out;
  }

  return { define, get, has, names, validate, availability, catalog };
}

module.exports = {
  createRegistry,
  validateParams,
  PRIORITY_BANDS,
  ALLOWED_PRIORITIES,
  DEFAULT_TIMEOUT_MS,
};
