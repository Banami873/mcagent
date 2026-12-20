'use strict';

const { TaskError } = require('./errors');
const { createRegistry, PRIORITY_BANDS, ALLOWED_PRIORITIES, DEFAULT_TIMEOUT_MS } = require('./registry');
const { createKernel, normalizeTaskResult } = require('./kernel');
const { runLoop, createGuard, normalizeSignature, abortResult, RESULT_STATUSES } = require('./loop');

module.exports = {
  TaskError,
  createRegistry,
  createKernel,
  normalizeTaskResult,
  runLoop,
  createGuard,
  normalizeSignature,
  abortResult,
  RESULT_STATUSES,
  PRIORITY_BANDS,
  ALLOWED_PRIORITIES,
  DEFAULT_TIMEOUT_MS,
};
