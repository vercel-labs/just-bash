/**
 * yq - RuntimeCommand-line YAML/XML/INI/CSV/TOML processor
 *
 * Uses jq-style query expressions to process YAML, XML, INI, CSV, and TOML files.
 * Shares the query engine with jq for consistent filtering behavior.
 *
 * Inspired by mikefarah/yq (https://github.com/mikefarah/yq)
 * This is a reimplementation for the just-bash sandboxed environment.
 */

import { BoundedStringBuilder } from "../../bounded-builder.js";
import { decodeBytesToUtf8 } from "../../encoding.js";
import { sanitizeErrorMessage } from "../../fs/sanitize-error.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";
import {
  assertDefenseContext,
  awaitWithDefenseContext,
} from "../../security/defense-context.js";
import { SecurityViolationError } from "../../security/defense-in-depth-box.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";
import { hasHelpFlag, showHelp, unknownOption } from "../help.js";
import {
  type EvaluateOptions,
  evaluate,
  parse,
  type QueryValue,
} from "../query-engine/index.js";
import { getValueDepth } from "../query-engine/value-operations.js";
import {
  defaultFormatOptions,
  detectFormatFromExtension,
  extractFrontMatter,
  type FormatOptions,
  formatOutput,
  isValidInputFormat,
  isValidOutputFormat,
  parseAllYamlDocuments,
  parseInput,
} from "./formats.js";

const yqHelp = {
  name: "yq",
  summary: "command-line YAML/XML/INI/CSV/TOML processor",
  usage: "yq [OPTIONS] [FILTER] [FILE]",
  description: `yq uses jq-style expressions to query and transform data in various formats.
Supports YAML, JSON, XML, INI, CSV, and TOML with automatic format conversion.

EXAMPLES:
  # Extract a value from YAML
  yq '.name' config.yaml
  yq '.users[0].email' data.yaml

  # Filter arrays
  yq '.items[] | select(.active == true)' data.yaml
  yq '[.users[] | select(.age > 30)]' users.yaml

  # Transform data
  yq '.users | map({name, email})' data.yaml
  yq '.items | sort_by(.price) | reverse' products.yaml

  # Modify file in-place
  yq -i '.version = "2.0"' config.yaml

  # Read JSON, output YAML
  yq -p json '.' config.json

  # Read YAML, output JSON
  yq -o json '.' config.yaml
  yq -o json -c '.' config.yaml  # compact JSON

  # Parse TOML config files
  yq '.package.name' Cargo.toml
  yq -o json '.' pyproject.toml

  # Parse XML (attributes use +@ prefix, text uses +content)
  yq -p xml '.root.items.item[].name' data.xml
  yq -p xml '.root.user["+@id"]' data.xml  # XML attributes

  # Parse INI config files
  yq -p ini '.database.host' config.ini
  yq -p ini '.server' config.ini -o json

  # Parse CSV/TSV (auto-detects delimiter)
  yq -p csv '.[0].name' data.csv
  yq '.[0].name' data.tsv              # auto-detected as CSV
  yq -p csv '[.[] | select(.category == "A")]' data.csv

  # Extract front-matter from markdown/content files
  yq --front-matter '.title' post.md

  # Convert between formats
  yq -p json -o csv '.users' data.json   # JSON to CSV
  yq -p csv -o yaml '.' data.csv         # CSV to YAML
  yq -p ini -o json '.' config.ini       # INI to JSON
  yq -p xml -o json '.' data.xml         # XML to JSON
  yq -o toml '.' config.yaml             # YAML to TOML

  # Common jq functions work in yq:
  yq 'keys' data.yaml                    # get object keys
  yq 'length' data.yaml                  # array/string length
  yq '.items | first' data.yaml          # first element
  yq '.items | last' data.yaml           # last element
  yq '.nums | add' data.yaml             # sum numbers
  yq '.nums | min' data.yaml             # minimum
  yq '.nums | max' data.yaml             # maximum
  yq '.items | unique' data.yaml         # unique values
  yq '.items | group_by(.type)' data.yaml`,
  options: [
    "-p, --input-format=FMT   input format: yaml (default), xml, json, ini, csv, toml",
    "-o, --output-format=FMT  output format: yaml (default), json, xml, ini, csv, toml",
    "-i, --inplace            modify file in-place",
    "-r, --raw-output         output strings without quotes (json only)",
    "-c, --compact            compact output (json only)",
    "-e, --exit-status        set exit status based on output",
    "-s, --slurp              read entire input into array",
    "-n, --null-input         don't read any input",
    "-j, --join-output        don't print newlines after each output",
    "-f, --front-matter       extract and process front-matter only",
    "-P, --prettyPrint        pretty print output",
    "-I, --indent=N           set indent level (default: 2)",
    "    --xml-attribute-prefix=STR  XML attribute prefix (default: +@)",
    "    --xml-content-name=STR  XML text content name (default: +content)",
    "    --csv-delimiter=CHAR CSV delimiter (default: auto-detect)",
    "    --csv-header         CSV has header row (default: true)",
    "    --help               display this help and exit",
  ],
};

