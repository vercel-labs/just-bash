/**
 * Lean set of module-load captured intrinsics and null-prototype descriptor /
 * Proxy handler helpers. Zero Node-only imports.
 */

export type StackBoundaryFn = (...args: never[]) => unknown;

export const nativeObjectCreate: typeof Object.create = Object.create;
export const nativeObjectFreeze: typeof Object.freeze = Object.freeze;
export const nativeObjectSeal: typeof Object.seal = Object.seal;
export const nativeObjectIsExtensible: typeof Object.isExtensible =
  Object.isExtensible;
export const nativeDefineProperty: typeof Object.defineProperty =
  Object.defineProperty;
export const nativeGetOwnPropertyDescriptor: typeof Object.getOwnPropertyDescriptor =
  Object.getOwnPropertyDescriptor;
export const nativeGetOwnPropertySymbols: typeof Object.getOwnPropertySymbols =
  Object.getOwnPropertySymbols;
export const nativeGetPrototypeOf: typeof Object.getPrototypeOf =
  Object.getPrototypeOf;
export const nativeObjectProto: typeof Object.prototype = Object.prototype;
export const nativeFunctionProto: typeof Function.prototype =
  Function.prototype;

export const nativeReflectApply: typeof Reflect.apply = Reflect.apply;
export const nativeReflectConstruct: typeof Reflect.construct =
  Reflect.construct;
export const nativeReflectGet: typeof Reflect.get = Reflect.get;
export const nativeReflectOwnKeys: typeof Reflect.ownKeys = Reflect.ownKeys;

const nativeHasOwnProp = Object.prototype.hasOwnProperty;
export const nativeObjectHasOwn: (obj: object, prop: PropertyKey) => boolean =
  typeof Object.hasOwn === "function"
    ? Object.hasOwn
    : (obj, prop) => nativeReflectApply(nativeHasOwnProp, obj, [prop]);

export const nativeProxy: ProxyConstructor = Proxy;
export const nativeError: ErrorConstructor = Error;
export const nativeTypeError: TypeErrorConstructor = TypeError;
export const nativeCaptureStackTrace:
  | ((targetObject: object, constructorOpt?: StackBoundaryFn) => void)
  | undefined =
  typeof (
    Error as ErrorConstructor & {
      captureStackTrace?: (
        targetObject: object,
        constructorOpt?: StackBoundaryFn,
      ) => void;
    }
  ).captureStackTrace === "function"
    ? (
        Error as ErrorConstructor & {
          captureStackTrace: (
            targetObject: object,
            constructorOpt?: StackBoundaryFn,
          ) => void;
        }
      ).captureStackTrace
    : undefined;

export const NativeArray: ArrayConstructor = Array;
export const nativeArrayIsArray: typeof Array.isArray = Array.isArray;
export const NativeSet: SetConstructor = Set;
export const nativeSetAdd: typeof Set.prototype.add = Set.prototype.add;
export const nativeSetHas: typeof Set.prototype.has = Set.prototype.has;
export const nativeSetValues: typeof Set.prototype.values =
  Set.prototype.values;
export const nativeSetIterNext: () => IteratorResult<unknown, unknown> =
  new NativeSet().values().next;

export const NativeWeakMap: WeakMapConstructor = WeakMap;
export const nativeWeakMapGet: typeof WeakMap.prototype.get =
  WeakMap.prototype.get;
export const nativeWeakMapSet: typeof WeakMap.prototype.set =
  WeakMap.prototype.set;

export const NativeWeakSet: WeakSetConstructor = WeakSet;
export const nativeWeakSetAdd: typeof WeakSet.prototype.add =
  WeakSet.prototype.add;
export const nativeWeakSetHas: typeof WeakSet.prototype.has =
  WeakSet.prototype.has;

// biome-ignore lint/style/noRestrictedGlobals: standalone zero-dependency package captures RegExp intrinsics
export type NativeRegExpLike = RegExp;
// biome-ignore lint/style/noRestrictedGlobals: standalone zero-dependency package captures RegExp intrinsics
export const NativeRegExp: RegExpConstructor = RegExp;
// biome-ignore lint/style/noRestrictedGlobals: standalone zero-dependency package captures RegExp intrinsics
export const nativeRegExpExec: typeof RegExp.prototype.exec =
  // biome-ignore lint/style/noRestrictedGlobals: standalone zero-dependency package captures RegExp intrinsics
  RegExp.prototype.exec;
