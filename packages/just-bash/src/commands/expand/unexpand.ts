/**
 * unexpand - convert spaces to tabs
 *
 * Usage: unexpand [OPTION]... [FILE]...
 *
 * Convert blanks in each FILE to TABs, writing to standard output.
 * If no FILE is specified, standard input is read.
 */

import { BoundedStringBuilder } from "../../bounded-builder.js";
import { decodeBytesToUtf8 } from "../../encoding.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";
import { hasHelpFlag, showHelp, unknownOption } from "../help.js";

const unexpandHelp = {
  name: "unexpand",
  summary: "convert spaces to tabs",
  usage: "unexpand [OPTION]... [FILE]...",
  description:
    "Convert blanks in each FILE to TABs, writing to standard output. If no FILE is specified, standard input is read.",
  options: [
    "-t N        Use N spaces per tab (default: 8)",
    "-t LIST     Use comma-separated list of tab stops",
    "-a          Convert all sequences of blanks (not just leading)",
  ],
  examples: [
    "unexpand file.txt           # Convert leading spaces to tabs",
    "unexpand -a file.txt        # Convert all space sequences",
    "unexpand -t 4 file.txt      # Use 4-space tabs",
  ],
};

interface UnexpandOptions {
  tabStops: number[];
  allBlanks: boolean;
}

/**
 * Parse tab stop specification. Can be:
 * - A single number: "4" -> use that as uniform tab width
 * - A comma-separated list: "4,8,12" -> explicit tab stop positions
 */
function parseTabStops(
  spec: string,
  maxTabStop: number,
  maxStops: number,
): number[] | null {
  const parts = spec.split(",").map((s) => s.trim());
  if (parts.length > maxStops) return null;
  const stops: number[] = [];

  for (const part of parts) {
    const num = /^\d+$/.test(part) ? Number(part) : Number.NaN;
    if (!Number.isSafeInteger(num) || num < 1 || num > maxTabStop) {
      return null;
    }
    stops.push(num);
  }

  // Validate that stops are in ascending order
  for (let i = 1; i < stops.length; i++) {
    if (stops[i] <= stops[i - 1]) {
      return null;
    }
  }

  return stops;
}

/**
 * Get the next tab stop position from current column.
 * Returns the tab stop column, or -1 if no valid tab stop.
 */
function getNextTabStop(column: number, tabStops: number[]): number {
  if (tabStops.length === 1) {
    // Single value means uniform tab width
    const tabWidth = tabStops[0];
    return column + (tabWidth - (column % tabWidth));
  }

  // Find the next tab stop position after current column
  for (const stop of tabStops) {
    if (stop > column) {
      return stop;
    }
  }

  // If past all explicit stops, use the last interval
  if (tabStops.length >= 2) {
    const lastInterval =
      tabStops[tabStops.length - 1] - tabStops[tabStops.length - 2];
    const lastStop = tabStops[tabStops.length - 1];
    const stopsAfterLast = Math.floor((column - lastStop) / lastInterval) + 1;
    return lastStop + stopsAfterLast * lastInterval;
  }

  return -1;
}

function unexpandLine(line: string, options: UnexpandOptions): string {
  const { tabStops, allBlanks } = options;
  let result = "";
  let column = 0;
  let spaceRun = "";
  let spaceRunStart = 0;
  let inLeadingBlanks = true;

  const flushSpaces = (): void => {
    if (spaceRun.length === 0) return;

    // Only convert if we started at a position where conversion makes sense
    // and we end at (or past) a tab stop
    const endColumn = spaceRunStart + spaceRun.length;

    if (!allBlanks && !inLeadingBlanks) {
      // Only leading blanks mode - output spaces as-is
      result += spaceRun;
      spaceRun = "";
      return;
    }

    // Try to convert to tabs
    let currentPos = spaceRunStart;
    let converted = "";

    while (currentPos < endColumn) {
      const nextStop = getNextTabStop(currentPos, tabStops);
      if (nextStop <= endColumn && nextStop > currentPos) {
        // We can replace spaces up to nextStop with a tab
        converted += "\t";
        currentPos = nextStop;
      } else {
        // Remaining spaces can't form a complete tab
        break;
      }
    }

    // Add any remaining spaces
    const remaining = endColumn - currentPos;
    if (remaining > 0) {
      converted += " ".repeat(remaining);
    }

    result += converted;
    spaceRun = "";
  };

  for (const char of line) {
    if (char === " ") {
      if (spaceRun.length === 0) {
        spaceRunStart = column;
      }
      spaceRun += char;
      column++;
    } else if (char === "\t") {
      flushSpaces();
      result += char;
      // Move to next tab stop
      column = getNextTabStop(column, tabStops);
    } else {
      flushSpaces();
      result += char;
      column++;
      inLeadingBlanks = false;
    }
  }

  flushSpaces();
  return result;
}

