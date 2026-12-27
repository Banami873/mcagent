// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-27): TypeScript → CommonJS; types stripped; ESM dirname replaced by __dirname;
// blockAt receives a plain {x,y,z} point instead of a Vec3; Blockhead's `config/build-plans/` location is kept;
// readSavedPlan() split out of loadSavedBuildPlan() so region-anchored callers can read the surveyed home
// before validating preconditions (same checks and messages).
'use strict';

const { readFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const { z } = require('zod');
const { BuildingDesignSchema } = require('./schema');
const { validateBuildingDesign } = require('./validation');
const { compileBuildingDesign } = require('./compiler');

const Point = z.object({ x: z.number().int(), y: z.number().int(), z: z.number().int() });
const SavedPlan = z.object({
  home: Point.extend({ dimension: z.string() }),
  design: BuildingDesignSchema,
  preconditions: z.array(Point.extend({ names: z.array(z.string()).min(1) })).min(1).max(1024),
});

const DEFAULT_SAVED_PLANS_DIR = resolve(__dirname, '../../config/build-plans');

/** Read and validate a saved plan file without checking its survey preconditions. */
async function readSavedPlan(name, directory = DEFAULT_SAVED_PLANS_DIR) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error('use a saved plan name containing letters, numbers and hyphens');
  const raw = await readFile(resolve(directory, `${name}.json`), 'utf8');
  if (Buffer.byteLength(raw) > 128 * 1024) throw new Error('saved plan is too large');
  return SavedPlan.parse(JSON.parse(raw));
}

/** Owner-installed, surveyed plans use the ordinary validated project runner. */
async function loadSavedBuildPlan(
  name,
  home,
  blockAt,
  directory = DEFAULT_SAVED_PLANS_DIR,
) {
  const plan = await readSavedPlan(name, directory);
  if (home === null || ['x', 'y', 'z', 'dimension'].some((key) => home[key] !== plan.home[key])) {
    throw new Error('home no longer matches the surveyed plan');
  }
  if (plan.design.anchor !== 'home') throw new Error('saved plans must use the surveyed home anchor');
  const design = validateBuildingDesign(plan.design);
  compileBuildingDesign(design, home);
  for (const cell of plan.preconditions) {
    const at = { x: home.x + cell.x, y: home.y + cell.y, z: home.z + cell.z };
    const actual = blockAt(at)?.name;
    if (actual === undefined || !cell.names.includes(actual)) throw new Error(`survey changed at ${at.x},${at.y},${at.z}: ${actual ?? 'unloaded'}`);
  }
  return { anchor: 'home', design };
}

module.exports = { DEFAULT_SAVED_PLANS_DIR, readSavedPlan, loadSavedBuildPlan };
