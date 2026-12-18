/**
 * Object-related jq builtins
 *
 * Handles object manipulation functions like keys, to_entries, from_entries, etc.
 */

import { utf8ByteLength } from "../../../encoding.js";
import { rethrowFatalExecutionError } from "../../../fatal-execution-error.js";
import { ExecutionLimitError } from "../../../interpreter/errors.js";
import { safeJsonParse } from "../../../utils/json.js";
import {
  assertQueryResultCapacity,
  chargeQueryWork,
  type EvalContext,
} from "../evaluator.js";
import { formatJsonValue, formatValueForError } from "../json-output.js";
import type { AstNode } from "../parser.js";
import { asQueryRecord, isSafeKey, safeSet } from "../safe-object.js";
import {
  compareJq,
  getValueDepth,
  type QueryValue,
} from "../value-operations.js";

// Default max depth for nested structures
const DEFAULT_MAX_JQ_DEPTH = 2000;

function maxResultElements(ctx: EvalContext): number {
  return ctx.limits.maxArrayElements;
}

function makeEntry(
  key: string | number,
  value: unknown,
): Record<string, unknown> {
  const entry: Record<string, unknown> = Object.create(null);
  safeSet(entry, "key", key);
  safeSet(entry, "value", value);
  return entry;
}

function assertResultPush(ctx: EvalContext, length: number): void {
  const limit = maxResultElements(ctx);
  if (length >= limit) {
    throw new ExecutionLimitError(
      `query result element limit exceeded (${limit})`,
      "array_elements",
    );
  }
}

function validateStreamPath(
  path: unknown[],
  ctx: EvalContext,
): asserts path is (string | number)[] {
  const maxDepth = ctx.limits.maxDepth ?? DEFAULT_MAX_JQ_DEPTH;
  if (path.length > maxDepth) {
    throw new ExecutionLimitError(
      `query depth limit exceeded (${maxDepth})`,
      "recursion",
    );
  }
  const maxElements = ctx.limits.maxArrayElements;
  for (const component of path) {
    if (typeof component === "number") {
      if (
        !Number.isSafeInteger(component) ||
        component < 0 ||
        component >= maxElements
      ) {
        throw new ExecutionLimitError(
          `query array index limit exceeded (${maxElements})`,
          "array_elements",
        );
      }
    } else if (typeof component !== "string") {
      throw new Error("stream path components must be strings or integers");
    }
  }
}

type EvalFn = (
  value: QueryValue,
  ast: AstNode,
  ctx: EvalContext,
) => QueryValue[];

/**
 * Handle object builtins that need evaluate function for arguments.
 * Returns null if the builtin name is not an object builtin handled here.
 */
