"use strict";
const { installNoEval, createConsoleViolationCallback } = require("./index.cjs");
const handle = installNoEval({
  auditMode: true,
  onViolation: createConsoleViolationCallback(),
});
module.exports = { handle, default: handle };
