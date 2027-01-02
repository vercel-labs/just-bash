import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import { sanitizeErrorMessage } from "../../fs/sanitize-error.js";
import { createUserRegex } from "../../regex/index.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";
import { breToEre } from "../sed/sed-regex.js";

/**
 * expr - evaluate expressions
 *
 * Basic implementation supporting arithmetic operations and string operations.
 */
export const exprCommand: RuntimeCommand = {
  name: "expr",

  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    if (args.length === 0) {
      return {
        stdout: "",
        stderr: "expr: missing operand\n",
        exitCode: 2,
      };
    }

    try {
      const result = evaluateExpr(args, (units) =>
        ctx.executionScope?.consumeWork(units, "expr index"),
      );
      // expr returns 1 if result is 0 or empty, 0 otherwise
      const exitCode = result === "0" || result === "" ? 1 : 0;
      return {
        stdout: `${result}\n`,
        stderr: "",
        exitCode,
      };
    } catch (error) {
      rethrowFatalExecutionError(error);
      const message = sanitizeErrorMessage((error as Error).message);
      return {
        stdout: "",
        stderr: `expr: ${message}\n`,
        exitCode: 2,
      };
    }
  },
};

/**
 * Match a BRE at the start of a string: the text of \(...\) when the pattern
 * has a group (empty if it did not take part), otherwise the match length.
 */
function matchBre(str: string, pattern: string): string {
  const ere = breToEre(pattern);
  const match = createUserRegex(`^(?:${ere})`).match(str);
  // A group that did not take part is undefined or null, depending on the engine
  if (typeof match?.[1] === "string") return match[1];
  // The empty alternative always matches, so the result lists every group.
  const groups = createUserRegex(`(?:${ere})|`).match("");
  if (groups && groups.length > 1) return "";
  return String(match ? match[0].length : 0);
}

function evaluateExpr(
  args: string[],
  consumeWork: (units: number) => void,
): string {
  // Simple single operand case
  if (args.length === 1) {
    return args[0];
  }

  // Join and parse expression
  // Handle basic arithmetic: +, -, *, /, %
  // Handle comparison: =, !=, <, >, <=, >=
  // Handle string operations: :, match, substr, index, length

  let i = 0;

  function parseOr(): string {
    let left = parseAnd();
    while (i < args.length && args[i] === "|") {
      i++;
      const right = parseAnd();
      // OR: returns left if non-zero/non-empty, else right
      if (left !== "0" && left !== "") {
        return left;
      }
      left = right;
    }
    return left;
  }

  function parseAnd(): string {
    let left = parseComparison();
    while (i < args.length && args[i] === "&") {
      i++;
      const right = parseComparison();
      // AND: returns left if both non-zero/non-empty, else 0
      if (left === "0" || left === "" || right === "0" || right === "") {
        left = "0";
      }
      // keep left as is if both are truthy
    }
    return left;
  }

  function parseComparison(): string {
    let left = parseAddSub();
    while (i < args.length) {
      const op = args[i];
      if (["=", "!=", "<", ">", "<=", ">="].includes(op)) {
        i++;
        const right = parseAddSub();
        const leftNum = parseInt(left, 10);
        const rightNum = parseInt(right, 10);
        const isNumeric = !Number.isNaN(leftNum) && !Number.isNaN(rightNum);

        let result: boolean;
        if (op === "=") {
          result = isNumeric ? leftNum === rightNum : left === right;
        } else if (op === "!=") {
          result = isNumeric ? leftNum !== rightNum : left !== right;
        } else if (op === "<") {
          result = isNumeric ? leftNum < rightNum : left < right;
        } else if (op === ">") {
          result = isNumeric ? leftNum > rightNum : left > right;
        } else if (op === "<=") {
          result = isNumeric ? leftNum <= rightNum : left <= right;
        } else {
          result = isNumeric ? leftNum >= rightNum : left >= right;
        }
        left = result ? "1" : "0";
      } else {
        break;
      }
    }
    return left;
  }

  function parseAddSub(): string {
    let left = parseMulDiv();
    while (i < args.length) {
      const op = args[i];
      if (op === "+" || op === "-") {
        i++;
        const right = parseMulDiv();
        const leftNum = parseInt(left, 10);
        const rightNum = parseInt(right, 10);
        if (Number.isNaN(leftNum) || Number.isNaN(rightNum)) {
          throw new Error("non-integer argument");
        }
        left = String(op === "+" ? leftNum + rightNum : leftNum - rightNum);
      } else {
        break;
      }
    }
    return left;
  }

  function parseMulDiv(): string {
    let left = parseMatch();
    while (i < args.length) {
      const op = args[i];
      if (op === "*" || op === "/" || op === "%") {
        i++;
        const right = parseMatch();
        const leftNum = parseInt(left, 10);
        const rightNum = parseInt(right, 10);
        if (Number.isNaN(leftNum) || Number.isNaN(rightNum)) {
          throw new Error("non-integer argument");
        }
        if ((op === "/" || op === "%") && rightNum === 0) {
          throw new Error("division by zero");
        }
        if (op === "*") {
          left = String(leftNum * rightNum);
        } else if (op === "/") {
          left = String(Math.trunc(leftNum / rightNum));
        } else {
          left = String(leftNum % rightNum);
        }
      } else {
        break;
      }
    }
    return left;
  }

  function parseMatch(): string {
    let left = parsePrimary();
    while (i < args.length && args[i] === ":") {
      i++;
      left = matchBre(left, parsePrimary());
    }
    return left;
  }

  function parsePrimary(): string {
    if (i >= args.length) {
      throw new Error("syntax error");
    }

    const token = args[i];

    // Handle string functions
    if (token === "match") {
      i++;
      const str = parsePrimary();
      const pattern = parsePrimary();
      return matchBre(str, pattern);
    }

    if (token === "substr") {
      i++;
      const str = parsePrimary();
      const pos = parseInt(parsePrimary(), 10);
      const len = parseInt(parsePrimary(), 10);
      if (Number.isNaN(pos) || Number.isNaN(len)) {
        throw new Error("non-integer argument");
      }
      // expr uses 1-based indexing
      return str.substring(pos - 1, pos - 1 + len);
    }

    if (token === "index") {
      i++;
      const str = parsePrimary();
      const chars = parsePrimary();
      // Build membership once. Calling chars.includes() for every input code
      // unit is quadratic when both operands are attacker controlled.
      consumeWork(chars.length + str.length);
      const characterSet = new Set<string>();
      for (let j = 0; j < chars.length; j++) characterSet.add(chars[j]);
      for (let j = 0; j < str.length; j++) {
        if (characterSet.has(str[j])) {
          return String(j + 1); // 1-based
        }
      }
      return "0";
    }

    if (token === "length") {
      i++;
      const str = parsePrimary();
      return String(str.length);
    }

    if (token === "(") {
      i++;
      const result = parseOr();
      if (i >= args.length || args[i] !== ")") {
        throw new Error("syntax error");
      }
      i++;
      return result;
    }

    i++;
    return token;
  }

  const result = parseOr();
  if (i !== args.length) {
    throw new Error("syntax error");
  }
  return result;
}

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "expr",
  flags: [],
  needsArgs: true,
};
