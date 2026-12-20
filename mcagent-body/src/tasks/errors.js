'use strict';

class TaskError extends Error {
  constructor(code, message, detail) {
    super(message || code);
    this.name = 'TaskError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

module.exports = { TaskError };
