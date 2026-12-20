'use strict';

const { normalizeScope } = require('../../capabilities');
const { finishMove } = require('./common');

function registerMoveTo(registry) {
  return registry.define({
    name: 'move.to',
    version: 1,
    title: '去已登记地点',
    params: { place: 'place_id' },
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 180000,
    requires: ['move'],
    async run(ctx, params) {
      const scope = normalizeScope(ctx.scope);
      const place = (scope.places || []).find((p) => p.id === params.place);
      if (!place) {
        return {
          status: 'blocked',
          reason: 'place_not_authorized',
          data: { place: params.place },
        };
      }
      const target = { x: place.x, y: place.y, z: place.z };
      const moved = await ctx.act('move', {
        x: place.x,
        y: place.y,
        z: place.z,
        range: place.range,
      });
      return finishMove(ctx, {
        target,
        range: place.range,
        data: { place: place.id },
      }, moved);
    },
  });
}

module.exports = { registerMoveTo };
