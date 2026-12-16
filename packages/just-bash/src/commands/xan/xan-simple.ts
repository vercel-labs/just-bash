/**
 * Simple commands: behead, sample, cat, search, flatmap, fmt
 */

import { checkedAdd } from "../../bounded-builder.js";
import { decodeBytesToUtf8 } from "../../encoding.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";
import { createUserRegex, type RegexLike } from "../../regex/index.js";
import type { ExecResult, RuntimeCommandContext } from "../../types.js";
import { readFiles } from "../../utils/file-reader.js";
import { type EvaluateOptions, evaluate } from "../query-engine/index.js";
import {
  type CsvData,
  type CsvRow,
  createSafeRow,
  DerivedCsvBudget,
  formatCsv,
  formatCsvWithoutHeaders,
  parseCsv,
  readCsvInput,
  safeSetRow,
  toSafeRow,
  toTypedRow,
} from "./csv.js";
import {
  getMoonbladeLimits,
  parseNamedExpressions,
} from "./moonblade-parser.js";
import { moonbladeToJq } from "./moonblade-to-jq.js";

/**
 * Behead: remove header row from CSV (output data rows only)
 * Usage: xan behead [FILE]
 */
export async function cmdBehead(
  args: string[],
  ctx: RuntimeCommandContext,
): Promise<ExecResult> {
  const fileArgs = args.filter((a) => !a.startsWith("-"));

  const { headers, data, error } = await readCsvInput(fileArgs, ctx);
  if (error) return error;

  // Output data rows only (no header)
  if (data.length === 0) {
    return { stdout: "", stderr: "", exitCode: 0 };
  }

  const budget = new DerivedCsvBudget(ctx, "xan behead");
  budget.addRows(data.length, headers.length);

  // xan emits text; the pipeline handles encoding.
  return {
    stdout: formatCsvWithoutHeaders(headers, data, ctx),
    stderr: "",
    exitCode: 0,
  };
}

/**
 * Sample: randomly sample N rows from CSV
 * Usage: xan sample [OPTIONS] <sample-size> [FILE]
 *   --seed SEED    Random seed for reproducibility
 */
export async function cmdSample(
  args: string[],
  ctx: RuntimeCommandContext,
): Promise<ExecResult> {
  let num: number | null = null;
  let seed: number | null = null;
  const fileArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--seed" && i + 1 < args.length) {
      seed = Number.parseInt(args[++i], 10);
    } else if (!arg.startsWith("-")) {
      // First positional arg is sample size, rest are files
      const parsed = Number.parseInt(arg, 10);
      if (num === null && !Number.isNaN(parsed) && parsed > 0) {
        num = parsed;
      } else {
        fileArgs.push(arg);
      }
    }
  }

  if (num === null) {
    return {
      stdout: "",
      stderr: "xan sample: usage: xan sample <sample-size> [FILE]\n",
      exitCode: 1,
    };
  }

  const { headers, data, error } = await readCsvInput(fileArgs, ctx);
  if (error) return error;

  if (data.length <= num) {
    // xan emits text; the pipeline handles encoding.
    return {
      stdout: formatCsv(headers, data, ctx),
      stderr: "",
      exitCode: 0,
    };
  }

  // Simple seeded random (LCG)
  let rng = seed !== null ? seed : Date.now();
  const random = () => {
    rng = (rng * 1103515245 + 12345) & 0x7fffffff;
    return rng / 0x7fffffff;
  };

  // Fisher-Yates shuffle, take first N
  const indices = data.map((_, i) => i);
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }

  const sampled = indices
    .slice(0, num)
    .sort((a, b) => a - b)
    .map((i) => data[i]);

  // xan emits text; the pipeline handles encoding.
  return {
    stdout: formatCsv(headers, sampled, ctx),
    stderr: "",
    exitCode: 0,
  };
}

/**
 * Cat: concatenate CSV files
 * Usage: xan cat [OPTIONS] FILE1 FILE2 ...
 *   -p, --pad    Pad missing columns with empty values
 */
