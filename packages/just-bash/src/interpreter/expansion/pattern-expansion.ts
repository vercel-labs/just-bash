/**
 * Pattern Expansion
 *
 * Functions for expanding variables within glob/extglob patterns.
 * Handles command substitution, variable expansion, and quoting within patterns.
 */

import type { ScriptNode } from "../../ast/types.js";
import { utf8ByteLength } from "../../encoding.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import { sanitizeErrorMessage } from "../../fs/sanitize-error.js";
import { Parser } from "../../parser/parser.js";
import { ExecutionLimitError, ExitError } from "../errors.js";
import { recordSubstitutionExit } from "../helpers/substitution-status.js";
import { beginIsolatedShellState } from "../state-transaction.js";
import type { InterpreterContext } from "../types.js";
import { escapeGlobChars } from "./glob-escape.js";

/**
 * Check if a pattern string contains command substitution $(...)
 */
export function patternHasCommandSubstitution(pattern: string): boolean {
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    // Skip escaped characters
    if (c === "\\" && i + 1 < pattern.length) {
      i += 2;
      continue;
    }
    // Skip single-quoted strings
    if (c === "'") {
      const closeIdx = pattern.indexOf("'", i + 1);
      if (closeIdx !== -1) {
        i = closeIdx + 1;
        continue;
      }
    }
    // Check for $( which indicates command substitution
    if (c === "$" && i + 1 < pattern.length && pattern[i + 1] === "(") {
      return true;
    }
    // Check for backtick command substitution
    if (c === "`") {
      return true;
    }
    i++;
  }
  return false;
}

/**
 * Find the matching closing parenthesis for a command substitution whose opening
 * `(` is at `openParenIdx`, populating `cache` with every matched or unclosed
 * opening `(` visited during the scan so repeated unclosed `$(` sequences run in O(n).
 * Handles nested parentheses, quotes, and escapes.
 * Returns the index of the closing ), or -1 if not found.
 */
function findCommandSubstitutionEnd(
  pattern: string,
  openParenIdx: number,
  cache: Map<number, number>,
): number {
  const cached = cache.get(openParenIdx);
  if (cached !== undefined) {
    return cached;
  }

  const stack: number[] = [openParenIdx];
  let i = openParenIdx + 1;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  while (i < pattern.length && stack.length > 0) {
    const c = pattern[i];

    // Handle escapes (only outside single quotes)
    if (c === "\\" && !inSingleQuote && i + 1 < pattern.length) {
      i += 2;
      continue;
    }

    // Handle single quotes (only outside double quotes)
    if (c === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      i++;
      continue;
    }

    // Handle double quotes (only outside single quotes)
    if (c === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      i++;
      continue;
    }

    // Handle parentheses (only outside quotes)
    if (!inSingleQuote && !inDoubleQuote) {
      if (c === "(") {
        stack.push(i);
      } else if (c === ")") {
        const matchedOpen = stack.pop();
        if (matchedOpen !== undefined) {
          cache.set(matchedOpen, i);
          if (stack.length === 0) {
            return i;
          }
        }
      }
    }

    i++;
  }

  for (const unclosedOpen of stack) {
    cache.set(unclosedOpen, -1);
  }
  return -1;
}

/**
 * Execute a command substitution from a raw command string.
 * Parses and executes the command, returning stdout with trailing newlines stripped.
 */