function parseIndent(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const indent = Number(value);
  if (!Number.isSafeInteger(indent) || indent < 0 || indent > 32) return null;
  return indent;
}

function invalidIndent(value: string | undefined): ExecResult {
  return {
    stdout: "",
    stderr: `yq: invalid indent '${value ?? ""}' (expected integer 0..32)\n`,
    exitCode: 2,
  };
}

interface YqOptions extends FormatOptions {
  exitStatus: boolean;
  slurp: boolean;
  nullInput: boolean;
  joinOutput: boolean;
  inplace: boolean;
  frontMatter: boolean;
}

interface ParsedArgs {
  options: YqOptions;
  filter: string;
  files: string[];
  inputFormatExplicit: boolean;
}

function parseArgs(args: string[]): ParsedArgs | ExecResult {
  const options: YqOptions = {
    ...defaultFormatOptions,
    exitStatus: false,
    slurp: false,
    nullInput: false,
    joinOutput: false,
    inplace: false,
    frontMatter: false,
  };
  let inputFormatExplicit = false;

  let filter = ".";
  let filterSet = false;
  const files: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];

    // Long options with values
    if (a.startsWith("--input-format=")) {
      const format = a.slice(15);
      if (!isValidInputFormat(format)) {
        return unknownOption("yq", `--input-format=${format}`);
      }
      options.inputFormat = format;
      inputFormatExplicit = true;
    } else if (a.startsWith("--output-format=")) {
      const format = a.slice(16);
      if (!isValidOutputFormat(format)) {
        return unknownOption("yq", `--output-format=${format}`);
      }
      options.outputFormat = format;
    } else if (a.startsWith("--indent=")) {
      const indentValue = a.slice(9);
      const indent = parseIndent(indentValue);
      if (indent === null) return invalidIndent(indentValue);
      options.indent = indent;
    } else if (a.startsWith("--xml-attribute-prefix=")) {
      options.xmlAttributePrefix = a.slice(23);
    } else if (a.startsWith("--xml-content-name=")) {
      options.xmlContentName = a.slice(19);
    } else if (a.startsWith("--csv-delimiter=")) {
      options.csvDelimiter = a.slice(16);
    } else if (a === "--csv-header") {
      options.csvHeader = true;
    } else if (a === "--no-csv-header") {
      options.csvHeader = false;
    } else if (a === "-p" || a === "--input-format") {
      const format = args[++i];
      if (!isValidInputFormat(format)) {
        return unknownOption("yq", `${a} ${format}`);
      }
      options.inputFormat = format;
      inputFormatExplicit = true;
    } else if (a === "-o" || a === "--output-format") {
      const format = args[++i];
      if (!isValidOutputFormat(format)) {
        return unknownOption("yq", `${a} ${format}`);
      }
      options.outputFormat = format;
    } else if (a === "-I" || a === "--indent") {
      const indentValue = args[++i];
      const indent = parseIndent(indentValue);
      if (indent === null) return invalidIndent(indentValue);
      options.indent = indent;
    } else if (a === "-r" || a === "--raw-output") {
      options.raw = true;
    } else if (a === "-c" || a === "--compact") {
      options.compact = true;
    } else if (a === "-e" || a === "--exit-status") {
      options.exitStatus = true;
    } else if (a === "-s" || a === "--slurp") {
      options.slurp = true;
    } else if (a === "-n" || a === "--null-input") {
      options.nullInput = true;
    } else if (a === "-j" || a === "--join-output") {
      options.joinOutput = true;
    } else if (a === "-i" || a === "--inplace") {
      options.inplace = true;
    } else if (a === "-f" || a === "--front-matter") {
      options.frontMatter = true;
    } else if (a === "-P" || a === "--prettyPrint") {
      options.prettyPrint = true;
    } else if (a === "-") {
      files.push("-");
    } else if (a.startsWith("--")) {
      return unknownOption("yq", a);
    } else if (a.startsWith("-")) {
      // Handle combined short options like -rc
      for (const c of a.slice(1)) {
        if (c === "r") options.raw = true;
        else if (c === "c") options.compact = true;
        else if (c === "e") options.exitStatus = true;
        else if (c === "s") options.slurp = true;
        else if (c === "n") options.nullInput = true;
        else if (c === "j") options.joinOutput = true;
        else if (c === "i") options.inplace = true;
        else if (c === "f") options.frontMatter = true;
        else if (c === "P") options.prettyPrint = true;
        else return unknownOption("yq", `-${c}`);
      }
    } else if (!filterSet) {
      filter = a;
      filterSet = true;
    } else {
      files.push(a);
    }
  }

  return { options, filter, files, inputFormatExplicit };
}