export async function cmdCat(
  args: string[],
  ctx: RuntimeCommandContext,
): Promise<ExecResult> {
  let pad = false;
  const fileArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-p" || arg === "--pad") {
      pad = true;
    } else if (!arg.startsWith("-")) {
      fileArgs.push(arg);
    }
  }

  if (fileArgs.length === 0) {
    return {
      stdout: "",
      stderr: "xan cat: no files specified\n",
      exitCode: 1,
    };
  }

  // Read all files in parallel
  const result = await readFiles(ctx, fileArgs, {
    cmdName: "xan cat",
    stopOnError: true,
  });
  if (result.exitCode !== 0) {
    return { stdout: "", stderr: result.stderr, exitCode: result.exitCode };
  }

  // Parse CSVs and collect headers
  const allFiles: { headers: string[]; data: CsvData }[] = [];
  let allHeaders: string[] = [];
  const budget = new DerivedCsvBudget(ctx, "xan cat");
  const knownHeaders = new Set<string>();

  for (const { content } of result.files) {
    const { headers, data } = parseCsv(decodeBytesToUtf8(content), {
      maxStringLength: Math.min(
        ctx.limits.maxInputBytes,
        ctx.limits.maxStringLength,
      ),
      maxArrayElements: ctx.limits.maxArrayElements,
      maxRows: ctx.limits.maxCsvRows,
      maxCells: ctx.limits.maxCsvCells,
    });
    budget.addRows(data.length, headers.length);
    allFiles.push({ headers, data });

    // Collect all unique headers
    for (const h of headers) {
      if (!knownHeaders.has(h)) {
        knownHeaders.add(h);
        if (knownHeaders.size > ctx.limits.maxArrayElements) {
          throw new ExecutionLimitError(
            `xan cat: output column limit exceeded (${ctx.limits.maxArrayElements})`,
            "array_elements",
          );
        }
        allHeaders.push(h);
      }
    }
  }

  // Check headers match (unless padding)
  if (!pad) {
    const firstHeaders = JSON.stringify(allFiles[0].headers);
    for (let i = 1; i < allFiles.length; i++) {
      if (JSON.stringify(allFiles[i].headers) !== firstHeaders) {
        return {
          stdout: "",
          stderr: "xan cat: headers do not match (use -p to pad)\n",
          exitCode: 1,
        };
      }
    }
    allHeaders = allFiles[0].headers;
  }

  // Concatenate data
  const allData: CsvData = [];
  for (const { headers, data } of allFiles) {
    for (const row of data) {
      const newRow: CsvRow = createSafeRow();
      for (const h of allHeaders) {
        safeSetRow(newRow, h, headers.includes(h) ? row[h] : "");
      }
      allData.push(newRow);
    }
  }

  // xan emits text; the pipeline handles encoding.
  return {
    stdout: formatCsv(allHeaders, allData, ctx),
    stderr: "",
    exitCode: 0,
  };
}

/**
 * Search: filter rows by regex match on any/specific columns
 * Usage: xan search [OPTIONS] PATTERN [FILE]
 *   -s, --select COLS    Only search in these columns
 *   -v, --invert         Invert match (exclude matching rows)
 *   -i, --ignore-case    Case insensitive match
 */
export async function cmdSearch(
  args: string[],
  ctx: RuntimeCommandContext,
): Promise<ExecResult> {
  let pattern = "";
  let selectCols: string[] = [];
  let invert = false;
  let ignoreCase = false;
  const fileArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === "-s" || arg === "--select") && i + 1 < args.length) {
      selectCols = args[++i].split(",");
    } else if (arg === "-v" || arg === "--invert") {
      invert = true;
    } else if (arg === "-i" || arg === "--ignore-case") {
      ignoreCase = true;
    } else if (arg === "-r" || arg === "--regex") {
      // -r is implied, just skip
    } else if (!arg.startsWith("-")) {
      if (!pattern) {
        pattern = arg;
      } else {
        fileArgs.push(arg);
      }
    }
  }

  if (!pattern) {
    return {
      stdout: "",
      stderr: "xan search: no pattern specified\n",
      exitCode: 1,
    };
  }

  const { headers, data, error } = await readCsvInput(fileArgs, ctx);
  if (error) return error;

  const searchCols = selectCols.length > 0 ? selectCols : headers;

  let regex: RegexLike;
  try {
    regex = createUserRegex(pattern, ignoreCase ? "i" : "");
  } catch (error) {
    rethrowFatalExecutionError(error);
    return {
      stdout: "",
      stderr: `xan search: invalid regex pattern '${pattern}'\n`,
      exitCode: 1,
    };
  }

  const filtered = data.filter((row) => {
    const matches = searchCols.some((col) => {
      const val = row[col];
      return val !== null && val !== undefined && regex.test(String(val));
    });
    return invert ? !matches : matches;
  });

  // xan emits text; the pipeline handles encoding.
  return {
    stdout: formatCsv(headers, filtered, ctx),
    stderr: "",
    exitCode: 0,
  };
}

