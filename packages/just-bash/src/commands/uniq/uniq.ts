import { BoundedStringBuilder } from "../../bounded-builder.js";
import { decodeBytesToUtf8, latin1FromBytes } from "../../encoding.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";
import { parseArgs } from "../../utils/args.js";
import { readAndConcat } from "../../utils/file-reader.js";
import { hasHelpFlag, showHelp } from "../help.js";

const uniqHelp = {
  name: "uniq",
  summary: "report or omit repeated lines",
  usage: "uniq [OPTION]... [INPUT [OUTPUT]]",
  options: [
    "-c, --count        prefix lines by the number of occurrences",
    "-d, --repeated     only print duplicate lines",
    "-i, --ignore-case  ignore case when comparing",
    "-u, --unique       only print unique lines",
    "    --help         display this help and exit",
  ],
};

const argDefs = {
  count: { short: "c", long: "count", type: "boolean" as const },
  duplicatesOnly: { short: "d", long: "repeated", type: "boolean" as const },
  uniqueOnly: { short: "u", long: "unique", type: "boolean" as const },
  ignoreCase: { short: "i", long: "ignore-case", type: "boolean" as const },
};

export const uniqCommand: RuntimeCommand = {
  name: "uniq",
  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    if (hasHelpFlag(args)) {
      return showHelp(uniqHelp);
    }

    const parsed = parseArgs("uniq", args, argDefs);
    if (!parsed.ok) return parsed.error;

    const { count, duplicatesOnly, uniqueOnly, ignoreCase } =
      parsed.result.flags;
    const files = parsed.result.positional;

    // Read from files or stdin. With -i / --ignore-case the comparator
    // calls `.toLowerCase` (Unicode-aware in JS); on a latin1 byte buffer
    // that would mutate UTF-8 leading bytes (0xC0-0xDE → 0xE0-0xFE),
    // silently corrupting accented characters. Decode in that mode.
    const readResult = await readAndConcat(ctx, files, { cmdName: "uniq" });
    if (!readResult.ok) return readResult.error;
    const content = ignoreCase
      ? decodeBytesToUtf8(readResult.content)
      : latin1FromBytes(readResult.content);

    // Split into lines
    const lines = content.split("\n");

    // Remove last empty element if content ends with newline
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }

    if (lines.length === 0) {
      return { stdout: "", stderr: "", exitCode: 0 };
    }

    // Process adjacent duplicates
    const result: Array<{ line: string; count: number }> = [];
    let currentLine = lines[0];
    let currentCount = 1;

    const compareLines = (a: string, b: string): boolean => {
      if (ignoreCase) {
        return a.toLowerCase() === b.toLowerCase();
      }
      return a === b;
    };

    for (let i = 1; i < lines.length; i++) {
      if (compareLines(lines[i], currentLine)) {
        currentCount++;
      } else {
        result.push({ line: currentLine, count: currentCount });
        currentLine = lines[i];
        currentCount = 1;
      }
    }
    result.push({ line: currentLine, count: currentCount });

    // Filter based on options
    let filtered = result;
    if (duplicatesOnly) {
      filtered = result.filter((r) => r.count > 1);
    } else if (uniqueOnly) {
      filtered = result.filter((r) => r.count === 1);
    }

    // Format output within maxOutputSize budget
    const maxOutputBytes = Math.min(
      ctx.limits.maxOutputSize,
      ctx.limits.maxStringLength,
    );
    if (ignoreCase) {
      const output = new BoundedStringBuilder(maxOutputBytes, "uniq");
      for (const { line, count: c } of filtered) {
        output.append(
          count ? `${String(c).padStart(4)} ${line}\n` : `${line}\n`,
        );
      }
      return {
        stdout: output.build(),
        stderr: "",
        exitCode: 0,
      };
    }
    const chunks: string[] = [];
    let outputBytes = 0;
    for (const { line, count: c } of filtered) {
      const entry = count ? `${String(c).padStart(4)} ${line}\n` : `${line}\n`;
      if (entry.length > maxOutputBytes - outputBytes) {
        throw new ExecutionLimitError(
          `uniq: output size limit exceeded (${maxOutputBytes} bytes)`,
          "output_size",
        );
      }
      outputBytes += entry.length;
      chunks.push(entry);
    }
    return {
      stdout: chunks.join(""),
      stderr: "",
      exitCode: 0,
      stdoutKind: "bytes",
      stdoutEncoding: "binary",
    };
  },
};

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "uniq",
  flags: [
    { flag: "-c", type: "boolean" },
    { flag: "-d", type: "boolean" },
    { flag: "-u", type: "boolean" },
    { flag: "-i", type: "boolean" },
  ],
  stdinType: "text",
  needsFiles: true,
};