export const nativeRegExpSourceGet:
  | ((this: NativeRegExpLike) => string)
  | undefined = nativeGetOwnPropertyDescriptor(
  // biome-ignore lint/style/noRestrictedGlobals: standalone zero-dependency package captures RegExp intrinsics
  RegExp.prototype,
  "source",
)?.get as ((this: NativeRegExpLike) => string) | undefined;
export const nativeRegExpFlagsGet:
  | ((this: NativeRegExpLike) => string)
  | undefined = nativeGetOwnPropertyDescriptor(
  // biome-ignore lint/style/noRestrictedGlobals: standalone zero-dependency package captures RegExp intrinsics
  RegExp.prototype,
  "flags",
)?.get as ((this: NativeRegExpLike) => string) | undefined;

export const NativePromise: PromiseConstructor = Promise;
export const nativePromiseThen: typeof Promise.prototype.then =
  Promise.prototype.then;
export const NativeDate: DateConstructor = Date;
export const nativeDateNow: typeof Date.now = Date.now;
export const nativeDateToISOString: typeof Date.prototype.toISOString =
  Date.prototype.toISOString;
export const nativeNumberIsFinite: typeof Number.isFinite = Number.isFinite;
export const nativeJsonStringify: typeof JSON.stringify = JSON.stringify;

export const nativeConsole: Console | undefined =
  typeof console !== "undefined" ? console : undefined;
export const nativeConsoleError: ((...args: unknown[]) => void) | undefined =
  typeof nativeConsole?.error === "function" ? nativeConsole.error : undefined;

const nativePerformance =
  typeof performance !== "undefined" ? performance : undefined;
export const nativePerformanceTimeOrigin: number | undefined =
  nativePerformance?.timeOrigin;
export const nativePerformanceNow: (() => number) | undefined =
  typeof nativePerformance?.now === "function"
    ? nativePerformance.now.bind(nativePerformance)
    : undefined;

export const nativeString: StringConstructor = String;
export const nativeStringCharCodeAt: typeof String.prototype.charCodeAt =
  String.prototype.charCodeAt;
export const nativeStringIndexOf: typeof String.prototype.indexOf =
  String.prototype.indexOf;
export const nativeStringLastIndexOf: typeof String.prototype.lastIndexOf =
  String.prototype.lastIndexOf;
export const nativeStringSlice: typeof String.prototype.slice =
  String.prototype.slice;
export const nativeStringTrim: typeof String.prototype.trim =
  String.prototype.trim;
export const nativeStringStartsWith: typeof String.prototype.startsWith =
  String.prototype.startsWith;
export const nativeStringEndsWith: typeof String.prototype.endsWith =
  String.prototype.endsWith;
export const nativeStringToLowerCase: typeof String.prototype.toLowerCase =
  String.prototype.toLowerCase;
export const nativeStringFromCharCode: typeof String.fromCharCode =
  String.fromCharCode;
export const nativeDecodeURIComponent: typeof decodeURIComponent =
  decodeURIComponent;
export const NativeURL: typeof URL | undefined =
  typeof URL === "function" ? URL : undefined;
export const nativeUrlHrefGet: ((this: URL) => string) | undefined =
  NativeURL !== undefined
    ? (nativeGetOwnPropertyDescriptor(NativeURL.prototype, "href")?.get as
        | ((this: URL) => string)
        | undefined)
    : undefined;

export const EMPTY_ARGS: readonly unknown[] = nativeObjectFreeze([]);

export function isObjectLike(value: unknown): value is object {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  );
}

export function safeHasOwn(obj: unknown, prop: PropertyKey): boolean {
  return isObjectLike(obj) && nativeObjectHasOwn(obj, prop);
}

export function readOwnValue(target: object, prop: PropertyKey): unknown {
  const desc = nativeGetOwnPropertyDescriptor(target, prop);
  if (!desc) return undefined;
  if (nativeObjectHasOwn(desc, "value")) return desc.value;
  if (typeof desc.get === "function") {
    return nativeReflectApply(desc.get, target, EMPTY_ARGS);
  }
  return undefined;
}

export function readOwnOption<T extends object, K extends keyof T>(
  options: T | undefined,
  key: K,
): T[K] | undefined {
  if (!options || !safeHasOwn(options, key)) {
    return undefined;
  }
  return options[key];
}