/**
 * Flatmap: like map but expression can return multiple rows
 * Usage: xan flatmap EXPR [FILE]
 *   The expression should return an array; each element becomes a row
 */
export async function cmdFlatmap(
  args: string[],
  ctx: RuntimeCommandContext,
): Promise<ExecResult> {
  let expr = "";
  const fileArgs: string[] = [];

  for (const arg of args) {
    if (!arg.startsWith("-")) {
      if (!expr) {
        expr = arg;
      } else {
        fileArgs.push(arg);
      }
    }
  }

  if (!expr) {
    return {
      stdout: "",
      stderr: "xan flatmap: no expression specified\n",
      exitCode: 1,
    };
  }

  const { headers, data, error } = await readCsvInput(fileArgs, ctx);
  if (error) return error;

  // Parse expression
  const moonbladeLimits = getMoonbladeLimits(ctx);
  const namedExprs = parseNamedExpressions(expr, moonbladeLimits);
  const specs = namedExprs.map(({ expr: e, name }) => ({
    alias: typeof name === "string" ? name : name[0],
    ast: moonbladeToJq(e, true, moonbladeLimits),
  }));

  const evalOptions: EvaluateOptions = {
    limits: ctx.limits
      ? {
          maxIterations: ctx.limits.maxJqIterations,
          maxStringLength: ctx.limits.maxStringLength,
        }
      : undefined,
  };

  // New headers include mapped columns
  if (
    checkedAdd(headers.length, specs.length, "xan flatmap") >
    ctx.limits.maxArrayElements
  ) {
    throw new ExecutionLimitError(
      `xan flatmap: output column limit exceeded (${ctx.limits.maxArrayElements})`,
      "array_elements",
    );
  }
  const newHeaders = [...headers, ...specs.map((s) => s.alias)];
  const newData: CsvData = [];
  const resultBudget = new DerivedCsvBudget(ctx, "xan flatmap");

  for (const row of data) {
    // Rows are text; expressions see re-typed cells (numbers/booleans).
    // Convert the row once and reuse it for every spec instead of
    // rescanning it per expression; count the scan work.
    const typedRow = toTypedRow(row, (units) =>
      resultBudget.consumeWork(units),
    );

    // Evaluate each spec
    const results: unknown[][] = [];
    let maxLen = 1;

    for (const spec of specs) {
      resultBudget.consumeWork();
      const evalResults = evaluate(typedRow, spec.ast, evalOptions);
      // If result is array, expand it
      const expanded =
        evalResults.length > 0 && Array.isArray(evalResults[0])
          ? evalResults[0]
          : evalResults;
      if (expanded.length > ctx.limits.maxArrayElements) {
        throw new ExecutionLimitError(
          `xan flatmap: expression result limit exceeded (${ctx.limits.maxArrayElements})`,
          "array_elements",
        );
      }
      results.push(expanded as unknown[]);
      maxLen = Math.max(maxLen, expanded.length);
    }

    // Create rows for each result
    for (let i = 0; i < maxLen; i++) {
      resultBudget.addRow(newHeaders.length);
      const newRow: CsvRow = toSafeRow(row);
      for (let j = 0; j < specs.length; j++) {
        const val = results[j][i] ?? null;
        safeSetRow(
          newRow,
          specs[j].alias,
          val as string | number | boolean | null,
        );
      }
      newData.push(newRow);
    }
  }

  // xan emits text; the pipeline handles encoding.
  return {
    stdout: formatCsv(newHeaders, newData, ctx),
    stderr: "",
    exitCode: 0,
  };
}

/**
 * Fmt: format CSV as a table (alias for view with options)
 * Usage: xan fmt [OPTIONS] [FILE]
 */
export async function cmdFmt(
  args: string[],
  ctx: RuntimeCommandContext,
): Promise<ExecResult> {
  // Fmt is essentially an alias for view
  const { cmdView } = await import("./xan-view.js");
  return cmdView(args, ctx);
}
