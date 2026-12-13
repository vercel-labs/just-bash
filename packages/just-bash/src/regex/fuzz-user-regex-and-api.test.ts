/**
 * Structured fuzz suite for `UserRegex`, `ConstantRegex`, `Bash` public API,
 * `resolveLimits` / `executionLimitProfile`, `helpers/env.ts`, and
 * `helpers/shell-quote.ts`.
 *
 * Strictly offline and deterministic (`FUZZ_SEED`, `FUZZ_SCALE`).
 */

import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import {
  mapToRecord,
  mapToRecordWithExtras,
  mergeToNullPrototype,
} from "../helpers/env.js";
import { shellJoinArgs } from "../helpers/shell-quote.js";
import { resolveLimits } from "../limits.js";
import {
  ConstantRegex,
  createUserRegex,
  type UserRegex,
} from "./user-regex.js";

const FUZZ_SEED = Number(process.env.FUZZ_SEED ?? 0x5eeda11d);
const FUZZ_SCALE = Math.max(1, Number(process.env.FUZZ_SCALE ?? 1) || 1);

function createRng(seed: number) {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min: number, max: number): number {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(this.next() * items.length)];
    },
  };
}

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= s.length) return true;
      const next = s.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function assertObjectPrototypeClean(): void {
  const proto = Object.prototype as Record<string, unknown>;
  for (const key of ["polluted", "isAdmin", "injected"]) {
    expect(key in proto).toBe(false);
  }
}

