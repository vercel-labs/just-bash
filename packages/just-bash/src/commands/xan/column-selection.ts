/**
 * Shared utilities for xan subcommands
 */

import { ExecutionLimitError } from "../../interpreter/errors.js";
import { createUserRegex, type RegexLike } from "../../regex/index.js";
import type { RuntimeCommandContext } from "../../types.js";
import type { EvaluateOptions } from "../query-engine/index.js";
import type { AstNode } from "../query-engine/parser.js";
import { type MoonbladeLimits, parseMoonblade } from "./moonblade-parser.js";
import { moonbladeToJq } from "./moonblade-to-jq.js";

/**
 * Build full query-engine evaluation options for xan row expressions,
 * sharing one work budget across all rows of a command invocation.
 */
export function createXanEvalOptions(
  ctx: RuntimeCommandContext,
): EvaluateOptions {
  return {
    limits: ctx.limits
      ? {
          maxIterations: ctx.limits.maxJqIterations,
          maxStringLength: ctx.limits.maxStringLength,
          maxOutputSize: ctx.limits.maxOutputSize,
          maxArrayElements: ctx.limits.maxQueryElements,
          maxDepth: ctx.limits.maxQueryDepth,
        }
      : undefined,
    requireDefenseContext: ctx.requireDefenseContext,
    budget: { operations: 0, callDepth: 0 },
  };
}

/**
 * Parse a moonblade expression and transform to jq AST
 */
export function parseMoonbladeExpr(
  expr: string,
  limits: MoonbladeLimits = {},
): AstNode {
  const moonbladeAst = parseMoonblade(expr, limits);
  return moonbladeToJq(moonbladeAst, true, limits);
}

/**
 * Convert a glob pattern to a regular expression
 * Only supports * as wildcard
 */
function globToRegex(pattern: string): RegexLike {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const regexStr = escaped.replace(/\*/g, ".*");
  return createUserRegex(`^${regexStr}$`);
}

/**
 * Parse column specification which can include:
 * - Column names (e.g., "name,email")
 * - Column indices (e.g., "0,2")
 * - Numeric ranges (e.g., "0-2" means columns 0, 1, 2)
 * - Column name ranges (e.g., "name:email" means columns from name to email)
 * - Glob patterns (e.g., "vec_*", "*_count")
 * - Negation (e.g., "!name" excludes column)
 * Returns an array of column names
 */
export function parseColumnSpec(
  spec: string,
  headers: string[],
  maxColumns?: number,
): string[] {
  const result: string[] = [];
  const excludes = new Set<string>();
  const pushColumn = (col: string): void => {
    if (maxColumns !== undefined && result.length >= maxColumns) {
      throw new ExecutionLimitError(
        `xan: selected column limit exceeded (${maxColumns})`,
        "array_elements",
      );
    }
    result.push(col);
  };

  const parts = spec.split(",");
  if (maxColumns !== undefined && parts.length > maxColumns) {
    throw new ExecutionLimitError(
      `xan: selected column limit exceeded (${maxColumns})`,
      "array_elements",
    );
  }

  for (const part of parts) {
    const trimmed = part.trim();

    // Handle negation (exclude) iteratively to prevent stack overflow on `!!!!!...`
    if (trimmed.startsWith("!")) {
      let bangCount = 0;
      while (bangCount < trimmed.length && trimmed[bangCount] === "!") {
        bangCount++;
      }
      const target = trimmed.slice(bangCount).trim();
      if (!target) continue;
      // Single (odd) negation excludes; double (even) negation is a no-op for excludes
      if (bangCount % 2 === 1) {
        const excluded = parseColumnSpec(target, headers, maxColumns);
        for (const col of excluded) {
          excludes.add(col);
        }
      }
      continue;
    }

    // Check if it's * (select all)
    if (trimmed === "*") {
      for (const h of headers) {
        if (!result.includes(h)) pushColumn(h);
      }
      continue;
    }

    // Check if it's a glob pattern (contains * but not just *)
    if (trimmed.includes("*")) {
      const regex = globToRegex(trimmed);
      for (const h of headers) {
        if (regex.test(h) && !result.includes(h)) {
          pushColumn(h);
        }
      }
      continue;
    }

    // Check if it's a column name range (e.g., "name:email", ":email", "name:")
    const colRangeMatch = trimmed.match(/^([^:]*):([^:]*)$/);
    if (colRangeMatch && (colRangeMatch[1] || colRangeMatch[2])) {
      const startCol = colRangeMatch[1];
      const endCol = colRangeMatch[2];
      const startIdx = startCol ? headers.indexOf(startCol) : 0;
      const endIdx = endCol ? headers.indexOf(endCol) : headers.length - 1;

      if (startIdx !== -1 && endIdx !== -1) {
        const step = startIdx <= endIdx ? 1 : -1;
        for (
          let i = startIdx;
          step > 0 ? i <= endIdx : i >= endIdx;
          i += step
        ) {
          if (!result.includes(headers[i])) {
            pushColumn(headers[i]);
          }
        }
      }
      continue;
    }

    // Check if it's a numeric range (e.g., "0-2")
    const rangeMatch = trimmed.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const start = Number.parseInt(rangeMatch[1], 10);
      const end = Number.parseInt(rangeMatch[2], 10);
      for (let i = start; i <= end && i < headers.length; i++) {
        pushColumn(headers[i]);
      }
      continue;
    }

    // Check if it's an index
    const idx = Number.parseInt(trimmed, 10);
    if (!Number.isNaN(idx) && idx >= 0 && idx < headers.length) {
      pushColumn(headers[idx]);
      continue;
    }

    // Otherwise treat as column name
    if (headers.includes(trimmed)) {
      pushColumn(trimmed);
    }
  }

  // Remove excluded columns
  if (excludes.size > 0) {
    return result.filter((col) => !excludes.has(col));
  }

  return result;
}
