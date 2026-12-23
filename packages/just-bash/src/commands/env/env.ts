import { latin1FromBytes } from "../../encoding.js";
import { mapToRecord } from "../../helpers/env.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";
import { hasHelpFlag, showHelp, unknownOption } from "../help.js";

const envHelp = {
  name: "env",
  summary: "run a program in a modified environment",
  usage: "env [OPTION]... [NAME=VALUE]... [COMMAND [ARG]...]",
  options: [
    "-i, --ignore-environment  start with an empty environment",
    "-u NAME, --unset=NAME     remove NAME from the environment",
    "    --help                display this help and exit",
  ],
};

export const envCommand: RuntimeCommand = {
  name: "env",

  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    if (hasHelpFlag(args)) {
      return showHelp(envHelp);
    }

    let ignoreEnv = false;
    const unsetVars: string[] = [];
    const setVars = new Map<string, string>();
    let commandStart = -1;

    // Parse arguments
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];

      if (arg === "-i" || arg === "--ignore-environment") {
        ignoreEnv = true;
      } else if (arg === "-u" && i + 1 < args.length) {
        unsetVars.push(args[++i]);
      } else if (arg.startsWith("-u")) {
        unsetVars.push(arg.slice(2));
      } else if (arg.startsWith("--unset=")) {
        unsetVars.push(arg.slice(8));
      } else if (arg === "--") {
        // End of env options; remaining arguments are NAME=VALUE or COMMAND.
        // In GNU env, after `--`, leading NAME=VALUE still sets vars unless
        // a command starts; if next arg starts with `-`, it is the command name.
        if (i + 1 < args.length) {
          let j = i + 1;
          while (
            j < args.length &&
            args[j].includes("=") &&
            !args[j].startsWith("=")
          ) {
            const eqIdx = args[j].indexOf("=");
            setVars.set(args[j].slice(0, eqIdx), args[j].slice(eqIdx + 1));
            j++;
          }
          if (j < args.length) {
            commandStart = j;
          }
        }
        break;
      } else if (arg.startsWith("--")) {
        return unknownOption("env", arg);
      } else if (arg.startsWith("-") && arg !== "-") {
        // Check for unknown single-char options
        for (const c of arg.slice(1)) {
          if (c !== "i" && c !== "u") {
            return unknownOption("env", `-${c}`);
          }
        }
        if (arg.includes("i")) ignoreEnv = true;
      } else if (arg.includes("=") && commandStart === -1) {
        // NAME=VALUE assignment
        const eqIdx = arg.indexOf("=");
        const name = arg.slice(0, eqIdx);
        const value = arg.slice(eqIdx + 1);
        setVars.set(name, value);
      } else {
        // Start of command
        commandStart = i;
        break;
      }
    }

    // Build the new environment
    let newEnv: Map<string, string>;
    if (ignoreEnv) {
      newEnv = new Map(setVars);
    } else {
      newEnv = new Map(ctx.env);
      // Unset variables
      for (const name of unsetVars) {
        newEnv.delete(name);
      }
      // Set new variables
      for (const [name, value] of setVars) {
        newEnv.set(name, value);
      }
    }

    // If no command, just print environment
    if (commandStart === -1) {
      const lines: string[] = [];
      for (const [key, value] of newEnv) {
        lines.push(`${key}=${value}`);
      }
      return {
        stdout: lines.join("\n") + (lines.length > 0 ? "\n" : ""),
        stderr: "",
        exitCode: 0,
      };
    }

    // Execute command with modified environment
    if (!ctx.exec) {
      return {
        stdout: "",
        stderr: "env: command execution not supported in this context\n",
        exitCode: 1,
      };
    }

    // Build command line
    // Use 'command' prefix to bypass shell keywords (like 'time')
    // This ensures we run the actual command, not the shell keyword
    const cmdArgs = args.slice(commandStart);

    // Execute with explicitly provided environment so untrusted values never
    // get reparsed as shell source via assignment prefixes. Prefix `--` so
    // command names starting with `-` (e.g. `-v`, `-p`) cannot be interpreted
    // as flags to the `command` builtin.
    return ctx.exec("command", {
      cwd: ctx.cwd,
      env: mapToRecord(newEnv),
      replaceEnv: true,
      stdin: latin1FromBytes(ctx.stdin),
      // ctx.stdin is already byte-shaped — forward verbatim.
      stdinKind: "bytes",
      signal: ctx.signal,
      args: ["--", ...cmdArgs],
    });
  },
};

const printenvHelp = {
  name: "printenv",
  summary: "print all or part of environment",
  usage: "printenv [OPTION]... [VARIABLE]...",
  options: ["    --help       display this help and exit"],
};

export const printenvCommand: RuntimeCommand = {
  name: "printenv",

  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    if (hasHelpFlag(args)) {
      return showHelp(printenvHelp);
    }

    const vars = args.filter((arg) => !arg.startsWith("-"));

    if (vars.length === 0) {
      // Print all
      const lines: string[] = [];
      for (const [key, value] of ctx.env) {
        lines.push(`${key}=${value}`);
      }
      return {
        stdout: lines.join("\n") + (lines.length > 0 ? "\n" : ""),
        stderr: "",
        exitCode: 0,
      };
    }

    // Print specific variables
    const lines: string[] = [];
    let exitCode = 0;
    for (const varName of vars) {
      const value = ctx.env.get(varName);
      if (value !== undefined) {
        lines.push(value);
      } else {
        exitCode = 1;
      }
    }

    return {
      stdout: lines.join("\n") + (lines.length > 0 ? "\n" : ""),
      stderr: "",
      exitCode,
    };
  },
};

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "env",
  flags: [
    { flag: "-i", type: "boolean" },
    { flag: "-u", type: "value", valueHint: "string" },
  ],
};

export const printenvFlagsForFuzzing: CommandFuzzInfo = {
  name: "printenv",
  flags: [],
};
