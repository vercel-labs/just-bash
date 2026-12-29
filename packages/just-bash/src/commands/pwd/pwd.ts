import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";

export const pwdCommand: RuntimeCommand = {
  name: "pwd",

  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    // Parse options
    let usePhysical = false;

    for (const arg of args) {
      if (arg === "-P") {
        usePhysical = true;
      } else if (arg === "-L") {
        usePhysical = false;
      } else if (arg === "--") {
        // End of options
        break;
      } else if (arg.startsWith("-")) {
      }
    }

    let pwd = ctx.cwd;

    if (usePhysical) {
      // -P: resolve all symlinks to get physical path
      try {
        pwd = await ctx.fs.realpath(ctx.cwd);
      } catch (error) {
        rethrowFatalExecutionError(error);
        // If realpath fails, fall back to current cwd
        // This matches bash behavior
      }
    }

    return {
      stdout: `${pwd}\n`,
      stderr: "",
      exitCode: 0,
    };
  },
};

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "pwd",
  flags: [
    { flag: "-P", type: "boolean" },
    { flag: "-L", type: "boolean" },
  ],
};
