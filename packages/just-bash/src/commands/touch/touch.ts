import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import { dirname } from "../../fs/path-utils.js";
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
import { unknownOption } from "../help.js";

/**
 * Parse a date string in various formats supported by touch -d
 * Supports:
 * - YYYY/MM/DD or YYYY-MM-DD
 * - YYYY/MM/DD HH:MM:SS or YYYY-MM-DD HH:MM:SS
 * - ISO 8601 format
 */
function parseDateString(dateStr: string): Date | null {
  // Try common date formats
  // Replace / with - for consistency
  const normalized = dateStr.replace(/\//g, "-");

  // Try parsing as ISO 8601 or simple date
  let date = new Date(normalized);
  if (!Number.isNaN(date.getTime())) {
    return date;
  }

  // Try YYYY-MM-DD format (Date constructor may interpret as UTC)
  const dateMatch = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateMatch) {
    const [, year, month, day] = dateMatch;
    date = new Date(
      Number.parseInt(year, 10),
      Number.parseInt(month, 10) - 1,
      Number.parseInt(day, 10),
    );
    if (!Number.isNaN(date.getTime())) {
      return date;
    }
  }

  // Try YYYY-MM-DD HH:MM:SS format
  const dateTimeMatch = normalized.match(
    /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/,
  );
  if (dateTimeMatch) {
    const [, year, month, day, hour, minute, second] = dateTimeMatch;
    date = new Date(
      Number.parseInt(year, 10),
      Number.parseInt(month, 10) - 1,
      Number.parseInt(day, 10),
      Number.parseInt(hour, 10),
      Number.parseInt(minute, 10),
      Number.parseInt(second, 10),
    );
    if (!Number.isNaN(date.getTime())) {
      return date;
    }
  }

  return null;
}

/**
 * Why a new file cannot be created at `path`, judged by its parent directory.
 * writeFile creates missing parents, so touch has to ask before it writes.
 * Any other lookup failure returns undefined and is left to the write.
 */
async function getParentError(
  ctx: RuntimeCommandContext,
  path: string,
): Promise<string | undefined> {
  const parent = dirname(path);
  // The default cwd is not created on a filesystem without sync writes, such as
  // ReadWriteFs, so a file directly in the cwd is always left to the write.
  if (parent === ctx.cwd) return undefined;

  try {
    const stat = await ctx.fs.stat(parent);
    return stat.isDirectory ? undefined : "Not a directory";
  } catch (error) {
    rethrowFatalExecutionError(error);
    const code = getErrorCode(error);
    if (code === "ENOTDIR") return "Not a directory";
    if (code === "ELOOP") return "Too many levels of symbolic links";
    if (code !== "ENOENT") return undefined;
  }

  // A filesystem may report a path below a file as missing, so find the deepest
  // ancestor that exists and check whether it is a file. Everything above an
  // existing path exists too, so a binary search finds it in a few lookups
  // however deep the path is.
  const names = parent.split("/");
  let existing = 1;
  let missing = names.length;
  let isDirectory = true;
  while (missing - existing > 1) {
    const middle = Math.floor((existing + missing) / 2);
    try {
      const stat = await ctx.fs.stat(names.slice(0, middle).join("/"));
      isDirectory = stat.isDirectory;
      existing = middle;
    } catch (error) {
      rethrowFatalExecutionError(error);
      const code = getErrorCode(error);
      if (code === "ELOOP") return "Too many levels of symbolic links";
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
      missing = middle;
    }
  }
  return isDirectory ? "No such file or directory" : "Not a directory";
}

export const touchCommand: RuntimeCommand = {
  name: "touch",

  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    const files: string[] = [];
    let dateStr: string | null = null;
    let noCreate = false;

    // Parse arguments
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];

      if (arg === "--") {
        // Rest are files
        files.push(...args.slice(i + 1));
        break;
      } else if (arg === "-d" || arg === "--date") {
        // -d DATE or --date=DATE
        if (i + 1 >= args.length) {
          return {
            stdout: "",
            stderr: "touch: option requires an argument -- 'd'\n",
            exitCode: 1,
          };
        }
        dateStr = args[++i];
      } else if (arg.startsWith("--date=")) {
        dateStr = arg.slice("--date=".length);
      } else if (arg === "-c" || arg === "--no-create") {
        noCreate = true;
      } else if (arg === "-a" || arg === "-m" || arg === "-r" || arg === "-t") {
        // Silently ignore -a (access time only), -m (modify time only),
        // -r (reference file), -t (timestamp format) for now
        if (arg === "-r" || arg === "-t") {
          // These take an argument
          i++;
        }
      } else if (arg.startsWith("--")) {
        return unknownOption("touch", arg);
      } else if (arg.startsWith("-") && arg.length > 1) {
        // Check for combined short options like -cm
        let skipNext = false;
        for (const char of arg.slice(1)) {
          if (char === "c") {
            noCreate = true;
          } else if (char === "a" || char === "m") {
            // Silently ignore
          } else if (char === "d") {
            // -d requires next argument
            if (i + 1 >= args.length) {
              return {
                stdout: "",
                stderr: "touch: option requires an argument -- 'd'\n",
                exitCode: 1,
              };
            }
            dateStr = args[++i];
            skipNext = true;
            break;
          } else if (char === "r" || char === "t") {
            // Skip next argument
            i++;
            skipNext = true;
            break;
          } else {
            return unknownOption("touch", `-${char}`);
          }
        }
        if (skipNext) continue;
      } else {
        files.push(arg);
      }
    }

    if (files.length === 0) {
      return {
        stdout: "",
        stderr: "touch: missing file operand\n",
        exitCode: 1,
      };
    }

    // Parse the date if provided
    let targetTime: Date | null = null;
    if (dateStr !== null) {
      targetTime = parseDateString(dateStr);
      if (targetTime === null) {
        return {
          stdout: "",
          stderr: `touch: invalid date format '${dateStr}'\n`,
          exitCode: 1,
        };
      }
    }

    let stderr = "";
    let exitCode = 0;

    for (const file of files) {
      try {
        const fullPath = ctx.fs.resolvePath(ctx.cwd, file);
        const exists = await ctx.fs.exists(fullPath);

        if (!exists) {
          if (noCreate) {
            // -c: don't create, just skip
            continue;
          }
          const parentError = await getParentError(ctx, fullPath);
          if (parentError) {
            stderr += `touch: cannot touch '${file}': ${parentError}\n`;
            exitCode = 1;
            continue;
          }
          await ctx.fs.writeFile(fullPath, "");
        }

        // Update timestamp if we have utimes support
        const mtime = targetTime ?? new Date();
        await ctx.fs.utimes(fullPath, mtime, mtime);
      } catch (error) {
        rethrowFatalExecutionError(error);
        stderr += `touch: cannot touch '${file}': ${sanitizeErrorMessage(getErrorMessage(error))}\n`;
        exitCode = 1;
      }
    }

    return { stdout: "", stderr, exitCode };
  },
};

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "touch",
  flags: [
    { flag: "-c", type: "boolean" },
    { flag: "-a", type: "boolean" },
    { flag: "-m", type: "boolean" },
    { flag: "-d", type: "value", valueHint: "string" },
  ],
  needsArgs: true,
};
