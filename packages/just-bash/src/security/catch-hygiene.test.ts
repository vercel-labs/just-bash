import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INTERPRETER_DIR = path.resolve(HERE, "../interpreter");

function walkNonTestTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkNonTestTsFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(full);
    }
  }
  return files.sort();
}

const RISKY_CALLEE_RE =
  /(?:^|\.)(?:evaluate\w*|expand\w*|execute\w*|createUserRegex|parse|parseArithmeticExpression|parseWord\w*)$/;
const RISKY_CTX_RE = /^ctx\.(?:fs|exec)\b/;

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
  if (stmts.length > 0 && ts.isThrowStatement(stmts[stmts.length - 1])) {
    return true;
  }
  // Explicit opt-out for pure leaf catches where fatal errors cannot occur.
  if (fullText.includes("leaf-catch:")) {
    return true;
  }
  return false;
}

describe("interpreter catch-block hygiene", () => {
  it("rethrows fatal execution errors in every risky catch block across src/interpreter/", () => {
    const violations: string[] = [];
    const files = walkNonTestTsFiles(INTERPRETER_DIR);
    expect(files.length).toBeGreaterThan(20);

    for (const file of files) {
      const src = fs.readFileSync(file, "utf8");
      const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
      const rel = path.relative(INTERPRETER_DIR, file);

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
            violations.push(
              `${rel}:${line} (try calls: ${reasons.join(", ")})`,
            );
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(
      violations,
      `Unguarded catch blocks must call rethrowFatalExecutionError(error) first (or annotate with // leaf-catch: <reason>):\n${violations.join("\n")}`,
    ).toEqual([]);
  });

  it("propagates aborts immediately across if, case, group, subshell, and statement boundaries", async () => {
    const scripts = [
      `if true; then echo a; echo b; fi; echo after`,
      `case x in x) echo a; echo b;; esac; echo after`,
      `{ echo a; echo b; }; echo after`,
      `(echo a; echo b); echo after`,
    ];

    for (const script of scripts) {
      const controller = new AbortController();
      controller.abort();
      const bash = new Bash({
        executionLimits: { maxCommandCount: 50, maxExecutionTimeMs: 2000 },
      });
      const res = await bash.exec(script, { signal: controller.signal });
      expect(res.exitCode, script).not.toBe(0);
      expect(res.stdout, script).not.toContain("after");
    }
  });
});
