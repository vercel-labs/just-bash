import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, "..");

const SKIPPED_DIRS = new Set(["comparison-tests", "spec-tests"]);
const SKIPPED_FILES = new Set(["banned-patterns-test.ts"]);

// Audited safe non-user-input bracket accesses on plain objects:
// - commands/js-exec/run-runtime.ts: `output[stream]` where stream is closed union `"stdout" | "stderr"`
// - limits.ts: `resolved[key]` inside `for (const key of Object.keys(resolved))`
const AUDITED_SAFE_BRACKET_ACCESSES = new Set([
  "commands/js-exec/run-runtime.ts::output[stream]",
  "limits.ts::resolved[key]",
]);

function walkNonTestTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      files.push(...walkNonTestTsFiles(full));
    } else if (
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".d.ts")
    ) {
      files.push(full);
    }
  }
  return files.sort();
}

describe("prototype-chain lookup hygiene (constructor / __proto__ safety)", () => {
  it("forbids dynamic bracket lookups on plain object literals and .constructor access codebase-wide", () => {
    const bracketViolations: string[] = [];
    const constructorViolations: string[] = [];
    const files = walkNonTestTsFiles(SRC_DIR);
    let scannedFiles = 0;

    for (const file of files) {
      const rel = path.relative(SRC_DIR, file);
      if (SKIPPED_FILES.has(rel)) continue;
      scannedFiles++;

      const src = fs.readFileSync(file, "utf8");
      const lines = src.split("\n");
      const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);

      const plainObjVars = new Map<string, number>();
      const collect = (node: ts.Node) => {
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.initializer &&
          ts.isObjectLiteralExpression(node.initializer)
        ) {
          const line =
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          plainObjVars.set(node.name.text, line);
        }
        if (
          ts.isPropertyDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.initializer &&
          ts.isObjectLiteralExpression(node.initializer)
        ) {
          const line =
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          plainObjVars.set(`this.${node.name.text}`, line);
        }
        ts.forEachChild(node, collect);
      };
      collect(sf);

      const isSecurityModule = rel.startsWith("security/");

      const check = (node: ts.Node) => {
        if (ts.isElementAccessExpression(node) && node.argumentExpression) {
          const objText = node.expression.getText(sf);
          if (
            plainObjVars.has(objText) &&
            !ts.isStringLiteral(node.argumentExpression) &&
            !ts.isNumericLiteral(node.argumentExpression)
          ) {
            const accessExpr = node.getText(sf);
            const allowKey = `${rel}::${accessExpr}`;
            if (!AUDITED_SAFE_BRACKET_ACCESSES.has(allowKey)) {
              const line =
                sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              const win = lines
                .slice(Math.max(0, line - 5), Math.min(lines.length, line + 2))
                .join("\n");
              if (
                !win.includes("Object.hasOwn(") &&
                !win.includes("hasOwnProperty")
              ) {
                bracketViolations.push(
                  `${rel}:${line} dynamic lookup ${accessExpr} on plain object declared at L${plainObjVars.get(objText)} (use Map or Object.create(null))`,
                );
              }
            }
          }
        }

        if (
          !isSecurityModule &&
          ts.isPropertyAccessExpression(node) &&
          node.name.text === "constructor"
        ) {
          const line =
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          constructorViolations.push(
            `${rel}:${line} literal .constructor access: ${lines[line - 1]?.trim() ?? ""}`,
          );
        }

        ts.forEachChild(node, check);
      };
      check(sf);
    }

    expect(scannedFiles).toBeGreaterThan(300);
    expect(bracketViolations).toEqual([]);
    expect(constructorViolations).toEqual([]);
  });
});