export function evalObjectBuiltin(
  value: QueryValue,
  name: string,
  args: AstNode[],
  ctx: EvalContext,
  evaluate: EvalFn,
): QueryValue[] | null {
  switch (name) {
    case "keys":
      if (Array.isArray(value)) return [value.map((_, i) => i)];
      if (value && typeof value === "object")
        return [Object.keys(value).sort()];
      return [null];

    case "keys_unsorted":
      if (Array.isArray(value)) return [value.map((_, i) => i)];
      if (value && typeof value === "object") return [Object.keys(value)];
      return [null];

    case "length":
      if (typeof value === "string") return [value.length];
      if (Array.isArray(value)) return [value.length];
      if (value && typeof value === "object")
        return [Object.keys(value).length];
      if (value === null) return [0];
      // jq: length of a number is its absolute value
      if (typeof value === "number") return [Math.abs(value)];
      return [null];

    case "utf8bytelength": {
      if (typeof value === "string") return [utf8ByteLength(value)];
      // jq: throws error for non-strings with type info
      const typeName =
        value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
      const valueStr = formatValueForError(value);
      throw new Error(
        `${typeName} (${valueStr}) only strings have UTF-8 byte length`,
      );
    }

    case "to_entries": {
      if (Array.isArray(value)) {
        if (value.length > maxResultElements(ctx)) {
          throw new ExecutionLimitError(
            `query result element limit exceeded (${maxResultElements(ctx)})`,
            "array_elements",
          );
        }
        return [value.map((item, index) => makeEntry(index, item))];
      }
      const toEntriesObj = asQueryRecord(value);
      if (toEntriesObj) {
        const keys = Object.keys(toEntriesObj);
        if (keys.length > maxResultElements(ctx)) {
          throw new ExecutionLimitError(
            `query result element limit exceeded (${maxResultElements(ctx)})`,
            "array_elements",
          );
        }
        return [keys.map((key) => makeEntry(key, toEntriesObj[key]))];
      }
      return [null];
    }

    case "from_entries":
      if (Array.isArray(value)) {
        const result: Record<string, unknown> = Object.create(null);
        for (const item of value) {
          const obj = asQueryRecord(item);
          if (obj) {
            // jq supports: key, Key, name, Name, k for the key
            const key = obj.key ?? obj.Key ?? obj.name ?? obj.Name ?? obj.k;
            // jq supports: value, Value, v for the value
            const val = obj.value ?? obj.Value ?? obj.v;
            if (key !== undefined) {
              const strKey = String(key);
              // Defense against prototype pollution: skip dangerous keys
              if (isSafeKey(strKey)) {
                safeSet(result, strKey, val);
              }
            }
          }
        }
        return [result];
      }
      return [null];

    case "with_entries": {
      if (args.length === 0) return [value];
      const withEntriesObj = asQueryRecord(value);
      if (withEntriesObj) {
        const keys = Object.keys(withEntriesObj);
        if (keys.length > maxResultElements(ctx)) {
          throw new ExecutionLimitError(
            `query result element limit exceeded (${maxResultElements(ctx)})`,
            "array_elements",
          );
        }
        const mapped: QueryValue[] = [];
        for (const key of keys) {
          const entry = makeEntry(key, withEntriesObj[key]);
          const values = evaluate(entry, args[0], ctx);
          if (mapped.length > maxResultElements(ctx) - values.length) {
            throw new ExecutionLimitError(
              `query result element limit exceeded (${maxResultElements(ctx)})`,
              "array_elements",
            );
          }
          for (const mappedValue of values) mapped.push(mappedValue);
        }
        const result: Record<string, unknown> = Object.create(null);
        for (const item of mapped) {
          const obj = asQueryRecord(item);
          if (obj) {
            const key = obj.key ?? obj.name ?? obj.k;
            const val = obj.value ?? obj.v;
            if (key !== undefined) {
              const strKey = String(key);
              // Defense against prototype pollution: skip dangerous keys
              if (isSafeKey(strKey)) {
                safeSet(result, strKey, val);
              }
            }
          }
        }
        return [result];
      }
      return [null];
    }

    case "reverse":
      if (Array.isArray(value)) return [[...value].reverse()];
      if (typeof value === "string")
        return [value.split("").reverse().join("")];
      return [null];

    case "flatten": {
      if (!Array.isArray(value)) return [null];
      const depths =
        args.length > 0
          ? evaluate(value, args[0], ctx)
          : [Number.POSITIVE_INFINITY];
      // Handle generator args - each depth produces its own output
      const maxTraversalDepth = ctx.limits.maxDepth ?? DEFAULT_MAX_JQ_DEPTH;
      return depths.map((d) => {
        const depth = d as number;
        if (typeof depth !== "number" || Number.isNaN(depth) || depth < 0) {
          throw new Error("flatten depth must not be negative");
        }
        const result: QueryValue[] = [];
        const stack: Array<{
          arr: QueryValue[];
          index: number;
          level: number;
        }> = [{ arr: value, index: 0, level: 0 }];
        while (stack.length > 0) {
          const top = stack[stack.length - 1];
          if (top.index >= top.arr.length) {
            stack.pop();
            continue;
          }
          const item = top.arr[top.index++];
          chargeQueryWork(ctx);
          if (Array.isArray(item) && top.level < depth) {
            const nextLevel = top.level + 1;
            if (nextLevel > maxTraversalDepth) {
              throw new ExecutionLimitError(
                `query depth limit exceeded (${maxTraversalDepth})`,
                "recursion",
              );
            }
            stack.push({ arr: item, index: 0, level: nextLevel });
          } else {
            assertQueryResultCapacity(ctx, result.length);
            result.push(item);
          }
        }
        return result;
      });
    }

    case "unique":
      if (Array.isArray(value)) {
        const maxBytes = Math.min(
          ctx.limits.maxStringLength,
          ctx.limits.maxOutputSize,
        );
        const seen = new Set<string>();
        const result: QueryValue[] = [];
        for (const item of value) {
          const key = formatJsonValue(item, maxBytes, {
            compact: true,
            limitKind: "string_length",
          });
          if (!seen.has(key)) {
            seen.add(key);
            result.push(item);
          }
        }
        // jq returns the unique values in sorted order.
        return [
          result.sort((a, b) =>
            compareJq(a, b, {
              maxDepth: ctx.limits.maxDepth,
              visit: () => chargeQueryWork(ctx),
            }),
          ),
        ];
      }
      return [null];

    case "tojson":
    case "tojsonstream": {
      // Check depth and bound serialization to prevent stack overflow and DAG bombs
      const maxDepth = ctx.limits.maxDepth ?? DEFAULT_MAX_JQ_DEPTH;
      if (getValueDepth(value, maxDepth + 1) > maxDepth) {
        return [null];
      }
      const maxBytes = Math.min(
        ctx.limits.maxStringLength,
        ctx.limits.maxOutputSize,
      );
      return [
        formatJsonValue(value, maxBytes, {
          compact: true,
          limitKind: "string_length",
        }),
      ];
    }

    case "fromjson": {
      if (typeof value === "string") {
        // jq extension: "nan" and "inf"/"infinity" are valid
        const trimmed = value.trim().toLowerCase();
        if (trimmed === "nan") {
          return [Number.NaN];
        }
        if (trimmed === "inf" || trimmed === "infinity") {
          return [Number.POSITIVE_INFINITY];
        }
        if (trimmed === "-inf" || trimmed === "-infinity") {
          return [Number.NEGATIVE_INFINITY];
        }
        try {
          return [
            safeJsonParse(value, {
              maxDepth: ctx.limits.maxDepth,
              maxElements: ctx.limits.maxArrayElements,
            }),
          ];
        } catch (error) {
          rethrowFatalExecutionError(error);
          throw new Error(`Invalid JSON: ${value}`);
        }
      }
      return [value];
    }

    case "tostring": {
      if (typeof value === "string") return [value];
      const maxBytes = Math.min(
        ctx.limits.maxStringLength,
        ctx.limits.maxOutputSize,
      );
      return [
        formatJsonValue(value, maxBytes, {
          compact: true,
          limitKind: "string_length",
        }),
      ];
    }

    case "tonumber":
      if (typeof value === "number") return [value];
      if (typeof value === "string") {
        const n = value.trim() === "" ? Number.NaN : Number(value);
        if (Number.isNaN(n)) {
          throw new Error(
            `${formatValueForError(value)} cannot be parsed as a number`,
          );
        }
        return [n];
      }
      throw new Error(`${typeof value} cannot be parsed as a number`);

    case "toboolean": {
      // jq: toboolean converts "true"/"false" strings and booleans to booleans
      if (typeof value === "boolean") return [value];
      if (typeof value === "string") {
        if (value === "true") return [true];
        if (value === "false") return [false];
        throw new Error(
          `string (${formatValueForError(value)}) cannot be parsed as a boolean`,
        );
      }
      const typeName =
        value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
      const valueStr = formatValueForError(value);
      throw new Error(
        `${typeName} (${valueStr}) cannot be parsed as a boolean`,
      );
    }

    case "tostream": {
      // tostream outputs [path, leaf_value] pairs for each leaf, plus [[]] at end
      const results: QueryValue[] = [];
      const maxDepth = ctx.limits.maxDepth ?? DEFAULT_MAX_JQ_DEPTH;
      const stack: Array<{
        value: QueryValue;
        path: (string | number)[];
      }> = [{ value, path: [] }];
      const seen = new WeakSet<object>();
      let iterations = 0;
      while (stack.length > 0) {
        const entry = stack.pop();
        if (!entry) break;
        if (++iterations > ctx.limits.maxIterations) {
          throw new ExecutionLimitError(
            `query iteration limit exceeded (${ctx.limits.maxIterations})`,
            "iterations",
          );
        }
        if (entry.path.length > maxDepth) {
          throw new ExecutionLimitError(
            `query depth limit exceeded (${maxDepth})`,
            "recursion",
          );
        }
        const v = entry.value;
        if (v === null || typeof v !== "object") {
          // Leaf value - output [path, value]
          assertResultPush(ctx, results.length);
          results.push([entry.path, v]);
        } else if (Array.isArray(v)) {
          if (seen.has(v)) {
            throw new ExecutionLimitError(
              "cyclic value cannot be converted to a stream",
              "recursion",
            );
          }
          seen.add(v);
          if (v.length === 0) {
            // Empty array - output [path, []]
            assertResultPush(ctx, results.length);
            results.push([entry.path, []]);
          } else {
            if (stack.length > maxResultElements(ctx) - v.length) {
              throw new ExecutionLimitError(
                `query traversal queue limit exceeded (${maxResultElements(ctx)})`,
                "array_elements",
              );
            }
            for (let i = v.length - 1; i >= 0; i--) {
              stack.push({ value: v[i], path: [...entry.path, i] });
            }
          }
        } else {
          if (seen.has(v)) {
            throw new ExecutionLimitError(
              "cyclic value cannot be converted to a stream",
              "recursion",
            );
          }
          seen.add(v);
          const keys = Object.keys(v);
          if (keys.length === 0) {
            // Empty object - output [path, {}]
            assertResultPush(ctx, results.length);
            results.push([entry.path, Object.create(null)]);
          } else {
            if (stack.length > maxResultElements(ctx) - keys.length) {
              throw new ExecutionLimitError(
                `query traversal queue limit exceeded (${maxResultElements(ctx)})`,
                "array_elements",
              );
            }
            for (let i = keys.length - 1; i >= 0; i--) {
              const key = keys[i];
              // @banned-pattern-ignore: Object.keys returns own properties only
              stack.push({
                value: (v as Record<string, unknown>)[key],
                path: [...entry.path, key],
              });
            }
          }
        }
      }
      // End marker: [[]] (empty path array wrapped in array)
      assertResultPush(ctx, results.length);
      results.push([[]]);
      return results;
    }

    case "fromstream": {
      // fromstream(stream_expr) reconstructs values from stream of [path, value] pairs
      if (args.length === 0) return [value];
      const streamItems = evaluate(value, args[0], ctx);
      if (streamItems.length > maxResultElements(ctx)) {
        throw new ExecutionLimitError(
          `query stream item limit exceeded (${maxResultElements(ctx)})`,
          "array_elements",
        );
      }
      let result: QueryValue = null;
      let iterations = 0;

      for (const item of streamItems) {
        if (!Array.isArray(item)) continue;
        if (
          item.length === 1 &&
          Array.isArray(item[0]) &&
          item[0].length === 0
        ) {
          // End marker [[]] - skip
          continue;
        }
        if (item.length !== 2) continue;
        const [path, val] = item;
        if (!Array.isArray(path)) continue;
        validateStreamPath(path, ctx);

        // Set value at path, creating structure as needed
        if (path.length === 0) {
          result = val;
          continue;
        }

        // Auto-create root structure based on first path element
        if (result === null) {
          result = typeof path[0] === "number" ? [] : Object.create(null);
        }

        // Navigate to parent and set value
        let current: QueryValue = result;
        for (let i = 0; i < path.length - 1; i++) {
          const key = path[i];
          const nextKey = path[i + 1];
          if (Array.isArray(current) && typeof key === "number") {
            // Extend array if needed
            const growth = key + 1 - current.length;
            if (growth > ctx.limits.maxIterations - iterations) {
              throw new ExecutionLimitError(
                `query iteration limit exceeded (${ctx.limits.maxIterations})`,
                "iterations",
              );
            }
            iterations += Math.max(0, growth);
            while (current.length <= key) {
              current.push(null);
            }
            if (current[key] === null) {
              current[key] =
                typeof nextKey === "number" ? [] : Object.create(null);
            }
            current = current[key];
          } else {
            const obj = asQueryRecord(current);
            if (obj) {
              const strKey = String(key);
              // Defense against prototype pollution: skip dangerous keys
              if (!isSafeKey(strKey)) continue;
              if (
                !Object.hasOwn(obj, strKey) ||
                obj[strKey] === null ||
                obj[strKey] === undefined
              ) {
                safeSet(
                  obj,
                  strKey,
                  typeof nextKey === "number" ? [] : Object.create(null),
                );
              }
              current = Object.hasOwn(obj, strKey)
                ? (obj[strKey] as QueryValue)
                : null;
            }
          }
        }

        // Set the final value
        const lastKey = path[path.length - 1];
        if (Array.isArray(current) && typeof lastKey === "number") {
          const growth = lastKey + 1 - current.length;
          if (growth > ctx.limits.maxIterations - iterations) {
            throw new ExecutionLimitError(
              `query iteration limit exceeded (${ctx.limits.maxIterations})`,
              "iterations",
            );
          }
          iterations += Math.max(0, growth);
          while (current.length <= lastKey) {
            current.push(null);
          }
          current[lastKey] = val;
        } else {
          const lastObj = asQueryRecord(current);
          if (lastObj) {
            const strLastKey = String(lastKey);
            // Defense against prototype pollution: skip dangerous keys
            if (isSafeKey(strLastKey)) {
              safeSet(lastObj, strLastKey, val);
            }
          }
        }
      }

      return [result];
    }

    case "truncate_stream": {
      // truncate_stream(stream_items) truncates paths by removing first n elements
      // where n is the input value (depth)
      const depth = typeof value === "number" ? Math.floor(value) : 0;
      if (args.length === 0) return [];

      const results: QueryValue[] = [];
      const streamItems = evaluate(value, args[0], ctx);

      for (const item of streamItems) {
        if (!Array.isArray(item)) continue;

        // Handle end markers [[path]] (length 1, first element is array)
        if (item.length === 1 && Array.isArray(item[0])) {
          const path = item[0] as (string | number)[];
          if (path.length > depth) {
            // Truncate the path
            results.push([path.slice(depth)]);
          }
          // If path.length <= depth, skip (becomes root end marker)
          continue;
        }

        // Handle value items [[path], value] (length 2)
        if (item.length === 2 && Array.isArray(item[0])) {
          const path = item[0] as (string | number)[];
          const val = item[1];
          if (path.length > depth) {
            // Truncate the path
            results.push([path.slice(depth), val]);
          }
          // If path.length <= depth, skip
        }
      }

      return results;
    }

    default:
      return null;
  }
}