function processContent(
  content: string,
  options: UnexpandOptions,
  output: BoundedStringBuilder,
): void {
  if (content === "") {
    return;
  }

  const lines = content.split("\n");
  const hasTrailingNewline =
    content.endsWith("\n") && lines[lines.length - 1] === "";
  if (hasTrailingNewline) {
    lines.pop();
  }

  for (let i = 0; i < lines.length; i++) {
    if (i > 0) output.append("\n");
    output.append(unexpandLine(lines[i], options));
  }
  if (hasTrailingNewline) {
    output.append("\n");
  }
}

export const unexpand: RuntimeCommand = {
  name: "unexpand",
  execute: async (
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> => {
    if (hasHelpFlag(args)) {
      return showHelp(unexpandHelp);
    }

    const options: UnexpandOptions = {
      tabStops: [8],
      allBlanks: false,
    };

    const files: string[] = [];
    const maxTabStop = Math.min(
      ctx.limits.maxStringLength,
      ctx.limits.maxOutputSize,
    );
    const maxStops = ctx.limits.maxArrayElements;
    let i = 0;

    while (i < args.length) {
      const arg = args[i];

      if (arg === "-t" && i + 1 < args.length) {
        const stops = parseTabStops(args[i + 1], maxTabStop, maxStops);
        if (!stops) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `unexpand: invalid tab size: '${args[i + 1]}'\n`,
          };
        }
        options.tabStops = stops;
        i += 2;
      } else if (arg.startsWith("-t") && arg.length > 2) {
        const stops = parseTabStops(arg.slice(2), maxTabStop, maxStops);
        if (!stops) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `unexpand: invalid tab size: '${arg.slice(2)}'\n`,
          };
        }
        options.tabStops = stops;
        i++;
      } else if (arg === "--tabs" && i + 1 < args.length) {
        const stops = parseTabStops(args[i + 1], maxTabStop, maxStops);
        if (!stops) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `unexpand: invalid tab size: '${args[i + 1]}'\n`,
          };
        }
        options.tabStops = stops;
        i += 2;
      } else if (arg.startsWith("--tabs=")) {
        const stops = parseTabStops(arg.slice(7), maxTabStop, maxStops);
        if (!stops) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `unexpand: invalid tab size: '${arg.slice(7)}'\n`,
          };
        }
        options.tabStops = stops;
        i++;
      } else if (arg === "-a" || arg === "--all") {
        options.allBlanks = true;
        i++;
      } else if (arg === "--") {
        files.push(...args.slice(i + 1));
        break;
      } else if (arg.startsWith("-") && arg !== "-") {
        return unknownOption("unexpand", arg);
      } else {
        files.push(arg);
        i++;
      }
    }

    const output = new BoundedStringBuilder(
      Math.min(ctx.limits.maxOutputSize, ctx.limits.maxStringLength),
      "unexpand",
    );

    if (files.length === 0) {
      // unexpand counts column positions for tab-stop math; decode bytes so
      // a multibyte char doesn't pretend to be several columns wide.
      const input = decodeBytesToUtf8(ctx.stdin) ?? "";
      processContent(input, options, output);
    } else {
      for (const file of files) {
        const filePath = ctx.fs.resolvePath(ctx.cwd, file);
        const content = await ctx.fs.readFile(filePath);
        if (content === null) {
          return {
            exitCode: 1,
            stdout: output.build(),
            stderr: `unexpand: ${file}: No such file or directory\n`,
          };
        }
        processContent(content, options, output);
      }
    }

    // unexpand emits text; the pipeline handles encoding.
    return {
      exitCode: 0,
      stdout: output.build(),
      stderr: "",
    };
  },
};

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "unexpand",
  flags: [
    { flag: "-t", type: "value", valueHint: "number" },
    { flag: "-a", type: "boolean" },
  ],
  stdinType: "text",
  needsFiles: true,
};