export async function executeCommandSubstitutionFromString(
  ctx: InterpreterContext,
  commandStr: string,
): Promise<string> {
  // Parse the command
  const parser = new Parser();
  let ast: ScriptNode;
  try {
    ast = parser.parse(commandStr);
  } catch (error) {
    rethrowFatalExecutionError(error);
    // Parse error: report it like bash does, and substitute nothing.
    recordSubstitutionExit(ctx.state, 2);
    ctx.state.expansionStderr =
      (ctx.state.expansionStderr || "") +
      `bash: syntax error: ${sanitizeErrorMessage((error as Error).message)}\n`;
    return "";
  }

  // Enforce command substitution nesting depth limit
  const currentDepth = ctx.substitutionDepth ?? 0;
  const maxDepth = ctx.limits.maxSubstitutionDepth;
  if (currentDepth >= maxDepth) {
    throw new ExecutionLimitError(
      `Command substitution nesting limit exceeded (${maxDepth})`,
      "substitution_depth",
    );
  }

  // Execute in an isolated subshell-like context
  const savedDepth = ctx.substitutionDepth;
  ctx.substitutionDepth = currentDepth + 1;
  const restoreState = beginIsolatedShellState(ctx.state);
  ctx.state.bashPid = ctx.state.nextVirtualPid++;
  const savedSuppressVerbose = ctx.state.suppressVerbose;
  ctx.state.suppressVerbose = true;

  try {
    const result = await ctx.executeScript(ast);
    const exitCode = result.exitCode;
    restoreState();
    ctx.substitutionDepth = savedDepth;
    ctx.state.suppressVerbose = savedSuppressVerbose;
    recordSubstitutionExit(ctx.state, exitCode);
    if (result.stderr) {
      ctx.state.expansionStderr =
        (ctx.state.expansionStderr || "") + result.stderr;
    }
    const output = result.stdout.replace(/\n+$/, "");
    if (utf8ByteLength(output) > ctx.limits.maxStringLength) {
      throw new ExecutionLimitError(
        `command substitution: string length limit exceeded (${ctx.limits.maxStringLength} bytes)`,
        "string_length",
      );
    }
    return output;
  } catch (error) {
    restoreState();
    ctx.substitutionDepth = savedDepth;
    ctx.state.suppressVerbose = savedSuppressVerbose;
    rethrowFatalExecutionError(error);
    if (error instanceof ExitError) {
      recordSubstitutionExit(ctx.state, error.exitCode);
      if (error.stderr) {
        ctx.state.expansionStderr =
          (ctx.state.expansionStderr || "") + error.stderr;
      }
      const output = error.stdout?.replace(/\n+$/, "") ?? "";
      if (utf8ByteLength(output) > ctx.limits.maxStringLength) {
        throw new ExecutionLimitError(
          `command substitution: string length limit exceeded (${ctx.limits.maxStringLength} bytes)`,
          "string_length",
        );
      }
      return output;
    }
    return "";
  }
}

/**
 * Expand variables within a glob/extglob pattern string.
 * This handles patterns like @($var|$other) where variables need expansion.
 * Also handles quoted strings inside patterns (e.g., @(foo|'bar'|"$baz")).
 * Preserves pattern metacharacters while expanding $var and ${var} references.
 */
export function expandVariablesInPattern(
  ctx: InterpreterContext,
  pattern: string,
): string {
  let result = "";
  let i = 0;
  let noCloseBrace = false;

  while (i < pattern.length) {
    const c = pattern[i];

    // Handle single-quoted strings - content is literal, strip quotes, escape glob chars
    if (c === "'") {
      const closeIdx = pattern.indexOf("'", i + 1);
      if (closeIdx !== -1) {
        const content = pattern.slice(i + 1, closeIdx);
        // Escape glob metacharacters so they match literally
        result += escapeGlobChars(content);
        i = closeIdx + 1;
        continue;
      }
    }

    // Handle double-quoted strings - expand variables inside, strip quotes, escape glob chars
    if (c === '"') {
      // Find matching close quote, handling escapes
      let closeIdx = -1;
      let j = i + 1;
      while (j < pattern.length) {
        if (pattern[j] === "\\") {
          j += 2; // Skip escaped char
          continue;
        }
        if (pattern[j] === '"') {
          closeIdx = j;
          break;
        }
        j++;
      }
      if (closeIdx !== -1) {
        const content = pattern.slice(i + 1, closeIdx);
        // Recursively expand variables in the double-quoted content
        // but without the quote handling (pass through all other chars)
        const expanded = expandVariablesInDoubleQuotedPattern(ctx, content);
        // Escape glob metacharacters so they match literally
        result += escapeGlobChars(expanded);
        i = closeIdx + 1;
        continue;
      }
    }

    // Handle variable references: $var or ${var}
    if (c === "$") {
      if (i + 1 < pattern.length) {
        const next = pattern[i + 1];
        if (next === "{") {
          if (!noCloseBrace) {
            // ${var} form - find matching }
            const closeIdx = pattern.indexOf("}", i + 2);
            if (closeIdx !== -1) {
              const varName = pattern.slice(i + 2, closeIdx);
              // Simple variable expansion (no complex operations)
              result += ctx.state.env.get(varName) ?? "";
              i = closeIdx + 1;
              continue;
            }
            noCloseBrace = true;
          }
        } else if (/[a-zA-Z_]/.test(next)) {
          // $var form - read variable name
          let end = i + 1;
          while (end < pattern.length && /[a-zA-Z0-9_]/.test(pattern[end])) {
            end++;
          }
          const varName = pattern.slice(i + 1, end);
          result += ctx.state.env.get(varName) ?? "";
          i = end;
          continue;
        }
      }
    }

    // Handle backslash escapes - preserve them
    if (c === "\\" && i + 1 < pattern.length) {
      result += c + pattern[i + 1];
      i += 2;
      continue;
    }

    // All other characters pass through unchanged
    result += c;
    i++;
  }

  return result;
}

