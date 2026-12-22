import {
  createConsoleViolationCallback,
  installNoEval
} from "./chunks/browser-chunk-DUTNBNY4.js";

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