describe("fuzz: UserRegex and ConstantRegex safety", () => {
  it("handles zero-length matches across all methods without out-of-bounds throws, infinite loops, or surrogate-pair splits", () => {
    const zeroPatterns = ["", "^", "$", "a*", "\\b", "(?:)", "(a*)"];
    const inputs = ["", "a", "ab", "😀", "a😀b", "😀😀", "a\nb"];

    for (const pat of zeroPatterns) {
      for (const flags of ["", "g", "gm", "gu", "gi"]) {
        for (const inp of inputs) {
          const r = createUserRegex(pat, flags, {
            maxResults: 500,
            maxOutputBytes: 100_000,
          });
          expect(typeof r.test(inp)).toBe("boolean");
          expect(typeof r.search(inp)).toBe("number");

          // exec() loop must terminate cleanly without RE2JSGroupException
          r.lastIndex = 0;
          let steps = 0;
          while (r.exec(inp) !== null) {
            steps++;
            expect(steps).toBeLessThanOrEqual(50);
            if (!r.global) break;
          }

          r.match(inp);
          if (r.global) {
            expect([...r.matchAll(inp)].length).toBeLessThanOrEqual(50);
          }

          const repStr = r.replace(inp, "-");
          const repCb = r.replace(inp, () => "-");
          expect(hasLoneSurrogate(repStr)).toBe(false);
          expect(hasLoneSurrogate(repCb)).toBe(false);

          const parts = r.split(inp);
          expect(parts.some(hasLoneSurrogate)).toBe(false);
        }
      }
    }

    // Regression: ConstantRegex.matchAll on /u zero-length regex with astral UTF-16 must terminate
    const cr = new ConstantRegex(/(?:)/gu);
    const matches = [...cr.matchAll("😀")];
    expect(matches.map((m) => m.index)).toEqual([0, 2]);
  });

  it("handles hostile lastIndex values on UserRegex.exec() without throwing", () => {
    for (const badIdx of [
      -1,
      -100,
      999,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
    ]) {
      const r = createUserRegex("a", "g");
      r.lastIndex = badIdx;
      const res = r.exec("abc");
      if (badIdx === 999 || badIdx === Number.POSITIVE_INFINITY) {
        expect(res).toBeNull();
        expect(r.lastIndex).toBe(0);
      } else {
        expect(res === null || res[0] === "a").toBe(true);
      }
    }
  });

  it("handles parseReplacement bounds, out-of-range $N groups, named prototype keys, limits, and abort signals", () => {
    // Out-of-range $N must stay literal instead of substituting group 0 ($0)
    expect(createUserRegex("foo").replace("foo", "$9")).toBe("$9");
    expect(createUserRegex("foo").replace("foo", "$1")).toBe("$1");
    expect(createUserRegex("(foo)").replace("foo", "$2")).toBe("$2");
    expect(createUserRegex("(foo)").replace("foo", "$1")).toBe("foo");
    expect(createUserRegex("foo").replace("foo", "$0")).toBe("foo");

    // Named groups with prototype-sensitive names stay null-prototype
    for (const name of ["__proto__", "constructor", "prototype", "toString"]) {
      const rn = createUserRegex(`(?P<${name}>foo)`, "g");
      expect(rn.replace("foo", `\${${name}}`)).toBe("foo");
      const ex = rn.exec("foo");
      expect(ex?.groups).toBeDefined();
      expect(Object.getPrototypeOf(ex?.groups)).toBeNull();
      expect(ex?.groups?.[name]).toBe("foo");
    }
    assertObjectPrototypeClean();

    // Output byte limit and result count limit fail closed
    expect(() =>
      createUserRegex("a", "g", { maxOutputBytes: 10 }).replace(
        "aaaaa",
        "1234567890",
      ),
    ).toThrow(/limit/i);
    expect(() =>
      createUserRegex("a", "g", { maxResults: 2 }).match("aaaaa"),
    ).toThrow(/limit/i);

    // Pre-aborted signal fails closed
    const ac = new AbortController();
    ac.abort();
    expect(() =>
      createUserRegex("a", "g", { signal: ac.signal }).match("aaa"),
    ).toThrow("regular expression aborted");

    // Linear-time parseReplacement on deeply nested ${
    const t0 = performance.now();
    const rn = createUserRegex("(?P<a>x)", "g");
    rn.replace("x", `${"${".repeat(4000)}a${"}".repeat(4000)}`);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it("rejects invalid/duplicate flags with SyntaxError and runs ReDoS patterns in linear time", () => {
    for (const badFlags of ["xyz", "gg", "ii", "g\x00", "123"]) {
      expect(() => createUserRegex("abc", badFlags)).toThrow(SyntaxError);
    }

    // Valid flags produce a usable .native getter
    const valid = createUserRegex("abc", "gimsu");
    expect(valid.native).toBeInstanceOf(RegExp);

    // Classic catastrophic-backtracking patterns must complete fast in RE2
    const t0 = performance.now();
    const input = `${"a".repeat(2000)}!`;
    for (const pat of [
      "^(a+)+$",
      "^([a-zA-Z]+)*$",
      "^(a|aa)+$",
      `^${"(".repeat(100)}a+${")".repeat(100)}$`,
    ]) {
      const r = createUserRegex(pat, "g", {
        maxResults: 5000,
        maxOutputBytes: 1_000_000,
      });
      expect(r.test(input)).toBe(false);
    }
    expect(performance.now() - t0).toBeLessThan(1000);

    // Pattern length limit enforced
    expect(() =>
      createUserRegex("a".repeat(200), "", { maxPatternLength: 100 }),
    ).toThrow(/pattern length limit/i);
  });

  it("seeded random pattern and replacement fuzzer produces zero unexpected throws", () => {
    const rng = createRng(FUZZ_SEED ^ 0x9001);
    const patTokens = [
      "a",
      "b",
      ".",
      "*",
      "+",
      "?",
      "^",
      "$",
      "|",
      "(",
      ")",
      "[",
      "]",
      "\\d",
      "\\w",
      "\\b",
      "\\s",
      "(?:",
      "(?P<k>",
      "{0,2}",
      "\\u0041",
      "😀",
    ];
    const repTokens = [
      "$",
      "$$",
      "$&",
      "$`",
      "$'",
      "$0",
      "$1",
      "$2",
      "$99",
      "${k}",
      "${__proto__}",
      "${",
      "}",
      "\\$",
      "\\\\",
      "x",
    ];
    const inputs = ["", "a", "ab😀ba", "a\nb\nc", "😀"];
    const flagPool = ["", "g", "i", "m", "gi", "gms", "gu"];

    const iterations = 2500 * FUZZ_SCALE;
    for (let i = 0; i < iterations; i++) {
      let pat = "";
      const n = rng.int(0, 7);
      for (let j = 0; j < n; j++) pat += rng.pick(patTokens);
      const flags = rng.pick(flagPool);

      let r: UserRegex;
      try {
        r = createUserRegex(pat, flags, {
          maxResults: 200,
          maxOutputBytes: 50_000,
        });
      } catch (err) {
        expect(
          err instanceof SyntaxError ||
            (err as Error).name === "ExecutionLimitError",
        ).toBe(true);
        continue;
      }

      const inp = rng.pick(inputs);
      let rep = "";
      for (let j = 0; j < rng.int(1, 3); j++) rep += rng.pick(repTokens);

      r.test(inp);
      r.search(inp);
      r.match(inp);
      const replaced = r.replace(inp, rep);
      expect(hasLoneSurrogate(replaced)).toBe(false);
      const split = r.split(inp, 10);
      expect(split.some(hasLoneSurrogate)).toBe(false);
      if (r.global) {
        [...r.matchAll(inp)];
      }
    }
    assertObjectPrototypeClean();
  });
});

describe("fuzz: Bash public API, limits, helpers/env, and shell-quote", () => {
  it("normalizes cwd and rejects NUL bytes in Bash constructor and exec()", async () => {
    expect(() => new Bash({ cwd: "/bad\x00cwd" })).toThrow();

    for (const rawCwd of ["../escape", "relative/dir", "/a/b/../../c"]) {
      const b = new Bash({ cwd: rawCwd });
      const res = await b.exec("pwd");
      const pwd = res.stdout.trim();
      expect(pwd.startsWith("/")).toBe(true);
      expect(pwd.includes("..")).toBe(false);
    }

    const b = new Bash({ cwd: "/work" });
    await b.fs.mkdir("/work/sub", { recursive: true });
    const relRes = await b.exec("pwd", { cwd: "sub/../sub" });
    expect(relRes.stdout.trim()).toBe("/work/sub");
    await expect(b.exec("pwd", { cwd: "/bad\x00cwd" })).rejects.toThrow();
  });

  it("enforces resolveLimits validation and hardened profile ceilings", () => {
    for (const bad of [
      -1,
      Number.NaN,
      1.5,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => resolveLimits({ maxCommandCount: bad })).toThrow(RangeError);
    }
    expect(() =>
      resolveLimits(undefined, "invalid" as unknown as "normal"),
    ).toThrow(RangeError);

    const normal = resolveLimits(undefined, "normal");
    const hardened = resolveLimits(undefined, "hardened");
    expect(hardened.maxCommandCount).toBeLessThan(normal.maxCommandCount);
    expect(hardened.maxLoopIterations).toBeLessThan(normal.maxLoopIterations);
    expect(hardened.maxSourceBytes).toBeLessThan(normal.maxSourceBytes);
    expect(hardened.maxExecutionTimeMs).toBeLessThan(normal.maxExecutionTimeMs);
  });

  it("helpers/env and Bash env resist prototype pollution", async () => {
    const m = new Map<string, string>([
      ["__proto__", "val"],
      ["constructor", "c"],
      ["prototype", "p"],
      ["toString", "t"],
    ]);
    const rec1 = mapToRecord(m);
    const rec2 = mapToRecordWithExtras(
      m,
      JSON.parse('{"__proto__":"override"}') as Record<string, string>,
    );
    const rec3 = mergeToNullPrototype(
      JSON.parse('{"__proto__":{"polluted":"yes"},"a":1}') as Record<
        string,
        unknown
      >,
    );
    expect(Object.getPrototypeOf(rec1)).toBeNull();
    expect(Object.getPrototypeOf(rec2)).toBeNull();
    expect(Object.getPrototypeOf(rec3)).toBeNull();
    expect(rec1.__proto__).toBe("val");
    expect(rec2.__proto__).toBe("override");

    const hostileEnv = JSON.parse(
      '{"__proto__":{"polluted":"yes"},"constructor":"1","prototype":"2","toString":"3","SAFE":"ok"}',
    ) as Record<string, string>;
    const b = new Bash({ env: hostileEnv, executionLimitProfile: "hardened" });
    const r = await b.exec('echo "$SAFE"', { env: hostileEnv });
    expect(r.stdout).toBe("ok\n");
    assertObjectPrototypeClean();
  });

  it("shellJoinArgs seeded round-trip fuzzer preserves arbitrary bytes with zero command injection", async () => {
    const rng = createRng(FUZZ_SEED ^ 0x51e1);
    const chars = [
      "'",
      '"',
      "\\",
      "$",
      "`",
      ";",
      "|",
      "&",
      "\n",
      "\r",
      "\t",
      " ",
      "(",
      ")",
      "{",
      "}",
      "[",
      "]",
      "*",
      "?",
      "!",
      "#",
      "~",
      "😀",
      "a",
    ];
    const b = new Bash();
    const trials = 120 * FUZZ_SCALE;
    for (let i = 0; i < trials; i++) {
      let s = "";
      const len = rng.int(0, 10);
      for (let j = 0; j < len; j++) s += rng.pick(chars);
      const res = await b.exec(shellJoinArgs(["printf", "%s", s]));
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe(s);
    }
    expect(await b.fs.exists("/pwned")).toBe(false);
  });
});
