/**
 * Prototype-pollution hardening (`protoPollution`: `"allow" | "seal" | "strict"`).
 *
 * Pure JavaScript with zero Node-only imports (works identically in Node.js,
 * Bun, Deno, and browsers).
 *
 * - `"allow"`: leaves `Object.prototype` untouched.
 * - `"seal"` (default): calls captured `Object.seal(Object.prototype)` in
 *   enforcing mode — native V8 C++ speed (`1.00x`), zero override mistake, and
 *   blocks all new properties and deletions on `Object.prototype`.
 * - `"strict"`: wraps `Object.prototype.__proto__` setter and installs
 *   override-mistake-safe accessors on core `Object.prototype` methods before
 *   sealing `Object.prototype`.
 */

import {
  createNullProtoAccessorDescriptor,
  createNullProtoDataDescriptor,
  EMPTY_ARGS,
  isObjectLike,
  nativeDefineProperty,
  nativeGetOwnPropertyDescriptor,
  nativeObjectFreeze,
  nativeObjectHasOwn,
  nativeObjectProto,
  nativeObjectSeal,
  nativeReflectApply,
  type StackBoundaryFn,
} from "./primordials.js";
import {
  type NoEvalProtoPollutionMode,
  type NoEvalViolation,
  NoEvalViolationError,
} from "./types.js";

const STRICT_CORE_METHODS: readonly string[] = nativeObjectFreeze([
  "constructor",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
]);

export interface ProtoPollutionGuardContext {
  readonly mode: NoEvalProtoPollutionMode;
  readonly hardLock: boolean;
  readonly excluded: boolean;
  readonly shouldBlock: (boundaryFn?: StackBoundaryFn) => boolean;
  readonly shouldAudit: (boundaryFn?: StackBoundaryFn) => boolean;
  readonly recordViolation: (
    path: string,
    message: string,
    boundaryFn: StackBoundaryFn | undefined,
    mode: "block" | "audit",
  ) => NoEvalViolation;
  readonly recordFailure: (path: string) => void;
}

export function installProtoPollutionGuard(
  ctx: ProtoPollutionGuardContext,
): void {
  if (ctx.mode === "allow" || ctx.excluded) {
    return;
  }

  if (ctx.mode === "seal") {
    if (ctx.hardLock) {
      try {
        nativeObjectSeal(nativeObjectProto);
      } catch {
        ctx.recordFailure("Object.prototype");
      }
    }
    return;
  }

  // mode === "strict"
  // 1. Wrap Object.prototype.__proto__ setter (preserve fast native getter)
  const origProtoDesc = nativeGetOwnPropertyDescriptor(
    nativeObjectProto,
    "__proto__",
  );
  if (origProtoDesc !== undefined) {
    if (!origProtoDesc.configurable) {
      ctx.recordFailure("Object.prototype.__proto__");
    } else if (
      typeof origProtoDesc.get === "function" &&
      typeof origProtoDesc.set === "function"
    ) {
      const origProtoGet = origProtoDesc.get as (this: unknown) => unknown;
      const origProtoSet = origProtoDesc.set as (
        this: unknown,
        v: unknown,
      ) => void;
      const protoGet = function noEvalProtoGet(this: unknown): unknown {
        return nativeReflectApply(origProtoGet, this, EMPTY_ARGS);
      };
      const protoSet = function noEvalProtoSet(
        this: unknown,
        value: unknown,
      ): void {
        if (ctx.shouldBlock(protoSet as StackBoundaryFn)) {
          const message =
            "Attempted prototype mutation via Object.prototype.__proto__ setter";
          const violation = ctx.recordViolation(
            "Object.prototype.__proto__",
            message,
            protoSet as StackBoundaryFn,
            "block",
          );
          throw new NoEvalViolationError(message, violation);
        }
        if (ctx.shouldAudit(protoSet as StackBoundaryFn)) {
          ctx.recordViolation(
            "Object.prototype.__proto__",
            "Attempted prototype mutation via Object.prototype.__proto__ setter (audit mode)",
            protoSet as StackBoundaryFn,
            "audit",
          );
        }
        nativeReflectApply(origProtoSet, this, [value]);
      };
      try {
        nativeDefineProperty(
          nativeObjectProto,
          "__proto__",
          createNullProtoAccessorDescriptor(
            protoGet,
            protoSet,
            Boolean(origProtoDesc.enumerable),
            !ctx.hardLock,
          ),
        );
      } catch {
        ctx.recordFailure("Object.prototype.__proto__");
      }
    }
  }

  // 2. Override-mistake-safe accessors on core Object.prototype methods
  for (let i = 0; i < STRICT_CORE_METHODS.length; i++) {
    const key = STRICT_CORE_METHODS[i];
    const propPath = `Object.prototype.${key}`;
    const origDesc = nativeGetOwnPropertyDescriptor(nativeObjectProto, key);
    if (origDesc === undefined) {
      continue;
    }
    if (!origDesc.configurable) {
      ctx.recordFailure(propPath);
      continue;
    }
    if (!nativeObjectHasOwn(origDesc, "value")) {
      continue;
    }
    let currentValue: unknown = origDesc.value;
    const propGet = function noEvalObjectProtoGet(): unknown {
      return currentValue;
    };
    const propSet = function noEvalObjectProtoSet(
      this: unknown,
      value: unknown,
    ): void {
      if (this === nativeObjectProto) {
        if (ctx.shouldBlock(propSet as StackBoundaryFn)) {
          const message = `${propPath} modification is blocked by no-eval`;
          const violation = ctx.recordViolation(
            propPath,
            message,
            propSet as StackBoundaryFn,
            "block",
          );
          throw new NoEvalViolationError(message, violation);
        }
        if (ctx.shouldAudit(propSet as StackBoundaryFn)) {
          ctx.recordViolation(
            propPath,
            `${propPath} modification attempted (audit mode)`,
            propSet as StackBoundaryFn,
            "audit",
          );
        }
        currentValue = value;
        return;
      }
      // Subclass / ordinary instance assignment: define own data property to
      // avoid the ECMAScript override mistake.
      if (isObjectLike(this)) {
        nativeDefineProperty(
          this,
          key,
          createNullProtoDataDescriptor(value, true, true, true),
        );
      }
    };
    try {
      nativeDefineProperty(
        nativeObjectProto,
        key,
        createNullProtoAccessorDescriptor(
          propGet,
          propSet,
          false,
          !ctx.hardLock,
        ),
      );
    } catch {
      ctx.recordFailure(propPath);
    }
  }

  // 3. Seal Object.prototype after installing accessors in enforcing mode
  if (ctx.hardLock) {
    try {
      nativeObjectSeal(nativeObjectProto);
    } catch {
      ctx.recordFailure("Object.prototype");
    }
  }
}
