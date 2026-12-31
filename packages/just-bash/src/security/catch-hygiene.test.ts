import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { sanitizeFsError } from "../fs/real-fs-utils.js";
import {
  ExecutionAbortedError,
  ExecutionLimitError,
} from "../interpreter/errors.js";
import { SecurityViolationError } from "./defense-in-depth-box.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, "..");
const INTERPRETER_DIR = path.join(SRC_DIR, "interpreter");
const COMMANDS_DIR = path.join(SRC_DIR, "commands");
const CORE_SUBSYSTEM_DIRS = [
  "fs",
  "network",
  "transform",
  "sandbox",
  "regex",
] as const;

function walkNonTestTsFiles(dir: string): string[] {
  const files: string[] = [];
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkNonTestTsFiles(full));
    } else if (
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith("-helpers.ts")
    ) {
      files.push(full);
    }
  }
  return files.sort();
}

const RISKY_CALLEE_RE =
  /(?:^|\.)(?:evaluate\w*|expand\w*|execute\w*|createUserRegex|parse|parseArithmeticExpression|parseWord\w*|readFile\w*|writeFile\w*|stat|lstat|readdir\w*|realpath|mkdir|rm|cp|mv|chmod|symlink|link|readlink|utimes|appendFile)$/;
const RISKY_CTX_RE = /^(?:ctx|this\.ctx)\.(?:fs|exec)\b/;

function getRiskyTryReasons(tryBlock: ts.Block, sf: ts.SourceFile): string[] {
  const reasons = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isAwaitExpression(node)) {
      reasons.add("await");
    }
    if (ts.isCallExpression(node)) {
      const exprText = node.expression.getText(sf);
      if (RISKY_CALLEE_RE.test(exprText) || RISKY_CTX_RE.test(exprText)) {
        reasons.add(exprText);
      }
    }
    if (ts.isFunctionLike(node)) {
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(tryBlock, visit);
  return [...reasons];
}

function catchRethrowsFatalErrors(
  catchClause: ts.CatchClause,
  sf: ts.SourceFile,
): boolean {
  const fullText = catchClause.getFullText(sf);
  const blockText = catchClause.block.getText(sf);

  if (blockText.includes("rethrowFatalExecutionError")) {
    return true;
  }
  if (
    blockText.includes("ExecutionLimitError") &&
    blockText.includes("ExecutionAbortedError") &&
    blockText.includes("SecurityViolationError")
  ) {
    return true;
  }
  const stmts = catchClause.block.statements;
  if (stmts.length > 0) {
    const last = stmts[stmts.length - 1];
    if (ts.isThrowStatement(last)) {
      return true;
    }
    // `this.sanitizeError(...)` delegates to `sanitizeFsError`, which is
    // asserted below to rethrow all fatal execution errors verbatim.
    if (
      ts.isExpressionStatement(last) &&
      last.expression.getText(sf).startsWith("this.sanitizeError(")
    ) {
      return true;
    }
  }
  // Explicit opt-out for pure leaf catches where fatal errors cannot occur.
  if (fullText.includes("leaf-catch:")) {
    return true;
  }
  return false;
}

