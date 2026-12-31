'use strict';

// Ported from Blockhead (MIT): src/memory/storage.ts
// Repo: https://github.com/hollowc2/Blockhead
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey
// Changes: SQLite (better-sqlite3) replaced by a JSON file store so no new
// dependency is added; world_id is dropped because this sidecar serves one
// server, keyed by dimension + position instead; added recordSeen() for
// passive updates from container operations. Semantics of register (idempotent
// upsert), list/listByCategory, remove and rememberContents are unchanged.

const fs = require('node:fs');
const path = require('node:path');

const STORAGE_CATEGORIES = Object.freeze([
  'general',
  'food',
  'wood',
  'stone',
  'ores',
  'valuables',
  'equipment',
  'mob_drops',
  'misc',
]);

const STORAGE_PROTECTED = 1;
const DEFAULT_DIMENSION = 'minecraft:overworld';

function normalizeDimension(dimension) {
  const value = String(dimension || '').trim();
  return value || DEFAULT_DIMENSION;
}

function normalizeCategory(category) {
  return STORAGE_CATEGORIES.includes(category) ? category : 'general';
}

function normalizeContents(contents) {
  const out = {};
  if (!contents || typeof contents !== 'object') return out;
  for (const [rawName, rawCount] of Object.entries(contents)) {
    const name = String(rawName || '').replace(/^minecraft:/, '').trim();
    const count = Number(rawCount);
    if (!name || !Number.isFinite(count) || count <= 0) continue;
    out[name] = (out[name] || 0) + Math.floor(count);
  }
  return out;
}

class StorageLedger {
  constructor(options = {}) {
    this.filePath = options.filePath || null;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.nextId = 1;
    this.items = [];
    this.load();
  }

  load() {
    if (!this.filePath) return;
    let raw;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if (err && err.code !== 'ENOENT') this.log(`storage ledger read failed: ${err.message}`);
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed && parsed.items) ? parsed.items : [];
      this.items = items
        .filter((it) => it && typeof it === 'object'
          && Number.isFinite(Number(it.x)) && Number.isFinite(Number(it.y)) && Number.isFinite(Number(it.z)))
        .map((it) => ({
          id: Number(it.id) || 0,
          dimension: normalizeDimension(it.dimension),
          category: normalizeCategory(it.category),
          label: it.label === undefined || it.label === null ? null : String(it.label),
          x: Math.floor(Number(it.x)),
          y: Math.floor(Number(it.y)),
          z: Math.floor(Number(it.z)),
          protected: it.protected === undefined ? STORAGE_PROTECTED : Number(it.protected) || 0,
          lastSeenAt: it.lastSeenAt === undefined ? null : it.lastSeenAt,
          ...(it.lastContents && typeof it.lastContents === 'object'
            ? { lastContents: normalizeContents(it.lastContents) }
            : {}),
        }));
      const maxId = this.items.reduce((max, it) => Math.max(max, it.id), 0);
      this.nextId = Math.max(Number(parsed && parsed.nextId) || 0, maxId + 1, 1);
    } catch (err) {
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.filePath, backup);
        this.log(`storage ledger corrupt, moved to ${backup}`);
      } catch (_) {
        this.log(`storage ledger corrupt: ${err.message}`);
      }
      this.items = [];
      this.nextId = 1;
    }
  }

  save() {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, nextId: this.nextId, items: this.items }, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      this.log(`storage ledger write failed: ${err.message}`);
    }
  }

  findAt(dimension, x, y, z) {
    const dim = normalizeDimension(dimension);
    return this.items.find((it) => it.dimension === dim
      && it.x === Math.floor(x) && it.y === Math.floor(y) && it.z === Math.floor(z)) || null;
  }

  register(input = {}) {
    const dimension = normalizeDimension(input.dimension);
    const x = Math.floor(Number(input.x));
    const y = Math.floor(Number(input.y));
    const z = Math.floor(Number(input.z));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error('storage ledger register needs numeric x/y/z');
    }
    const timestamp = new Date().toISOString();
    const existing = this.findAt(dimension, x, y, z);
    if (existing) {
      if (input.category !== undefined) existing.category = normalizeCategory(input.category);
      if (input.label !== undefined) existing.label = input.label === null ? null : String(input.label);
      existing.lastSeenAt = timestamp;
      this.save();
      return { ...existing };
    }
    const entry = {
      id: this.nextId,
      dimension,
      category: normalizeCategory(input.category),
      label: input.label === undefined || input.label === null ? null : String(input.label),
      x,
      y,
      z,
      protected: STORAGE_PROTECTED,
      lastSeenAt: timestamp,
    };
    this.nextId += 1;
    this.items.push(entry);
    this.save();
    return { ...entry };
  }

  list() {
    return this.items.slice().sort((a, b) => b.id - a.id).map((it) => ({ ...it }));
  }

  listByCategory(category) {
    const wanted = normalizeCategory(category);
    return this.list().filter((it) => it.category === wanted);
  }

  remove(id) {
    const index = this.items.findIndex((it) => it.id === id);
    if (index < 0) return false;
    this.items.splice(index, 1);
    this.save();
    return true;
  }

  rememberContents(id, contents) {
    const entry = this.items.find((it) => it.id === id);
    if (!entry) return false;
    entry.lastContents = normalizeContents(contents);
    entry.lastSeenAt = new Date().toISOString();
    this.save();
    return true;
  }

  recordSeen(input = {}) {
    const entry = this.register({
      dimension: input.dimension,
      x: input.x,
      y: input.y,
      z: input.z,
      category: input.category,
      label: input.label,
    });
    this.rememberContents(entry.id, input.contents || {});
    return this.items.find((it) => it.id === entry.id);
  }
}

module.exports = {
  StorageLedger,
  STORAGE_CATEGORIES,
  normalizeDimension,
  normalizeCategory,
  normalizeContents,
};
