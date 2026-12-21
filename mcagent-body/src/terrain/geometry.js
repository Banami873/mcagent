// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; dropped owner/owner_front anchor helpers (we anchor on registered regions); logic otherwise unchanged.

function integer(value, name) {
  if (!Number.isInteger(value)) throw new Error(`${name} must be an integer`);
  return value;
}

function resolveFootprintBounds(anchor, width, length, minY = anchor.y, maxY = anchor.y) {
  integer(anchor.x, "anchor.x"); integer(anchor.y, "anchor.y"); integer(anchor.z, "anchor.z");
  integer(width, "width"); integer(length, "length"); integer(minY, "minY"); integer(maxY, "maxY");
  if (width < 1 || length < 1 || minY > maxY) throw new Error("invalid footprint dimensions");
  const minX = anchor.x - Math.ceil(width / 2);
  const minZ = anchor.z - Math.ceil(length / 2);
  return { minX, maxX: minX + width - 1, minY, maxY, minZ, maxZ: minZ + length - 1 };
}

function resolveExcavationBounds(anchor, width, length, depth) {
  integer(anchor.y, "anchor.y"); integer(depth, "depth");
  if (depth < 1) throw new Error("depth must be positive");
  return resolveFootprintBounds(anchor, width, length, anchor.y - depth, anchor.y - 1);
}

function snapCardinalYaw(yaw) {
  if (!Number.isFinite(yaw)) throw new Error("owner yaw must be finite");
  const quarterTurns = Math.round(yaw / (Math.PI / 2));
  switch (((quarterTurns % 4) + 4) % 4) {
    // Mineflayer yaw is PI - notchian yaw: 0 faces north (-Z), PI/2 west,
    // PI south, 3PI/2 east.
    case 0: return "north";
    case 1: return "west";
    case 2: return "south";
    default: return "east";
  }
}

function mineshaftSegment(anchor, direction, width, height, segment) {
  integer(segment, "segment");
  if (segment < 0) throw new Error("segment must not be negative");
  const floorY = anchor.y - segment;
  const crossStart = -Math.floor(width / 2);
  const crossEnd = crossStart + width - 1;
  if (direction === "north" || direction === "south") {
    const z = anchor.z + (direction === "south" ? segment : -segment);
    return { minX: anchor.x + crossStart, maxX: anchor.x + crossEnd, minY: floorY + 1, maxY: floorY + height, minZ: z, maxZ: z };
  }
  const x = anchor.x + (direction === "east" ? segment : -segment);
  return { minX: x, maxX: x, minY: floorY + 1, maxY: floorY + height, minZ: anchor.z + crossStart, maxZ: anchor.z + crossEnd };
}

function* deterministicSerpentine(bounds) {
  for (let y = bounds.maxY; y >= bounds.minY; y -= 1) {
    let row = 0;
    for (let z = bounds.minZ; z <= bounds.maxZ; z += 1, row += 1) {
      const reverse = row % 2 === 1;
      if (reverse) for (let x = bounds.maxX; x >= bounds.minX; x -= 1) yield { x, y, z };
      else for (let x = bounds.minX; x <= bounds.maxX; x += 1) yield { x, y, z };
    }
  }
}

function* deterministicFootprint(bounds) {
  yield* deterministicSerpentine({ ...bounds, minY: bounds.maxY, maxY: bounds.maxY });
}

const iterateSerpentine = deterministicSerpentine;

module.exports = { resolveFootprintBounds, resolveExcavationBounds, snapCardinalYaw, mineshaftSegment, deterministicSerpentine, deterministicFootprint, iterateSerpentine };
