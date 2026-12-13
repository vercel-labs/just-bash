import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, "..");

const AUDITED_DIRS = [
  "parser",
  "interpreter",
  "commands/awk",
  "commands/sed",
] as const;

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

describe("prototype-chain lookup hygiene (constructor / __proto__ safety)", () => {
  it("forbids dynamic bracket lookups on plain object literals across parser, interpreter, awk, and sed", () => {
    const violations: string[] = [];
    let scannedFiles = 0;

    for (const relDir of AUDITED_DIRS) {
      const files = walkNonTestTsFiles(path.join(SRC_DIR, relDir));
      scannedFiles += files.length;

      for (const file of files) {
        const src = fs.readFileSync(file, "utf8");
        const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
        const rel = path.relative(SRC_DIR, file);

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

        const check = (node: ts.Node) => {
          if (ts.isElementAccessExpression(node) && node.argumentExpression) {
            const objText = node.expression.getText(sf);
            if (
              plainObjVars.has(objText) &&
              !ts.isStringLiteral(node.argumentExpression) &&
              !ts.isNumericLiteral(node.argumentExpression)
            ) {
              const line =
                sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              violations.push(
                `${rel}:${line} dynamic lookup ${node.getText(sf)} on plain object declared at L${plainObjVars.get(objText)} (use Map or Object.create(null))`,
              );
            }
          }
          ts.forEachChild(node, check);
        };
        check(sf);
      }
    }

    expect(scannedFiles).toBeGreaterThan(70);
    expect(violations).toEqual([]);
  });
});