/**
 * Expand variables within a double-quoted string inside a pattern.
 * Handles $var and ${var} but not nested quotes.
 */
function expandVariablesInDoubleQuotedPattern(
  ctx: InterpreterContext,
  content: string,
): string {
  let result = "";
  let i = 0;
  let noCloseBrace = false;

  while (i < content.length) {
    const c = content[i];

    // Handle backslash escapes
    if (c === "\\" && i + 1 < content.length) {
      const next = content[i + 1];
      // In double quotes, only $, `, \, ", and newline are special after \
      if (next === "$" || next === "`" || next === "\\" || next === '"') {
        result += next;
        i += 2;
        continue;
      }
      // Other escapes pass through as-is
      result += c;
      i++;
      continue;
    }

    // Handle variable references: $var or ${var}
    if (c === "$") {
      if (i + 1 < content.length) {
        const next = content[i + 1];
        if (next === "{") {
          if (!noCloseBrace) {
            // ${var} form - find matching }
            const closeIdx = content.indexOf("}", i + 2);
            if (closeIdx !== -1) {
              const varName = content.slice(i + 2, closeIdx);
              result += ctx.state.env.get(varName) ?? "";
              i = closeIdx + 1;
              continue;
            }
            noCloseBrace = true;
          }
        } else if (/[a-zA-Z_]/.test(next)) {
          // $var form - read variable name
          let end = i + 1;
          while (end < content.length && /[a-zA-Z0-9_]/.test(content[end])) {
            end++;
          }
          const varName = content.slice(i + 1, end);
          result += ctx.state.env.get(varName) ?? "";
          i = end;
          continue;
        }
      }
    }

    // All other characters pass through unchanged
    result += c;
    i++;
  }

  return result;
}

/**
 * Async version of expandVariablesInPattern that handles command substitutions.
 * This handles patterns like @($var|$(echo foo)) where command substitutions need expansion.
 */
export async function expandVariablesInPatternAsync(
  ctx: InterpreterContext,
  pattern: string,
): Promise<string> {
  let result = "";
  let i = 0;
  let noCloseBrace = false;
  const cmdSubstCache = new Map<number, number>();

  while (i < pattern.length) {
    const c = pattern[i];

    // Handle single-quoted strings - content is literal, strip quotes, escape glob chars
    if (c === "'") {
      const closeIdx = pattern.indexOf("'", i + 1);
      if (closeIdx !== -1) {
        const content = pattern.slice(i + 1, closeIdx);
        // Escape glob metacharacters so they match literally
        result += escapeGlobChars(content);
        i = closeIdx + 1;
        continue;
      }
    }

    // Handle double-quoted strings - expand variables inside, strip quotes, escape glob chars
    if (c === '"') {
      // Find matching close quote, handling escapes
      let closeIdx = -1;
      let j = i + 1;
      while (j < pattern.length) {
        if (pattern[j] === "\\") {
          j += 2; // Skip escaped char
          continue;
        }
        if (pattern[j] === '"') {
          closeIdx = j;
          break;
        }
        j++;
      }
      if (closeIdx !== -1) {
        const content = pattern.slice(i + 1, closeIdx);
        // Recursively expand (including command substitutions) in the double-quoted content
        const expanded = await expandVariablesInDoubleQuotedPatternAsync(
          ctx,
          content,
        );
        // Escape glob metacharacters so they match literally
        result += escapeGlobChars(expanded);
        i = closeIdx + 1;
        continue;
      }
    }

    // Handle command substitution: $(...)
    if (c === "$" && i + 1 < pattern.length && pattern[i + 1] === "(") {
      const closeIdx = findCommandSubstitutionEnd(
        pattern,
        i + 1,
        cmdSubstCache,
      );
      if (closeIdx !== -1) {
        const commandStr = pattern.slice(i + 2, closeIdx);
        // Execute the command substitution
        const output = await executeCommandSubstitutionFromString(
          ctx,
          commandStr,
        );
        result += output;
        i = closeIdx + 1;
        continue;
      }
    }

    // Handle backtick command substitution: `...`
    if (c === "`") {
      const closeIdx = pattern.indexOf("`", i + 1);
      if (closeIdx !== -1) {
        const commandStr = pattern.slice(i + 1, closeIdx);
        // Execute the command substitution
        const output = await executeCommandSubstitutionFromString(
          ctx,
          commandStr,
        );
        result += output;
        i = closeIdx + 1;
        continue;
      }
    }

    // Handle variable references: $var or ${var}
    if (c === "$") {
      if (i + 1 < pattern.length) {
        const next = pattern[i + 1];
        if (next === "{") {
          if (!noCloseBrace) {
            // ${var} form - find matching }
            const closeIdx = pattern.indexOf("}", i + 2);
            if (closeIdx !== -1) {
              const varName = pattern.slice(i + 2, closeIdx);
              // Simple variable expansion (no complex operations)
              result += ctx.state.env.get(varName) ?? "";
              i = closeIdx + 1;
              continue;
            }
            noCloseBrace = true;
          }
        } else if (/[a-zA-Z_]/.test(next)) {
          // $var form - read variable name
          let end = i + 1;
          while (end < pattern.length && /[a-zA-Z0-9_]/.test(pattern[end])) {
            end++;
          }
          const varName = pattern.slice(i + 1, end);
          result += ctx.state.env.get(varName) ?? "";
          i = end;
          continue;
        }
      }
    }

    // Handle backslash escapes - preserve them
    if (c === "\\" && i + 1 < pattern.length) {
      result += c + pattern[i + 1];
      i += 2;
      continue;
    }

    // All other characters pass through unchanged
    result += c;
    i++;
  }

  return result;
}