export function createNullProtoDataDescriptor(
  value: unknown,
  writable: boolean,
  enumerable: boolean,
  configurable: boolean,
): PropertyDescriptor {
  const desc = nativeObjectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc;
}

export function createNullProtoAccessorDescriptor(
  get: (() => unknown) | undefined,
  set: ((v: unknown) => void) | undefined,
  enumerable: boolean,
  configurable: boolean,
): PropertyDescriptor {
  const desc = nativeObjectCreate(null) as PropertyDescriptor;
  desc.get = get;
  desc.set = set;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc;
}

function createValueOnlyDescriptor(value: unknown): PropertyDescriptor {
  const desc = nativeObjectCreate(null) as PropertyDescriptor;
  desc.value = value;
  return desc;
}

/**
 * Spec-compliant override-safe assignment for inherited accessors when
 * `receiver !== target`.
 *
 * Returns `true` when `receiver` is a forwarding `Proxy` to `target` (sharing
 * identical own `get`/`set` functions), signaling the caller to execute the
 * direct target violation/block/audit path instead of defining a property on
 * the receiver.
 */
export function assignOnNonTargetReceiver(
  target: object,
  receiver: unknown,
  prop: PropertyKey,
  value: unknown,
  selfGet: () => unknown,
  selfSet: (this: unknown, value: unknown) => void,
  origAccessorDesc: PropertyDescriptor,
): boolean {
  const propLabel = typeof prop === "symbol" ? "symbol" : nativeString(prop);
  if (!isObjectLike(receiver)) {
    throw new nativeTypeError(
      `Cannot create property '${propLabel}' on ${typeof receiver}`,
    );
  }
  const verifyTargetIntact = (): boolean => {
    const afterTargetDesc = nativeGetOwnPropertyDescriptor(target, prop);
    if (
      afterTargetDesc === undefined ||
      afterTargetDesc.get !== selfGet ||
      afterTargetDesc.set !== selfSet
    ) {
      try {
        nativeDefineProperty(target, prop, origAccessorDesc);
      } catch {
        // Best-effort restore
      }
      return true;
    }
    return false;
  };
  const ownDesc = nativeGetOwnPropertyDescriptor(receiver, prop);
  if (ownDesc !== undefined) {
    if (ownDesc.get === selfGet && ownDesc.set === selfSet) {
      return true;
    }
    if (
      nativeObjectHasOwn(ownDesc, "get") ||
      nativeObjectHasOwn(ownDesc, "set")
    ) {
      if (typeof ownDesc.set === "function") {
        nativeReflectApply(ownDesc.set, receiver, [value]);
        return verifyTargetIntact();
      }
      throw new nativeTypeError(
        `Cannot set property ${propLabel} of object which has only a getter`,
      );
    }
    if (ownDesc.writable === false) {
      throw new nativeTypeError(
        `Cannot assign to read only property '${propLabel}' of object`,
      );
    }
    nativeDefineProperty(receiver, prop, createValueOnlyDescriptor(value));
    return verifyTargetIntact();
  }
  if (!nativeObjectIsExtensible(receiver)) {
    throw new nativeTypeError(
      `Cannot add property ${propLabel}, object is not extensible`,
    );
  }
  nativeDefineProperty(
    receiver,
    prop,
    createNullProtoDataDescriptor(value, true, true, true),
  );
  return verifyTargetIntact();
}

export function setOwnDataProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  nativeDefineProperty(
    target,
    key,
    createNullProtoDataDescriptor(value, true, true, true),
  );
}

export function defineIndexProperty<T>(
  arr: T[],
  index: number,
  value: T,
): void {
  nativeDefineProperty(
    arr,
    index,
    createNullProtoDataDescriptor(value, true, true, true),
  );
}

export function createNullProtoProxyHandler<T extends object>(
  traps: ProxyHandler<T>,
): ProxyHandler<T> {
  const handler = nativeObjectCreate(null) as ProxyHandler<T>;
  const keys = nativeReflectOwnKeys(traps);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = (traps as Record<PropertyKey, unknown>)[key];
    if (value !== undefined) {
      nativeDefineProperty(
        handler,
        key,
        createNullProtoDataDescriptor(value, false, true, false),
      );
    }
  }
  return nativeObjectFreeze(handler);
}