export const yqCommand: RuntimeCommand = {
  name: "yq",

  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    assertDefenseContext(ctx.requireDefenseContext, "yq", "execution entry");
    const withDefenseContext = <T>(
      phase: string,
      op: () => Promise<T>,
    ): Promise<T> =>
      awaitWithDefenseContext(ctx.requireDefenseContext, "yq", phase, op);

    if (hasHelpFlag(args)) return showHelp(yqHelp);

    const parsed = parseArgs(args);
    if ("exitCode" in parsed) return parsed;

    const { options, filter, files, inputFormatExplicit } = parsed;

    // Auto-detect format from file extension if not explicitly set
    if (!inputFormatExplicit && files.length > 0 && files[0] !== "-") {
      const detected = detectFormatFromExtension(files[0]);
      if (detected) {
        options.inputFormat = detected;
      }
    }

    // Inplace requires a file
    if (options.inplace && (files.length === 0 || files[0] === "-")) {
      return {
        stdout: "",
        stderr: "yq: -i/--inplace requires a file argument\n",
        exitCode: 1,
      };
    }

    // Read input. yq parses YAML/JSON/etc — stdin bytes from a piped command
    // arrive latin1-shaped, so decode to UTF-8 before handing to the parser.
    // File reads use default utf8 decoding already.
    let input: string;
    let filePath: string | undefined;
    if (options.nullInput) {
      input = "";
    } else if (files.length === 0 || (files.length === 1 && files[0] === "-")) {
      input = decodeBytesToUtf8(ctx.stdin);
    } else {
      try {
        const resolvedFilePath = ctx.fs.resolvePath(ctx.cwd, files[0]);
        filePath = resolvedFilePath;
        input = await withDefenseContext("file read", () =>
          ctx.fs.readFile(resolvedFilePath),
        );
      } catch (e) {
        if (e instanceof SecurityViolationError) {
          throw e;
        }
        return {
          stdout: "",
          stderr: `yq: ${files[0]}: No such file or directory\n`,
          exitCode: 2,
        };
      }
    }

    try {
      const ast = parse(filter, {
        maxDepth: ctx.limits.maxQueryDepth,
        maxTokens: ctx.limits.maxQueryTokens,
        maxSourceLength: ctx.limits.maxStringLength,
      });
      let values: QueryValue[];

      const evalOptions: EvaluateOptions = {
        limits: ctx.limits
          ? {
              maxIterations: ctx.limits.maxJqIterations,
              maxStringLength: ctx.limits.maxStringLength,
              maxOutputSize: ctx.limits.maxOutputSize,
              maxArrayElements: ctx.limits.maxQueryElements,
              maxDepth: ctx.limits.maxQueryDepth,
            }
          : undefined,
        env: ctx.env,
        coverage: ctx.coverage,
        requireDefenseContext: ctx.requireDefenseContext,
        budget: { operations: 0, callDepth: 0 },
      };
      const dataLimits = {
        maxDepth: ctx.limits.maxQueryDepth,
        maxElements: ctx.limits.maxQueryElements,
      };

      if (options.nullInput) {
        values = evaluate(null, ast, evalOptions);
      } else if (options.frontMatter) {
        // Extract and process front-matter only
        const fm = extractFrontMatter(input, dataLimits);
        if (!fm) {
          return {
            stdout: "",
            stderr: "yq: no front-matter found\n",
            exitCode: 1,
          };
        }
        values = evaluate(fm.frontMatter, ast, evalOptions);
      } else if (options.slurp) {
        // Parse all documents into array
        let items: QueryValue[];
        if (options.inputFormat === "yaml") {
          // YAML supports multiple documents separated by ---
          items = parseAllYamlDocuments(input, dataLimits);
        } else {
          items = [parseInput(input, options, dataLimits)];
        }
        values = evaluate(items, ast, evalOptions);
      } else if (options.inplace && options.inputFormat === "yaml") {
        // An in-place result may itself contain multiple documents. Evaluate
        // each input document independently, but share the command budget.
        const documents = parseAllYamlDocuments(input, dataLimits);
        values = [];
        for (const document of documents.length > 0 ? documents : [null]) {
          const results = evaluate(document, ast, evalOptions);
          if (results.length > ctx.limits.maxQueryElements - values.length) {
            throw new ExecutionLimitError(
              `query result element limit exceeded (${ctx.limits.maxQueryElements})`,
              "array_elements",
            );
          }
          for (const result of results) values.push(result);
        }
      } else {
        const parsed = parseInput(input, options, dataLimits);
        values = evaluate(parsed, ast, evalOptions);
      }

      // Format output
      const maxOutputSize = Math.min(
        ctx.limits.maxStringLength,
        ctx.limits.maxOutputSize,
      );
      // Multiple in-place YAML results must remain separate documents, even
      // when join-output suppresses the final newline.
      const separator =
        options.inplace && options.outputFormat === "yaml"
          ? "\n---\n"
          : options.joinOutput
            ? ""
            : "\n";
      const output = new BoundedStringBuilder(
        maxOutputSize,
        "yq output",
        () =>
          new ExecutionLimitError(
            `output size limit exceeded (${maxOutputSize} bytes)`,
            "output_size",
          ),
      );
      let formattedValues = 0;
      for (const value of values) {
        if (
          getValueDepth(value, ctx.limits.maxQueryDepth + 1) >
          ctx.limits.maxQueryDepth
        ) {
          throw new ExecutionLimitError(
            `query depth limit exceeded (${ctx.limits.maxQueryDepth})`,
            "recursion",
          );
        }
        const separatorBytes = formattedValues > 0 ? separator.length : 0;
        const finalNewlineBytes = options.joinOutput ? 0 : 1;
        const remainingBytes =
          output.remainingBytes - separatorBytes - finalNewlineBytes;
        if (remainingBytes < 0) {
          throw new ExecutionLimitError(
            `output size limit exceeded (${maxOutputSize} bytes)`,
            "output_size",
          );
        }
        const serializationLimit = Math.min(
          remainingBytes,
          ctx.executionScope?.remainingLiveBytes ?? remainingBytes,
        );
        const serializationLease = ctx.executionScope?.reserveBytes(
          "yq serialization",
          serializationLimit,
          "yq output",
        );
        let text: string;
        try {
          text = formatOutput(value, options, serializationLimit);
        } finally {
          serializationLease?.release();
        }
        if (text === "") continue;
        if (formattedValues > 0) output.append(separator);
        output.append(text);
        formattedValues++;
      }
      if (formattedValues > 0 && !options.joinOutput) output.append("\n");
      const finalOutput = output.build();

      // Handle inplace mode
      if (options.inplace && filePath) {
        await withDefenseContext("in-place write", () =>
          ctx.fs.writeFile(filePath, finalOutput),
        );
        return { stdout: "", stderr: "", exitCode: 0 };
      }

      const exitCode =
        options.exitStatus &&
        (values.length === 0 ||
          values.every((v) => v === null || v === undefined || v === false))
          ? 1
          : 0;

      // yq emits text; the pipeline handles encoding.
      return {
        stdout: finalOutput,
        stderr: "",
        exitCode,
      };
    } catch (e) {
      if (e instanceof SecurityViolationError) {
        throw e;
      }
      if (e instanceof ExecutionLimitError) {
        const message = sanitizeErrorMessage(e.message);
        return {
          stdout: "",
          stderr: `yq: ${message}\n`,
          exitCode: ExecutionLimitError.EXIT_CODE,
        };
      }
      const msg = sanitizeErrorMessage((e as Error).message);
      if (msg.includes("Unknown function")) {
        return {
          stdout: "",
          stderr: `yq: error: ${msg}\n`,
          exitCode: 3,
        };
      }
      return {
        stdout: "",
        stderr: `yq: parse error: ${msg}\n`,
        exitCode: 5,
      };
    }
  },
};

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "yq",
  flags: [
    { flag: "-r", type: "boolean" },
    { flag: "-c", type: "boolean" },
    { flag: "-s", type: "boolean" },
    { flag: "-i", type: "value", valueHint: "string" },
    { flag: "-o", type: "value", valueHint: "string" },
  ],
  stdinType: "text",
  needsArgs: true,
};
