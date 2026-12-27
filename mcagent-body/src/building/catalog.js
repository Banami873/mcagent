'use strict';

// 可建造蓝图目录：Blockhead 的 8 个地标模板、5 种村庄小屋，以及 config/build-plans 下的勘测计划文件名。
// 只读目录，不编译、不访问世界；供 /tasks/catalog 与插件把可选项告诉模型。

const { readdir } = require('node:fs/promises');
const { basename } = require('node:path');
const { LANDMARK_TEMPLATES } = require('./templates');
const { VILLAGE_ORDER } = require('./village');
const { DEFAULT_SAVED_PLANS_DIR } = require('./saved-plan');

const PLAN_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const VILLAGE_KINDS = Object.freeze([...new Set(VILLAGE_ORDER)]);

async function listBlueprints(options = {}) {
  const plansDir = options.plansDir || DEFAULT_SAVED_PLANS_DIR;
  let plans = [];
  try {
    const entries = await readdir(plansDir, { withFileTypes: true });
    plans = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => basename(entry.name, '.json'))
      .filter((name) => PLAN_NAME_RE.test(name))
      .sort();
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  return {
    templates: [...LANDMARK_TEMPLATES],
    villages: [...VILLAGE_KINDS],
    plans,
  };
}

module.exports = { VILLAGE_KINDS, PLAN_NAME_RE, listBlueprints };
