import { sanitizeErrorMessage } from "../../fs/sanitize-error.js";
import {
  getErrorCode,
  getErrorMessage,
} from "../../interpreter/helpers/errors.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";
import { parseArgs } from "../../utils/args.js";

const argDefs = {
  recursive: { short: "r", long: "recursive", type: "boolean" as const },
  recursiveUpper: { short: "R", type: "boolean" as const },
  force: { short: "f", long: "force", type: "boolean" as const },
  verbose: { short: "v", long: "verbose", type: "boolean" as const },
};

const RM_ERROR_REASONS = new Map<string, string>([
  ["EACCES", "Permission denied"],
  ["EBUSY", "Device or resource busy"],
  ["EIO", "Input/output error"],
  ["EISDIR", "Is a directory"],
  ["ENOENT", "No such file or directory"],
  ["ENOTDIR", "Not a directory"],
  ["ENOTEMPTY", "Directory not empty"],
  ["EPERM", "Operation not permitted"],
  ["EROFS", "Read-only file system"],
]);

function isMissingOperand(error: unknown): boolean {
  const message = getErrorMessage(error);
  const codes = [getErrorCode(error), /^(E[A-Z]+)\b/.exec(message)?.[1]];
  if (codes.some((code) => code !== undefined)) {
    return codes.some((code) => code === "ENOENT" || code === "ENOTDIR");
  }
  return message.includes("no such file");
}

export const rmCommand: RuntimeCommand = {
  name: "rm",

  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    const parsed = parseArgs("rm", args, argDefs);
    if (!parsed.ok) return parsed.error;

    const recursive =
      parsed.result.flags.recursive || parsed.result.flags.recursiveUpper;
    const force = parsed.result.flags.force;
    const verbose = parsed.result.flags.verbose;
    const paths = parsed.result.positional;

    if (paths.length === 0) {
      if (force) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return {
        stdout: "",
        stderr: "rm: missing operand\n",
        exitCode: 1,
      };
    }

    let stdout = "";
    let stderr = "";
    let exitCode = 0;

    for (const path of paths) {
      try {
        const fullPath = ctx.fs.resolvePath(ctx.cwd, path);
        const stat = await ctx.fs.stat(fullPath);
        if (stat.isDirectory && !recursive) {
          stderr += `rm: cannot remove '${path}': Is a directory\n`;
          exitCode = 1;
          continue;
        }
        await ctx.fs.rm(fullPath, { recursive, force });
        if (verbose) {
          stdout += `removed '${path}'\n`;
        }
      } catch (error) {
        if (force && isMissingOperand(error)) {
          continue;
        }
        const code = getErrorCode(error);
        const message = getErrorMessage(error);
        const reason = code && RM_ERROR_REASONS.get(code);
        if (reason) {
          stderr += `rm: cannot remove '${path}': ${reason}\n`;
        } else if (
          message.includes("ENOENT") ||
          message.includes("no such file")
        ) {
          stderr += `rm: cannot remove '${path}': No such file or directory\n`;
        } else if (
          message.includes("ENOTEMPTY") ||
          message.includes("not empty")
        ) {
          stderr += `rm: cannot remove '${path}': Directory not empty\n`;
        } else {
          stderr += `rm: cannot remove '${path}': ${sanitizeErrorMessage(message)}\n`;
        }
        exitCode = 1;
      }
    }

    return { stdout, stderr, exitCode };
  },
};

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "rm",
  flags: [
    { flag: "-r", type: "boolean" },
    { flag: "-R", type: "boolean" },
    { flag: "-f", type: "boolean" },
    { flag: "-v", type: "boolean" },
  ],
  needsArgs: true,
};
