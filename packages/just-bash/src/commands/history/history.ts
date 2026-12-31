import { BoundedStringBuilder } from "../../bounded-builder.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";
import { safeJsonParseArray } from "../../utils/json.js";
import { hasHelpFlag, showHelp } from "../help.js";

const historyHelp = {
  name: "history",
  summary: "display command history",
  usage: "history [n]",
  options: [
    "-c      clear the history list",
    "    --help display this help and exit",
  ],
};

// History is stored in the environment as JSON
const HISTORY_KEY = "BASH_HISTORY";

function formatHistoryEntry(entry: unknown): string | null {
  if (typeof entry === "string") {
    return entry;
  }
  if (typeof entry === "number" || typeof entry === "boolean") {
    return String(entry);
  }
  return null;
}

export const historyCommand: RuntimeCommand = {
  name: "history",

  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    if (hasHelpFlag(args)) {
      return showHelp(historyHelp);
    }

    // Handle -c (clear) before reading or parsing BASH_HISTORY
    if (args[0] === "-c") {
      ctx.env.set(HISTORY_KEY, "[]");
      return { stdout: "", stderr: "", exitCode: 0 };
    }

    // Parse history from environment; reject non-arrays (e.g. {"length": 1e8})
    const historyStr = ctx.env.get(HISTORY_KEY) || "[]";
    let history: unknown[];
    try {
      history =
        safeJsonParseArray(historyStr, {
          maxLength: ctx.limits.maxStringLength,
          maxElements: ctx.limits.maxArrayElements,
        }) ?? [];
    } catch (error) {
      rethrowFatalExecutionError(error);
      history = [];
    }

    // Get optional count
    let count = history.length;
    if (args[0] && /^\d+$/.test(args[0])) {
      const parsedCount = Number.parseInt(args[0], 10);
      count = Number.isSafeInteger(parsedCount)
        ? Math.min(parsedCount, history.length)
        : history.length;
    }

    // Display history within output/string and execution-work limits
    const start = history.length - count;
    const outputLimit = Math.min(
      ctx.limits.maxOutputSize,
      ctx.limits.maxStringLength,
    );
    const out = new BoundedStringBuilder(outputLimit, "history");
    for (let i = start; i < history.length; i++) {
      ctx.executionScope?.consumeWork(1, "history");
      ctx.executionScope?.throwIfAborted("history");
      const entry = formatHistoryEntry(history[i]);
      if (entry === null) {
        continue;
      }
      const lineNum = (i + 1).toString().padStart(5, " ");
      out.append(`${lineNum}  ${entry}\n`);
    }

    return { stdout: out.build(), stderr: "", exitCode: 0 };
  },
};

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "history",
  flags: [{ flag: "-c", type: "boolean" }],
};
