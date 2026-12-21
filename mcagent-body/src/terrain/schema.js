// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; normalizeDimension imported from local dimension.js; logic unchanged.

const { createHash } = require("node:crypto");
const { z } = require("zod");
const { normalizeDimension } = require("./dimension");

const TerrainAnchorSchema = z.enum(["owner", "owner_front", "current", "home"]);

const ClearAreaSpecSchema = z.object({
  kind: z.literal("clear"),
  anchor: TerrainAnchorSchema.default("owner"),
  width: z.number().int().min(1).max(32),
  length: z.number().int().min(1).max(32),
  height: z.number().int().min(1).max(16),
});

const FlattenAreaSpecSchema = z.object({
  kind: z.literal("flatten"),
  anchor: TerrainAnchorSchema.default("owner"),
  width: z.number().int().min(1).max(32),
  length: z.number().int().min(1).max(32),
});

const ExcavateVolumeSpecSchema = z.object({
  kind: z.literal("excavate"),
  anchor: TerrainAnchorSchema.default("owner"),
  width: z.number().int().min(1).max(32),
  length: z.number().int().min(1).max(32),
  depth: z.number().int().min(1).max(32),
}).refine((value) => value.width * value.length * value.depth <= 8192, {
  message: "excavation volume must not exceed 8192 blocks",
  path: ["depth"],
});

const MineshaftSpecSchema = z.object({
  kind: z.literal("mineshaft"),
  anchor: TerrainAnchorSchema.default("owner_front"),
  width: z.union([z.literal(1), z.literal(2)]),
  height: z.union([z.literal(2), z.literal(3)]),
  targetY: z.number().int().optional(),
  depth: z.number().int().min(1).optional(),
  direction: z.enum(["north", "south", "east", "west"]).optional(),
}).superRefine((value, context) => {
  if ((value.targetY === undefined) === (value.depth === undefined)) {
    context.addIssue({ code: "custom", message: "mineshaft requires exactly one of targetY or depth", path: ["targetY"] });
  }
});

// A plain union is intentional: excavation and mineshaft use cross-field
// refinements, which Zod represents as ZodEffects and therefore cannot be
// members of z.discriminatedUnion in Zod 3.
const TerrainSpecSchema = z.union([
  ClearAreaSpecSchema,
  FlattenAreaSpecSchema,
  ExcavateVolumeSpecSchema,
  MineshaftSpecSchema,
]);

function assertInteger(value, name) {
  if (!Number.isInteger(value)) throw new Error(`${name} must be an integer`);
}

function assertBlockBounds(bounds) {
  for (const [name, value] of Object.entries(bounds)) assertInteger(value, `bounds.${name}`);
  if (bounds.minX > bounds.maxX || bounds.minY > bounds.maxY || bounds.minZ > bounds.maxZ) {
    throw new Error("block bounds must have min values no greater than max values");
  }
  return { ...bounds };
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, canonicalize(entry)]));
  }
  return value;
}

function canonicalTerrainPlanInput(input) {
  if (input.world.trim() === "") throw new Error("world must be non-empty");
  if (input.dimension.trim() === "") throw new Error("dimension must be non-empty");
  if (normalizeDimension(input.anchor.dimension) !== normalizeDimension(input.dimension)) {
    throw new Error("anchor dimension must match plan dimension");
  }
  const normalized = {
    planVersion: 1,
    world: input.world,
    dimension: normalizeDimension(input.dimension),
    anchor: { x: input.anchor.x, y: input.anchor.y, z: input.anchor.z, dimension: normalizeDimension(input.anchor.dimension) },
    bounds: assertBlockBounds(input.bounds),
    specification: TerrainSpecSchema.parse(input.specification),
  };
  return JSON.stringify(canonicalize(normalized));
}

function terrainGeometryHash(input) {
  return createHash("sha256").update(canonicalTerrainPlanInput(input), "utf8").digest("hex");
}

function createFrozenTerrainPlan(input) {
  const specification = TerrainSpecSchema.parse(input.specification);
  const dimension = normalizeDimension(input.dimension);
  const anchor = { x: input.anchor.x, y: input.anchor.y, z: input.anchor.z, dimension: normalizeDimension(input.anchor.dimension) };
  const normalizedInput = { ...input, dimension, anchor, specification, bounds: assertBlockBounds(input.bounds) };
  return { ...normalizedInput, planVersion: 1, geometryHash: terrainGeometryHash(normalizedInput) };
}

module.exports = { ClearAreaSpecSchema, FlattenAreaSpecSchema, ExcavateVolumeSpecSchema, MineshaftSpecSchema, TerrainSpecSchema, assertBlockBounds, canonicalTerrainPlanInput, terrainGeometryHash, createFrozenTerrainPlan };
