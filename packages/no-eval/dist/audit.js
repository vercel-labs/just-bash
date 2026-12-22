import {
  createConsoleViolationCallback,
  installNoEval
} from "./chunks/chunk-E77JY3HA.js";

// src/audit.ts
var handle = installNoEval({
  auditMode: true,
  onViolation: createConsoleViolationCallback()
});
var audit_default = handle;
export {
  audit_default as default,
  handle
};
