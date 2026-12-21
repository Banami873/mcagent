// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; kept flatten preflight/planning
// (preflightSurface/preflightCells/flattenPlans) and block error mapping; dropped travel/mutation/pose helpers
// because the task executes every write through the capability layer and passes a read-only block view.
// Flatten bounds are clamped to the authorized region, so support must be observed inside bounds (no y-1 probe).

const { classifyObservedBlock } = require("./classification");

const MAX_FLATTEN_CUT = 16;
const MAX_FLATTEN_FILL = 16;
const FILL_PREFERENCE = ["dirt", "cobblestone", "stone", "netherrack"];

function blockError(name) {
  return String(name || "").replace(/^minecraft:/, "").includes("lava") ? "LAVA_HAZARD" : "WATER_HAZARD";
}

function stateErrorCode(state, name) {
  if (state === "fluid") return blockError(name);
  if (state === "falling") return "FALLING_BLOCKS_UNSTABLE";
  if (state === "unobserved") return "WORLD_NOT_OBSERVED";
  if (state === "protectedFixture") return "PROTECTED_FIXTURE";
  return "UNBREAKABLE_BLOCK";
}

function blockAt(view, x, y, z) {
  return view.blockAt({ x, y, z });
}

function preflightCells(view, bounds, fromY) {
  for (let y = fromY; y <= bounds.maxY; y += 1) for (let z = bounds.minZ; z <= bounds.maxZ; z += 1) for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
    const block = blockAt(view, x, y, z);
    const state = classifyObservedBlock(block);
    if (state === "unobserved") return { ok: false, status: "blocked", errorCode: "WORLD_NOT_OBSERVED", message: `terrain cell (${x}, ${y}, ${z}) is not loaded yet`, retryable: true };
    if (state === "fluid" && blockError(block?.name) === "LAVA_HAZARD") return { ok: false, status: "blocked", errorCode: "LAVA_HAZARD", message: `terrain cell (${x}, ${y}, ${z}) contains lava`, retryable: false };
    if (state === "protectedFixture" && y >= bounds.minY) return { ok: false, status: "blocked", errorCode: "PROTECTED_FIXTURE", message: `protected fixture at (${x}, ${y}, ${z})`, retryable: false };
    if (state === "unbreakable" && y >= bounds.minY) return { ok: false, status: "blocked", errorCode: "UNBREAKABLE_BLOCK", message: `unbreakable block at (${x}, ${y}, ${z})`, retryable: false };
  }
  return { ok: true, status: "completed" };
}

function preflightSurface(view, bounds, walkingY) {
  if (!Number.isInteger(walkingY) || walkingY < bounds.minY || walkingY > bounds.maxY) {
    return { ok: false, status: "blocked", errorCode: "UNSAFE_GEOMETRY", message: "walking plane is outside the authorized terrain bounds", retryable: false };
  }
  if (walkingY - 1 < bounds.minY) {
    return { ok: false, status: "blocked", errorCode: "UNSAFE_GEOMETRY", message: "walking plane needs a support layer inside the authorized bounds", retryable: false };
  }
  if (walkingY + 2 > bounds.maxY) {
    return { ok: false, status: "blocked", errorCode: "UNSAFE_GEOMETRY", message: "walking plane needs two blocks of headroom inside the authorized bounds", retryable: false };
  }
  return preflightCells(view, bounds, bounds.minY);
}

function flattenPlans(view, bounds, walkingY) {
  const plans = [];
  for (let z = bounds.minZ; z <= bounds.maxZ; z += 1) for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
    const cut = [];
    for (let y = bounds.maxY; y >= walkingY; y -= 1) {
      const block = blockAt(view, x, y, z);
      const state = classifyObservedBlock(block);
      if (state === "solid") cut.push({ x, y, z });
      else if (state !== "passable") return { ok: false, status: "blocked", errorCode: stateErrorCode(state, block?.name), message: `cannot cut column (${x}, ${z}) safely`, retryable: false };
    }
    const fill = [];
    let foundSupport = false;
    for (let y = walkingY - 1; y >= bounds.minY; y -= 1) {
      const block = blockAt(view, x, y, z);
      const state = classifyObservedBlock(block);
      if (state === "solid") { foundSupport = true; break; }
      if (state !== "passable") return { ok: false, status: "blocked", errorCode: stateErrorCode(state, block?.name), message: `cannot fill column (${x}, ${z}) safely`, retryable: false };
      fill.push({ x, y, z });
    }
    if (!foundSupport) return { ok: false, status: "blocked", errorCode: "UNSAFE_GEOMETRY", message: `column (${x}, ${z}) has no observed solid support`, retryable: false };
    if (cut.length > MAX_FLATTEN_CUT) return { ok: false, status: "blocked", errorCode: "UNSAFE_GEOMETRY", message: `column (${x}, ${z}) exceeds the maximum cut`, retryable: false };
    if (fill.length > MAX_FLATTEN_FILL) return { ok: false, status: "blocked", errorCode: "UNSAFE_GEOMETRY", message: `column (${x}, ${z}) exceeds the maximum fill`, retryable: false };
    plans.push({ x, z, walkingY, cut, fill: fill.reverse() });
  }
  return { ok: true, status: "completed", data: plans };
}

module.exports = { MAX_FLATTEN_CUT, MAX_FLATTEN_FILL, FILL_PREFERENCE, blockError, stateErrorCode, preflightCells, preflightSurface, flattenPlans };