function scanDirectoryForViolations(baseDir: string): {
  fileCount: number;
  violations: string[];
} {
  const violations: string[] = [];
  const files = walkNonTestTsFiles(baseDir);

  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    const rel = path.relative(SRC_DIR, file);

    const visit = (node: ts.Node) => {
      if (ts.isTryStatement(node) && node.catchClause) {
        const reasons = getRiskyTryReasons(node.tryBlock, sf);
        if (
          reasons.length > 0 &&
          !catchRethrowsFatalErrors(node.catchClause, sf)
        ) {
          const line =
            sf.getLineAndCharacterOfPosition(node.catchClause.getStart(sf))
              .line + 1;
          violations.push(`${rel}:${line} (try calls: ${reasons.join(", ")})`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return { fileCount: files.length, violations };
}

function promiseCatchCallbackIsGuarded(
  arg: ts.Expression,
  sf: ts.SourceFile,
): boolean {
  const fullText = arg.getFullText(sf);
  const text = arg.getText(sf);
  if (fullText.includes("leaf-catch:")) {
    return true;
  }
  if (text.includes("rethrowFatalExecutionError")) {
    return true;
  }
  if (
    text.includes("ExecutionLimitError") &&
    text.includes("ExecutionAbortedError") &&
    text.includes("SecurityViolationError")
  ) {
    return true;
  }
  if (
    (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) &&
    ts.isBlock(arg.body)
  ) {
    const stmts = arg.body.statements;
    if (stmts.length > 0 && ts.isThrowStatement(stmts[stmts.length - 1])) {
      return true;
    }
  }
  return false;
}

function scanDirectoryForPromiseCatchViolations(baseDir: string): {
  fileCount: number;
  violations: string[];
} {
  const violations: string[] = [];
  const files = walkNonTestTsFiles(baseDir);

  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    const rel = path.relative(SRC_DIR, file);

    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "catch" &&
        node.arguments.length >= 1
      ) {
        const handler = node.arguments[0];
        if (!promiseCatchCallbackIsGuarded(handler, sf)) {
          const line =
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push(
            `${rel}:${line} (.catch handler must call rethrowFatalExecutionError or carry // leaf-catch:)`,
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return { fileCount: files.length, violations };
}

describe("repository-wide catch-block hygiene", () => {
  it("rethrows fatal execution errors in every risky catch block across src/interpreter/", () => {
    const { fileCount, violations } =
      scanDirectoryForViolations(INTERPRETER_DIR);
    expect(fileCount).toBeGreaterThan(20);
    expect(
      violations,
      `Unguarded interpreter catch blocks must call rethrowFatalExecutionError(error) first (or annotate with // leaf-catch: <reason>):\n${violations.join("\n")}`,
    ).toEqual([]);
  });

  it("rethrows fatal execution errors in every .catch(...) handler across src/interpreter/, src/parser/, and src/shell/", () => {
    let totalFiles = 0;
    const allViolations: string[] = [];
    for (const relDir of ["interpreter", "parser", "shell"] as const) {
      const { fileCount, violations } = scanDirectoryForPromiseCatchViolations(
        path.join(SRC_DIR, relDir),
      );
      totalFiles += fileCount;
      allViolations.push(...violations);
    }
    expect(totalFiles).toBeGreaterThan(30);
    expect(
      allViolations,
      `Unguarded .catch(...) handlers must call rethrowFatalExecutionError(error) first (or annotate with // leaf-catch: <reason>):\n${allViolations.join("\n")}`,
    ).toEqual([]);
  });

  it("rethrows fatal execution errors in every risky catch block across all of src/commands/", () => {
    const { fileCount, violations } = scanDirectoryForViolations(COMMANDS_DIR);
    expect(fileCount).toBeGreaterThan(150);
    expect(
      violations,
      `Unguarded command catch blocks must call rethrowFatalExecutionError(error) first (or annotate with // leaf-catch: <reason>):\n${violations.join("\n")}`,
    ).toEqual([]);
  });

  it("rethrows fatal execution errors across src/fs/, src/network/, src/transform/, src/sandbox/, and src/regex/", () => {
    let totalFiles = 0;
    const allViolations: string[] = [];
    for (const relDir of CORE_SUBSYSTEM_DIRS) {
      const { fileCount, violations } = scanDirectoryForViolations(
        path.join(SRC_DIR, relDir),
      );
      totalFiles += fileCount;
      allViolations.push(...violations);
    }
    expect(totalFiles).toBeGreaterThan(25);
    expect(
      allViolations,
      `Unguarded subsystem catch blocks must call rethrowFatalExecutionError(error) first (or annotate with // leaf-catch: <reason>):\n${allViolations.join("\n")}`,
    ).toEqual([]);
  });

  it("preserves fatal execution errors verbatim through sanitizeFsError", () => {
    const limitErr = new ExecutionLimitError("limit", "commands");
    const abortErr = new ExecutionAbortedError("aborted");
    const secErr = new SecurityViolationError("blocked", {
      timestamp: 0,
      type: "module_load",
      message: "blocked",
      path: "test",
      stack: "",
      executionId: "test",
    });

    expect(() => sanitizeFsError(limitErr, "/p", "open", [])).toThrow(limitErr);
    expect(() => sanitizeFsError(abortErr, "/p", "open", [])).toThrow(abortErr);
    expect(() => sanitizeFsError(secErr, "/p", "open", [])).toThrow(secErr);
  });

  it("propagates aborts and execution limits immediately across nested control flow without running trailing statements", async () => {
    const marker = "POST_FATAL_MARKER";
    const loopBomb = "while true; do :; done";
    const limits = {
      maxCommandCount: 40,
      maxLoopIterations: 20,
      maxOutputSize: 1024,
      maxStringLength: 1024,
      maxCallDepth: 10,
      maxSubstitutionDepth: 6,
      maxExecutionTimeMs: 2000,
    };

    const scripts = [
      `if ${loopBomb}; then echo T; else echo F; fi; echo ${marker}`,
      `while ${loopBomb}; do echo W; done; echo ${marker}`,
      `until ${loopBomb}; do echo U; done; echo ${marker}`,
      `for ((i=0;i<2;i++)); do ${loopBomb}; done; echo ${marker}`,
      `case x in $(${loopBomb})) echo M;; *) echo D;; esac; echo ${marker}`,
      `(${loopBomb}); echo ${marker}`,
      `{ ${loopBomb}; }; echo ${marker}`,
      `echo hi | { ${loopBomb}; } | cat; echo ${marker}`,
      `v=$(${loopBomb}); echo ${marker}`,
      `echo hi > /tmp/f_$(${loopBomb}); echo ${marker}`,
      `cat <<EOF\n$(${loopBomb})\nEOF\necho ${marker}`,
      `echo $(( 1 + $(${loopBomb}) )); echo ${marker}`,
      `[[ $(${loopBomb}) == x ]] && echo Y; echo ${marker}`,
      `cat <(${loopBomb}); echo ${marker}`,
      `eval '${loopBomb}'; echo ${marker}`,
      `source /tmp/bomb.sh; echo ${marker}`,
      `bash /tmp/bomb.sh; echo ${marker}`,
      `sh /tmp/bomb.sh; echo ${marker}`,
      `PS4='$(${loopBomb})+ '; set -x; echo hi; echo ${marker}`,
      `${loopBomb} || echo fallback; echo ${marker}`,
    ];

    for (const script of scripts) {
      const bash = new Bash({
        executionLimits: limits,
        files: { "/tmp/bomb.sh": `${loopBomb}\necho INNER_AFTER\n` },
      });
      const res = await bash.exec(script);
      expect(res.exitCode, script).toBe(126);
      expect(res.stdout, script).not.toContain(marker);
      expect(res.stdout, script).not.toContain("INNER_AFTER");
    }

    // Pre-aborted AbortSignal must also terminate immediately across compound constructs
    for (const script of [
      `if true; then echo a; fi; echo ${marker}`,
      `case x in x) echo a;; esac; echo ${marker}`,
      `{ echo a; }; echo ${marker}`,
      `(echo a); echo ${marker}`,
      `bash /tmp/ok.sh; echo ${marker}`,
    ]) {
      const controller = new AbortController();
      controller.abort();
      const bash = new Bash({
        executionLimits: limits,
        files: { "/tmp/ok.sh": "echo ok\n" },
      });
      const res = await bash.exec(script, { signal: controller.signal });
      expect(res.exitCode, script).not.toBe(0);
      expect(res.stdout, script).not.toContain(marker);
    }
  });
});
