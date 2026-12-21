// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; kept simpleStructureDesign and
// preferredPlank (src/tools/base.ts); dropped owner/current/home anchor planning and clearPlotNear because
// MC Agent anchors structures on registered regions/places and inspects the world through capabilities.
// Pyramid layers use solid cuboids (upstream uses hollow rings): a hollow ring's first block of the next
// layer has no solid neighbor and cannot be placed under the capability layer's support check.

const WOOD_TYPES = ["oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove", "cherry", "pale_oak"];

/**
 * The plank family the bot can supply most of (planks carried plus four per
 * log), so a birch-forest bot builds in birch instead of stalling on oak.
 */
function preferredPlank(bot) {
  const items = (bot && bot.inventory && typeof bot.inventory.items === "function" ? bot.inventory.items() : []) || [];
  let best = { plank: "oak_planks", supply: 0 };
  for (const wood of WOOD_TYPES) {
    const supply = items.reduce((total, item) => {
      const name = String(item && item.name || "").replace(/^minecraft:/, "");
      if (name === `${wood}_planks`) return total + item.count;
      if (name === `${wood}_log` || name === `${wood}_wood` || name === `stripped_${wood}_log`) return total + item.count * 4;
      return total;
    }, 0);
    if (supply > best.supply) best = { plank: `${wood}_planks`, supply };
  }
  return best.plank;
}

/**
 * Translate the bounded legacy shape vocabulary into the shared immutable
 * building-design representation. Each generated component is deterministic
 * and uses the same origin captured by the tool, so reconnects and repeated
 * requests produce the same project hash and operation ranges.
 */
function simpleStructureDesign(shape, width, height, length, origin, plank = "oak_planks") {
  const components = [];
  const component = (value) => { components.push(value); };
  const base = {
    name: `Simple ${shape}`,
    description: `Deterministic ${shape} built from approved ${plank.replace(/_/g, " ")}.`,
    anchor: origin,
    orientation: "north",
    scale: "small",
    palette: {
      foundation: plank, primary: plank, secondary: plank,
      frame: plank, glass: "glass", roof: plank, floor: plank,
      accent: plank, lighting: "torch", furniture: plank,
    },
    decoration: { interior: false, colorful: false, lighting: false },
  };

  if (shape === "wall") {
    component({ type: "wall", id: "simple-wall", start: { x: 0, y: 0, z: 0 }, end: { x: width - 1, y: 0, z: 0 }, height, thickness: 1, material: plank });
  } else if (shape === "pyramid") {
    for (let level = 0; level < height; level += 1) {
      component({
        type: "cuboid", id: `simple-pyramid-ring-${String(level + 1).padStart(2, "0")}`,
        width: width - level * 2, depth: length - level * 2, height: 1, mode: "solid", material: plank,
        transform: { offset: { x: level, y: level, z: level } },
      });
    }
  } else if (shape === "room" && width >= 3 && length >= 3 && height >= 2) {
    // Four walls with a real doorway gap. A solid shell whose door later
    // *replaces* a wall block cannot be finished in survival: the builder
    // would have to break its own planks inside the protected home region.
    const door = Math.floor(width / 2);
    const front = length - 1;
    component({ type: "wall", id: "simple-wall-back", start: { x: 0, y: 0, z: 0 }, end: { x: width - 1, y: 0, z: 0 }, height, thickness: 1, material: plank });
    component({ type: "wall", id: "simple-wall-left", start: { x: 0, y: 0, z: 1 }, end: { x: 0, y: 0, z: front - 1 }, height, thickness: 1, material: plank });
    component({ type: "wall", id: "simple-wall-right", start: { x: width - 1, y: 0, z: 1 }, end: { x: width - 1, y: 0, z: front - 1 }, height, thickness: 1, material: plank });
    component({ type: "wall", id: "simple-wall-front-a", start: { x: 0, y: 0, z: front }, end: { x: door - 1, y: 0, z: front }, height, thickness: 1, material: plank });
    component({ type: "wall", id: "simple-wall-front-b", start: { x: door + 1, y: 0, z: front }, end: { x: width - 1, y: 0, z: front }, height, thickness: 1, material: plank });
    if (height > 2) {
      component({ type: "wall", id: "simple-wall-lintel", start: { x: door, y: 0, z: front }, end: { x: door, y: 0, z: front }, height: height - 2, thickness: 1, material: plank, transform: { offset: { x: 0, y: 2, z: 0 } } });
    }
    component({ type: "cuboid", id: "simple-roof", width, depth: length, height: 1, mode: "solid", material: plank, transform: { offset: { x: 0, y: height, z: 0 } } });
    component({ type: "door", id: "simple-door", width: 1, height: 2, transform: { offset: { x: door, y: 0, z: front } } });
  } else {
    component({ type: "cuboid", id: "simple-shell", width, depth: length, height, mode: "hollow", material: plank });
    component({ type: "cuboid", id: "simple-roof", width, depth: length, height: 1, mode: "solid", material: plank, transform: { offset: { x: 0, y: height, z: 0 } } });
  }

  return { ...base, components };
}

module.exports = { WOOD_TYPES, preferredPlank, simpleStructureDesign };
