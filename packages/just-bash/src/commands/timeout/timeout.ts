import { combineAbortSignals } from "../../abort-signals.js";
import { latin1FromBytes } from "../../encoding.js";
import { shellJoinArgs } from "../../helpers/shell-quote.js";
import { _clearTimeout, _setTimeout } from "../../timers.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";
import { parseDuration } from "../duration.js";
import { showHelp, unknownOption } from "../help.js";

const timeoutHelp = {
  name: "timeout",
  summary: "run a command with a time limit",
  usage: "timeout [OPTION] DURATION COMMAND [ARG]...",
  description: `Start COMMAND, and kill it if still running after DURATION.

DURATION is a number with optional suffix:
  s - seconds (default)
  m - minutes
  h - hours
  d - days`,
  options: [
    "-k, --kill-after=DURATION  send KILL signal after DURATION if still running",
    "-s, --signal=SIGNAL        specify signal to send (default: TERM)",
    "    --preserve-status      exit with same status as COMMAND, even on timeout",
    "    --foreground           run command in foreground",
    "    --help                 display this help and exit",
  ],
};

export const timeoutCommand: RuntimeCommand = {
  name: "timeout",

  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    let commandStart = 0;

    // Parse timeout options
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];

      if (arg === "--help") {
        // Only handle help before DURATION; later arguments belong to COMMAND.
        return showHelp(timeoutHelp);
      } else if (arg === "--") {
        // End option parsing; the next argument is DURATION.
        commandStart = i + 1;
        break;
      } else if (arg === "--preserve-status") {
        // Accepted but not implemented (always exits 124 on timeout)
        commandStart = i + 1;
      } else if (arg === "--foreground") {
        // Ignored in virtual env
        commandStart = i + 1;
      } else if (arg === "-k" || arg === "--kill-after") {
        // Skip the duration argument
        i++;
        commandStart = i + 1;
      } else if (arg.startsWith("--kill-after=")) {
        commandStart = i + 1;
      } else if (arg === "-s" || arg === "--signal") {
        // Skip the signal argument
        i++;
        commandStart = i + 1;
      } else if (arg.startsWith("--signal=")) {
        commandStart = i + 1;
      } else if (arg === "--") {
        commandStart = i + 1;
        break;
      } else if (arg.startsWith("--")) {
        return unknownOption("timeout", arg);
      } else if (arg.startsWith("-") && arg.length > 1) {
        // Could be -k or -s with combined value
        if (arg.startsWith("-k")) {
          commandStart = i + 1;
        } else if (arg.startsWith("-s")) {
          commandStart = i + 1;
        } else {
          return unknownOption("timeout", arg);
        }
      } else {
        // First non-option is the duration
        commandStart = i;
        break;
      }
    }

    const remainingArgs = args.slice(commandStart);

    if (remainingArgs.length === 0) {
      return {
        stdout: "",
        stderr: "timeout: missing operand\n",
        exitCode: 1,
      };
    }

    // Parse duration
    const durationStr = remainingArgs[0];
    const durationMs = parseDuration(durationStr);

    if (durationMs === null) {
      return {
        stdout: "",
        stderr: `timeout: invalid time interval '${durationStr}'\n`,
        exitCode: 1,
      };
    }

    // Get command to execute
    const commandArgs = remainingArgs.slice(1);
    if (commandArgs.length === 0) {
      return {
        stdout: "",
        stderr: "timeout: missing operand\n",
        exitCode: 1,
      };
    }

    // Need exec function to run subcommand
    if (!ctx.exec) {
      return {
        stdout: "",
        stderr: "timeout: exec not available\n",
        exitCode: 1,
      };
    }

    // Use AbortController for cooperative cancellation.
    // When the timeout fires, the signal is aborted, causing the interpreter
    // to stop at the next statement boundary — no post-timeout side effects.
    if (ctx.signal?.aborted) {
      return {
        stdout: "",
        stderr: "",
        exitCode: 124,
      };
    }

    const controller = new AbortController();
    const combinedAbort = combineAbortSignals(ctx.signal, controller.signal);

    let timerId: ReturnType<typeof _setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    let execPromise:
      | Promise<{ timedOut: false; result: ExecResult }>
      | undefined;
    let execSettled = false;
    try {
      const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
        abortListener = () => resolve({ timedOut: true });
        if (combinedAbort.signal?.aborted) {
          resolve({ timedOut: true });
          return;
        }
        combinedAbort.signal?.addEventListener("abort", abortListener, {
          once: true,
        });
        timerId = _setTimeout(() => {
          controller.abort();
        }, durationMs);
      });

      execPromise = ctx
        .exec(shellJoinArgs([commandArgs[0]]), {
          cwd: ctx.cwd,
          signal: combinedAbort.signal,
          stdin: latin1FromBytes(ctx.stdin),
          // ctx.stdin is already byte-shaped — forward verbatim.
          stdinKind: "bytes",
          args: commandArgs.slice(1),
        })
        .then(
          (result) => {
            execSettled = true;
            return { timedOut: false as const, result };
          },
          (error: unknown) => {
            execSettled = true;
            throw error;
          },
        );

      const outcome = await Promise.race([timeoutPromise, execPromise]);

      if (outcome.timedOut) {
        // Cancellation is cooperative. Do not let the public execution scope
        // close while the child pipeline is still unwinding: late accounting,
        // output, or side effects would otherwise escape the timeout result.
        // Built-in commands and worker bridges are required to settle when
        // their signal aborts.
        await execPromise.catch(() => undefined);
        return {
          stdout: "",
          stderr: "",
          exitCode: 124,
        };
      }

      return outcome.result;
    } finally {
      if (timerId !== undefined) {
        _clearTimeout(timerId);
      }
      if (abortListener) {
        combinedAbort.signal?.removeEventListener("abort", abortListener);
      }
      if (execPromise && !execSettled) {
        controller.abort();
        await execPromise.catch(() => undefined);
      }
      combinedAbort.cleanup();
    }
  },
};

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "timeout",
  flags: [
    { flag: "-k", type: "value", valueHint: "string" },
    { flag: "-s", type: "value", valueHint: "string" },
    { flag: "--preserve-status", type: "boolean" },
    { flag: "--foreground", type: "boolean" },
  ],
  needsArgs: true,
  minArgs: 2,
};
