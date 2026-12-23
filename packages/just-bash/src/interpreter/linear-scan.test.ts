import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { InMemoryFs } from "../fs/in-memory-fs/index.js";
import { resolveLimits } from "../limits.js";
import {
  createUserRegex,
  DEFAULT_MAX_REGEX_PATTERN_LENGTH,
} from "../regex/index.js";
import { GlobExpander } from "../shell/glob.js";
import {
  globignorePatternToRegex,
  splitGlobignorePatterns,
} from "../shell/glob-to-regex.js";
import { ExecutionLimitError } from "./errors.js";
import { patternToRegex } from "./expansion/pattern.js";
import {
  expandVariablesInPattern,
  expandVariablesInPatternAsync,
} from "./expansion/pattern-expansion.js";
import { expandPrompt } from "./expansion/prompt.js";
import type { InterpreterContext } from "./types.js";

function makeMinimalContext(
  envEntries: [string, string][] = [],
): InterpreterContext {
  return {
    state: {
      env: new Map(envEntries),
      arrays: new Map(),
      cwd: "/",
      bashPid: 1,
      nextVirtualPid: 2,
      suppressVerbose: false,
      expansionStderr: "",
    },
    limits: resolveLimits(),
  } as unknown as InterpreterContext;
}

describe("linear-time pattern, glob, and regex scans", () => {
  describe("1. conditional =~ POSIX ERE conversion", () => {
    it("enforces DEFAULT_MAX_REGEX_PATTERN_LENGTH with exit code 126", async () => {
      const bash = new Bash();
      const oversized = "[".repeat(DEFAULT_MAX_REGEX_PATTERN_LENGTH + 1);
      const start = performance.now();
      const result = await bash.exec('[[ "a" =~ $pat ]]', {
        env: { pat: oversized },
      });
      const elapsed = performance.now() - start;

      expect(result.exitCode).toBe(126);
      expect(result.stderr).toContain("pattern length limit exceeded");
      expect(elapsed).toBeLessThan(500);
    });

    it("handles repeated unclosed brackets and POSIX markers in linear time", async () => {
      const bash = new Bash();
      const patterns = [
        "[".repeat(4000),
        "[[:".repeat(2000),
        "[[.".repeat(2000),
        "[[=".repeat(2000),
        `${"[:".repeat(2000)}:]`,
        "[[:alpha:]".repeat(600),
      ];

      const start = performance.now();
      for (const pat of patterns) {
        const res = await bash.exec('[[ "abc" =~ $pat ]]', {
          env: { pat },
        });
        expect([0, 1, 2, 126]).toContain(res.exitCode);
      }
      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(1500);
    });

    it("preserves POSIX ERE character class semantics including unclosed outer bracket", async () => {
      const bash = new Bash();
      const r1 = await bash.exec(
        '[[ "abc123" =~ ^[[:alpha:]]+[[:digit:]]+$ ]]',
      );
      expect(r1.exitCode).toBe(0);

      const r2 = await bash.exec('[[ "]a" =~ ^[]a]+$ ]]');
      expect(r2.exitCode).toBe(0);

      // Unclosed outer [ followed by [:alpha:] matches literal '[' plus one char from [:alpha:]
      const r3 = await bash.exec('[[ "[a" =~ $pat ]]', {
        env: { pat: "^[[:alpha:]$" },
      });
      expect(r3.exitCode).toBe(0);
    });
  });

  describe("2. shell glob character class scan and segment regex caching", () => {
    it("scans repeated unclosed POSIX markers in patternToRegex in linear time", () => {
      const fs = new InMemoryFs();
      const expander = new GlobExpander(fs, "/", undefined, { extglob: true });
      // End with 'a]' rather than ':]' so none of the '[:' markers have a closing ':]'
      const pat = `[${"[:".repeat(4000)}a]`;
      const start = performance.now();
      expect(expander.matchPattern("b", pat)).toBe(false);
      expect(expander.matchPattern(":", pat)).toBe(true);
      expect(expander.matchPattern("a", pat)).toBe(true);
      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(500);
    });

    it("preserves valid POSIX class before unclosed [: markers", () => {
      const fs = new InMemoryFs();
      const expander = new GlobExpander(fs, "/");
      const pat = `[[:digit:]${"[:".repeat(1000)}a]`;
      expect(expander.matchPattern("7", pat)).toBe(true);
      expect(expander.matchPattern(":", pat)).toBe(true);
      expect(expander.matchPattern("z", pat)).toBe(false);
    });

    it("caches compiled segment regex across many directory entries", async () => {
      const files: Record<string, string> = Object.create(null);
      for (let i = 0; i < 400; i++) {
        files[`/dir/file_${i}.txt`] = "";
      }
      const fs = new InMemoryFs(files);
      const expander = new GlobExpander(fs, "/dir");
      const pat = `file_[[:digit:]][[:digit:]]${"[[:digit:]]".repeat(10)}*.txt`;

      const start = performance.now();
      const matches = await expander.expand(pat);
      const elapsed = performance.now() - start;

      expect(matches).toEqual([]);
      expect(elapsed).toBeLessThan(500);

      const matched = await expander.expand("file_[[:digit:]].txt");
      expect(matched.length).toBe(10);
    });
  });

  describe("3. GLOBIGNORE splitting, conversion, length cap, and caching", () => {
    it("splits repeated unclosed [: markers in linear time", () => {
      const globignore = `[${"[:".repeat(10000)}a]:*.tmp`;
      const start = performance.now();
      const parts = splitGlobignorePatterns(globignore);
      const elapsed = performance.now() - start;

      expect(parts).toEqual([`[${"[:".repeat(10000)}a]`, "*.tmp"]);
      expect(elapsed).toBeLessThan(500);
    });

    it("converts GLOBIGNORE pattern with repeated unclosed [: markers in linear time", () => {
      const pat = `[[:digit:]${"[:".repeat(3000)}a]`;
      const start = performance.now();
      const regex = globignorePatternToRegex(pat);
      const elapsed = performance.now() - start;

      expect(regex.test("5")).toBe(true);
      expect(regex.test(":")).toBe(true);
      expect(regex.test("z")).toBe(false);
      expect(elapsed).toBeLessThan(500);
    });

    it("enforces pattern length cap on oversized GLOBIGNORE patterns", () => {
      const oversized = "a".repeat(DEFAULT_MAX_REGEX_PATTERN_LENGTH * 2 + 1);
      expect(() => globignorePatternToRegex(oversized)).toThrow(
        ExecutionLimitError,
      );
    });

    it("caches GLOBIGNORE regexes across matched paths and propagates limit error", async () => {
      const files: Record<string, string> = Object.create(null);
      for (let i = 0; i < 300; i++) {
        files[`/work/item_${i}.log`] = "";
      }
      files["/work/keep.txt"] = "";
      const fs = new InMemoryFs(files);
      const env = new Map([["GLOBIGNORE", "*.log:[[:digit:]]*"]]);
      const expander = new GlobExpander(fs, "/work", env);

      const start = performance.now();
      const kept = await expander.expand("*");
      const elapsed = performance.now() - start;

      expect(kept).toEqual(["keep.txt"]);
      expect(elapsed).toBeLessThan(500);

      const bash = new Bash({ files: { "/a.txt": "" } });
      const oversized = "a".repeat(DEFAULT_MAX_REGEX_PATTERN_LENGTH * 2 + 1);
      const res = await bash.exec("echo /*", {
        env: { GLOBIGNORE: oversized },
      });
      expect(res.exitCode).toBe(126);
    });
  });

  describe("4. UserRegex replacement template parsing", () => {
    it("handles repeated unclosed ${ in replacement without named groups in linear time", () => {
      const regex = createUserRegex("a", "g");
      const replacement = "${".repeat(5000);
      const input = "a".repeat(50);

      const start = performance.now();
      const out = regex.replace(input, replacement);
      const elapsed = performance.now() - start;

      expect(out.length).toBe(50 * replacement.length);
      expect(out.startsWith("${${")).toBe(true);
      expect(elapsed).toBeLessThan(500);
    });

    it("handles repeated ${ with named groups in linear time and expands valid groups", () => {
      const regex = createUserRegex("(?<g>a)(b)", "g");
      const unclosed = `${"${".repeat(5000)}}`;
      const start = performance.now();
      const out1 = regex.replace("ab".repeat(30), unclosed);
      const elapsed = performance.now() - start;

      expect(out1.length).toBe(30 * unclosed.length);
      expect(elapsed).toBeLessThan(500);

      expect(regex.replace("ab", "${g}-$2-\\$1-${missing}")).toBe(
        "a-b-$1-${missing}",
      );
    });

    it("runs jq gsub with repeated ${ replacement in linear time", async () => {
      const bash = new Bash();
      const rep = "${".repeat(4000);
      const start = performance.now();
      const res = await bash.exec(
        'printf \'"aaaaa"\' | jq --arg r "$REP" \'gsub("a"; $r) | length\'',
        { env: { REP: rep } },
      );
      const elapsed = performance.now() - start;

      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe(String(5 * rep.length));
      expect(elapsed).toBeLessThan(1000);
    });
  });

  describe("5. pattern-expansion unclosed $( and ${ scans", () => {
    it("handles repeated unclosed ${ in sync and async pattern expansion in linear time", async () => {
      const ctx = makeMinimalContext([["x", "VAL"]]);
      const pat = `${"${x}"}${"${".repeat(15000)}`;

      const startSync = performance.now();
      const syncOut = expandVariablesInPattern(ctx, pat);
      const elapsedSync = performance.now() - startSync;

      expect(syncOut).toBe(`VAL${"${".repeat(15000)}`);
      expect(elapsedSync).toBeLessThan(500);

      const startAsync = performance.now();
      const asyncOut = await expandVariablesInPatternAsync(ctx, pat);
      const elapsedAsync = performance.now() - startAsync;

      expect(asyncOut).toBe(`VAL${"${".repeat(15000)}`);
      expect(elapsedAsync).toBeLessThan(500);

      // Inside double quotes
      const dqPat = `"${pat}"`;
      const startDq = performance.now();
      const dqOut = expandVariablesInPattern(ctx, dqPat);
      const elapsedDq = performance.now() - startDq;
      expect(dqOut).toContain("VAL");
      expect(elapsedDq).toBeLessThan(500);
    });

    it("handles repeated unclosed $( in async pattern expansion in linear time", async () => {
      const ctx = makeMinimalContext();
      const pat = "$(".repeat(15000);

      const start = performance.now();
      const out = await expandVariablesInPatternAsync(ctx, pat);
      const elapsed = performance.now() - start;

      expect(out).toBe(pat);
      expect(elapsed).toBeLessThan(500);

      const dqPat = `"${pat}"`;
      const startDq = performance.now();
      const dqOut = await expandVariablesInPatternAsync(ctx, dqPat);
      const elapsedDq = performance.now() - startDq;
      expect(dqOut.length).toBeGreaterThan(0);
      expect(elapsedDq).toBeLessThan(500);
    });

    it("preserves nested closed $(...) after unclosed outer $(", async () => {
      const ctx = makeMinimalContext();
      ctx.executeScript = async () => ({
        stdout: "hi\n",
        stderr: "",
        exitCode: 0,
      });
      const pat = `${"$(".repeat(5000)}echo hi)`;
      const start = performance.now();
      const out = await expandVariablesInPatternAsync(ctx, pat);
      const elapsed = performance.now() - start;

      expect(out).toBe(`${"$(".repeat(4999)}hi`);
      expect(elapsed).toBeLessThan(500);
    });
  });

  describe("6. pattern.ts convertCharClass linear scan", () => {
    it("handles repeated unclosed [: and single quotes inside character class in linear time", () => {
      const patPosix = `[${"[:".repeat(10000)}a]`;
      const startPosix = performance.now();
      const rxPosix = patternToRegex(patPosix, true, false);
      const elapsedPosix = performance.now() - startPosix;
      expect(rxPosix.startsWith("[")).toBe(true);
      expect(rxPosix.endsWith("]")).toBe(true);
      expect(elapsedPosix).toBeLessThan(500);

      // Trailing ':]' where outer '[' has no closing ']' also stays linear
      const patTrailing = `[${"[:".repeat(10000)}]`;
      const startTrailing = performance.now();
      const rxTrailing = patternToRegex(patTrailing, true, false);
      const elapsedTrailing = performance.now() - startTrailing;
      expect(rxTrailing.startsWith("\\[")).toBe(true);
      expect(elapsedTrailing).toBeLessThan(500);

      const patQuote = `[${"'a".repeat(5000)}b]`;
      const startQuote = performance.now();
      const rxQuote = patternToRegex(patQuote, true, false);
      const elapsedQuote = performance.now() - startQuote;
      expect(rxQuote.endsWith("]")).toBe(true);
      expect(elapsedQuote).toBeLessThan(500);

      // Valid POSIX class followed by unclosed [:
      const rxMixed = patternToRegex("[[:digit:][:[:a]", true, false);
      expect(rxMixed).toContain("0-9");
    });
  });

  describe("7. prompt.ts expandPrompt \\D{ linear scan", () => {
    it("handles repeated unclosed \\D{ in linear time while preserving valid \\D{...}", () => {
      const ctx = makeMinimalContext();
      const prompt = `\\D{%Y}-${"\\D{".repeat(15000)}`;

      const start = performance.now();
      const out = expandPrompt(ctx, prompt);
      const elapsed = performance.now() - start;

      const year = String(new Date().getFullYear());
      expect(out).toBe(`${year}-${"\\D{".repeat(15000)}`);
      expect(elapsed).toBeLessThan(500);
    });
  });
});