/**
 * Async version of expandVariablesInDoubleQuotedPattern that handles command substitutions.
 */
async function expandVariablesInDoubleQuotedPatternAsync(
  ctx: InterpreterContext,
  content: string,
): Promise<string> {
  let result = "";
  let i = 0;
  let noCloseBrace = false;
  const cmdSubstCache = new Map<number, number>();

  while (i < content.length) {
    const c = content[i];

    // Handle backslash escapes
    if (c === "\\" && i + 1 < content.length) {
      const next = content[i + 1];
      // In double quotes, only $, `, \, ", and newline are special after \
      if (next === "$" || next === "`" || next === "\\" || next === '"') {
        result += next;
        i += 2;
        continue;
      }
      // Other escapes pass through as-is
      result += c;
      i++;
      continue;
    }

    // Handle command substitution: $(...)
    if (c === "$" && i + 1 < content.length && content[i + 1] === "(") {
      const closeIdx = findCommandSubstitutionEnd(
        content,
        i + 1,
        cmdSubstCache,
      );
      if (closeIdx !== -1) {
        const commandStr = content.slice(i + 2, closeIdx);
        const output = await executeCommandSubstitutionFromString(
          ctx,
          commandStr,
        );
        result += output;
        i = closeIdx + 1;
        continue;
      }
    }

    // Handle backtick command substitution: `...`
    if (c === "`") {
      const closeIdx = content.indexOf("`", i + 1);
      if (closeIdx !== -1) {
        const commandStr = content.slice(i + 1, closeIdx);
        const output = await executeCommandSubstitutionFromString(
          ctx,
          commandStr,
        );
        result += output;
        i = closeIdx + 1;
        continue;
      }
    }

    // Handle variable references: $var or ${var}
    if (c === "$") {
      if (i + 1 < content.length) {
        const next = content[i + 1];
        if (next === "{") {
          if (!noCloseBrace) {
            // ${var} form - find matching }
            const closeIdx = content.indexOf("}", i + 2);
            if (closeIdx !== -1) {
              const varName = content.slice(i + 2, closeIdx);
              result += ctx.state.env.get(varName) ?? "";
              i = closeIdx + 1;
              continue;
            }
            noCloseBrace = true;
          }
        } else if (/[a-zA-Z_]/.test(next)) {
          // $var form - read variable name
          let end = i + 1;
          while (end < content.length && /[a-zA-Z0-9_]/.test(content[end])) {
            end++;
          }
          const varName = content.slice(i + 1, end);
          result += ctx.state.env.get(varName) ?? "";
          i = end;
          continue;
        }
      }
    }

    // All other characters pass through unchanged
    result += c;
    i++;
  }

  return result;
}
