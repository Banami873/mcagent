'use strict';

const { normalizeScope } = require('../../capabilities');
const { INVENTORY_SLOTS, usedInventorySlots } = require('./common');

function registerInventoryUnload(registry) {
  return registry.define({
    name: 'inventory.unload',
    version: 1,
    title: '整理背包/清出空位',
    params: {},
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 60000,
    requires: ['inventory', 'toss'],
    async run(ctx) {
      const scope = normalizeScope(ctx.scope);
      const beforeObs = await ctx.observe();
      const before = usedInventorySlots(beforeObs.inventory);
      if (before < INVENTORY_SLOTS) {
        return { status: 'succeeded', data: { needed: false, slots_before: before, slots_after: before } };
      }
      if (!scope.allowDiscard || !scope.discardItems || scope.discardItems.size === 0) {
        return {
          status: 'blocked',
          reason: 'no_authorized_unload',
          data: { slots_before: before },
        };
      }

      const discarded = [];
      let after = before;
      for (const name of scope.discardItems) {
        if (after < INVENTORY_SLOTS) break;
        const current = await ctx.observe();
        const stacks = (current.inventory && Array.isArray(current.inventory.items)
          ? current.inventory.items
          : []).filter((it) => (
          it && it.name === name
          && (typeof it.slot !== 'number' || (it.slot >= 9 && it.slot <= 44))
          && Number(it.count) > 0
        ));
        for (const stack of stacks) {
          const count = Number(stack.count);
          await ctx.act('toss', { item: name, count });
          discarded.push({ item: name, count });
          const next = await ctx.observe();
          after = usedInventorySlots(next.inventory);
          if (after < INVENTORY_SLOTS) break;
        }
      }
      if (after >= INVENTORY_SLOTS) {
        return {
          status: 'blocked',
          reason: 'unload_insufficient',
          data: { slots_before: before, slots_after: after, discarded },
        };
      }
      ctx.progress({
        step: 'unloaded',
        slots_before: before,
        slots_after: after,
        discarded: discarded.length,
      });
      return {
        status: 'succeeded',
        data: { needed: true, slots_before: before, slots_after: after, discarded },
      };
    },
  });
}

module.exports = { registerInventoryUnload };