export function safeSetAdd<T>(set: Set<T>, value: T): void {
  nativeReflectApply(nativeSetAdd as (this: Set<T>, v: T) => Set<T>, set, [
    value,
  ]);
}

export function safeSetHas<T>(set: ReadonlySet<T>, value: T): boolean {
  return nativeReflectApply(
    nativeSetHas as (this: ReadonlySet<T>, v: T) => boolean,
    set,
    [value],
  );
}

export function safeSetToArray<T>(set: ReadonlySet<T>): T[] {
  const out = new NativeArray<T>();
  const iter = nativeReflectApply(
    nativeSetValues as (this: ReadonlySet<T>) => IterableIterator<T>,
    set,
    EMPTY_ARGS,
  );
  let idx = 0;
  while (true) {
    const step = nativeReflectApply(
      nativeSetIterNext as (
        this: IterableIterator<T>,
      ) => IteratorResult<T, unknown>,
      iter,
      EMPTY_ARGS,
    );
    if (step.done) break;
    defineIndexProperty(out, idx++, step.value);
  }
  return out;
}

export function createSetFromArray<T>(items: readonly T[]): Set<T> {
  const set = new NativeSet<T>();
  for (let i = 0; i < items.length; i++) {
    safeSetAdd(set, items[i]);
  }
  return set;
}

export function safeWeakMapGet<K extends object, V>(
  map: WeakMap<K, V>,
  key: K,
): V | undefined {
  return nativeReflectApply(
    nativeWeakMapGet as (this: WeakMap<K, V>, k: K) => V | undefined,
    map,
    [key],
  );
}

export function safeWeakMapSet<K extends object, V>(
  map: WeakMap<K, V>,
  key: K,
  value: V,
): void {
  nativeReflectApply(
    nativeWeakMapSet as (this: WeakMap<K, V>, k: K, v: V) => WeakMap<K, V>,
    map,
    [key, value],
  );
}

export function safeWeakSetAdd<T extends object>(
  set: WeakSet<T>,
  value: T,
): void {
  nativeReflectApply(
    nativeWeakSetAdd as (this: WeakSet<T>, v: T) => WeakSet<T>,
    set,
    [value],
  );
}

export function safeWeakSetHas<T extends object>(
  set: WeakSet<T>,
  value: T,
): boolean {
  return nativeReflectApply(
    nativeWeakSetHas as (this: WeakSet<T>, v: T) => boolean,
    set,
    [value],
  );
}

export function cloneArray<T>(items: readonly T[]): T[] {
  const out = new NativeArray<T>(items.length);
  for (let i = 0; i < items.length; i++) {
    defineIndexProperty(out, i, items[i]);
  }
  return out;
}

/**
 * Primordial-safe lexicographic string sort (never invokes `Array.prototype.sort`).
 */
export function sortStrings(items: readonly string[]): string[] {
  const out = cloneArray(items);
  for (let i = 1; i < out.length; i++) {
    const key = out[i];
    let j = i - 1;
    while (j >= 0 && out[j] > key) {
      defineIndexProperty(out, j + 1, out[j]);
      j -= 1;
    }
    defineIndexProperty(out, j + 1, key);
  }
  return out;
}

export function replaceBackslashes(str: string): string {
  let idx = nativeReflectApply(nativeStringIndexOf, str, ["\\"]);
  if (idx === -1) return str;
  let result = "";
  let start = 0;
  while (idx !== -1) {
    result += `${nativeReflectApply(nativeStringSlice, str, [start, idx])}/`;
    start = idx + 1;
    idx = nativeReflectApply(nativeStringIndexOf, str, ["\\", start]);
  }
  result += nativeReflectApply(nativeStringSlice, str, [start]);
  return result;
}

export function splitLines(str: string): string[] {
  const lines = new NativeArray<string>();
  let count = 0;
  let start = 0;
  let idx = nativeReflectApply(nativeStringIndexOf, str, ["\n"]);
  while (idx !== -1) {
    defineIndexProperty(
      lines,
      count++,
      nativeReflectApply(nativeStringSlice, str, [start, idx]),
    );
    start = idx + 1;
    idx = nativeReflectApply(nativeStringIndexOf, str, ["\n", start]);
  }
  defineIndexProperty(
    lines,
    count,
    nativeReflectApply(nativeStringSlice, str, [start]),
  );
  return lines;
}
