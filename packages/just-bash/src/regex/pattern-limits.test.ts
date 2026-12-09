import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { ExecutionLimitError } from "../interpreter/errors.js";
import {
  createUserRegex,
  DEFAULT_MAX_REGEX_PATTERN_LENGTH,
  UserRegex,
} from "./user-regex.js";

describe("regex pattern length limits", () => {
  it("allows patterns up to DEFAULT_MAX_REGEX_PATTERN_LENGTH and rejects longer ones", () => {
    const exact = "a".repeat(DEFAULT_MAX_REGEX_PATTERN_LENGTH);
    const regex = createUserRegex(exact);
    expect(regex.test(exact)).toBe(true);
    expect(regex.test("b")).toBe(false);

    const tooLong = "a".repeat(DEFAULT_MAX_REGEX_PATTERN_LENGTH + 1);
    expect(() => createUserRegex(tooLong)).toThrow(ExecutionLimitError);
    expect(() => createUserRegex(tooLong)).toThrow(
      `regular expression pattern length limit exceeded (${DEFAULT_MAX_REGEX_PATTERN_LENGTH})`,
    );
  });

  it("supports custom maxPatternLength and rejects invalid values", () => {
    expect(
      createUserRegex("abcd", "", { maxPatternLength: 4 }).test("abcd"),
    ).toBe(true);
    expect(() => createUserRegex("abcde", "", { maxPatternLength: 4 })).toThrow(
      ExecutionLimitError,
    );
    expect(() => createUserRegex("a", "", { maxPatternLength: -1 })).toThrow(
      "invalid regular expression limits",
    );
    expect(() =>
      createUserRegex("a", "", { maxPatternLength: Number.NaN }),
    ).toThrow("invalid regular expression limits");
  });
});

describe("re2js 2.x syntax translation and assertions", () => {
  it.each([
    "\\8",
    "\\9",
    "\\Z",
    "\\y",
    "\\h",
    "\\x",
    "\\u",
    "\\c1",
  ])("rejects unsupported escape %s instead of matching a literal", (pattern) => {
    expect(() => new UserRegex(pattern)).toThrow(SyntaxError);
  });

  it("preserves escaped backslashes and quoted RE2 literals", () => {
    for (const pattern of ["\\\\8", "\\Q\\8\\E"]) {
      const regex = new UserRegex(pattern);
      expect(regex.test("\\8")).toBe(true);
      expect(regex.test("8")).toBe(false);
    }
  });

  it("translates JavaScript Unicode, control escapes and named groups", () => {
    const regex = new UserRegex("(?<value>\\u0041\\u{1F600}\\cA)");
    expect(regex.exec("A😀\x01")?.groups).toEqual({ value: "A😀\x01" });
    expect(regex.test("u0041u{1F600}cA")).toBe(false);
  });

  it("keeps named-group characters literal inside a character class", () => {
    const regex = new UserRegex("[(?<]");
    expect(regex.test("<")).toBe(true);
    expect(regex.test("P")).toBe(false);
  });

  it.each([
    ["\\btoken\\b|item[-_ ]?code", "i", "(TOKEN)", true],
    ["\\btoken\\b|item[-_ ]?code", "i", "token_value", false],
    ["\\Btoken\\B", "", "xtokeny", true],
    ["\\Btoken\\B", "", " token ", false],
    ["^token$", "m", "before\ntoken\nafter", true],
    ["^token$", "", "before\ntoken\nafter", false],
  ])("preserves assertions for /%s/%s on %j", (pattern, flags, input, expected) => {
    expect(new UserRegex(pattern, flags).test(input)).toBe(expected);
  });
});

describe("oversized pattern compilation limits", () => {
  const build64K = "p='a'; for i in {1..16}; do p=$p$p; done";

  it("rejects oversized case pattern immediately with exit code 126", async () => {
    const bash = new Bash({
      executionLimitProfile: "hardened",
      executionLimits: { maxExecutionTimeMs: 5_000 },
    });
    const startedAt = Date.now();
    const result = await bash.exec(`${build64K}\ncase x in $p) ;; esac`, {
      signal: AbortSignal.timeout(2_000),
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `bash: regular expression pattern length limit exceeded (${DEFAULT_MAX_REGEX_PATTERN_LENGTH})\n`,
    );
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it.each([
    ["[[ == ]]", `${build64K}\n[[ x == $p ]]`],
    ["[[ =~ ]]", `${build64K}\n[[ x =~ $p ]]`],
    ["${x#$p}", `${build64K}\nx=abc; echo "\${x#$p}"`],
    ["${x//$p/}", `${build64K}\nx=abc; echo "\${x//$p/}"`],
    ["grep", `${build64K}\necho x | grep "$p"`],
    ["rg", `${build64K}\necho x | rg "$p"`],
    ["sed", `${build64K}\necho x | sed "s/$p/y/"`],
    ["awk", `${build64K}\necho x | awk -v p="$p" '$0 ~ p'`],
    ["expr", `${build64K}\nexpr x : "$p"`],
    ["jq test", `${build64K}\necho '"x"' | jq --arg p "$p" 'test($p)'`],
  ])("rejects oversized pattern in %s quickly with exit code 126", async (_label, script) => {
    const bash = new Bash({
      executionLimitProfile: "hardened",
      executionLimits: { maxExecutionTimeMs: 5_000 },
    });
    const startedAt = Date.now();
    const result = await bash.exec(script, {
      signal: AbortSignal.timeout(2_000),
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "regular expression pattern length limit exceeded",
    );
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("handles unclosed bracket, escaped bracket, and extglob patterns in linear time", async () => {
    const bash = new Bash({
      executionLimitProfile: "hardened",
      executionLimits: { maxExecutionTimeMs: 5_000 },
    });
    const startedAt = Date.now();
    const brackets = await bash.exec(
      "p='['; for i in {1..14}; do p=$p$p; done\ncase x in $p) ;; esac",
    );
    const extglobs = await bash.exec(
      "shopt -s extglob\np='*('; for i in {1..13}; do p=$p$p; done\ncase x in $p) ;; esac",
    );
    const escapedBrackets = await bash.exec(
      "p='[\\]'; for i in {1..13}; do p=$p$p; done\nx=abc; echo \"${x#$p}\"",
    );
    const deepExtglob = await bash.exec(
      "shopt -s extglob\na=''; b=''; for ((i=0; i<300; i++)); do a+='@('; b+=')'; done\np=\"${a}x${b}\"\nx=x; echo \"${x#$p}\"",
    );
    const globExtglob = await bash.exec(
      "shopt -s extglob\ntouch /tmp/a\np='*('; for i in {1..13}; do p=$p$p; done\necho /tmp/$p",
    );
    const elapsedMs = Date.now() - startedAt;

    expect(brackets.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    expect(extglobs.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    expect(escapedBrackets.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    expect(deepExtglob.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    expect(deepExtglob.stderr).toContain("extglob maximum depth");
    expect(globExtglob.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("handles repeated malformed POSIX prefixes below the regex cap in linear time", async () => {
    const bash = new Bash({
      executionLimitProfile: "hardened",
      executionLimits: { maxExecutionTimeMs: 5_000 },
    });
    const startedAt = Date.now();
    // 4096 chars of `[:` expands to ~6 KiB regex (well below 16 KiB cap)
    const malformedPosix = await bash.exec(
      "p='[:'; for i in {1..11}; do p=$p$p; done\nx=abc; echo \"${x#$p}\"",
    );
    // Same with a trailing escaped `\]` so `indexOf("]")` succeeds and tests failedBrackets memoization
    const malformedPosixEscaped = await bash.exec(
      'p=\'[:\'; for i in {1..11}; do p=$p$p; done\np="${p}\\\\]"\nx=abc; echo "${x#$p}"',
    );
    // Extglob containing unclosed `[` followed by a `]` outside the extglob range
    const extglobBracketOutside = await bash.exec(
      "shopt -s extglob\np='['; for i in {1..11}; do p=$p$p; done\np=\"@($p)]\"\ncase x in $p) echo match;; *) echo nomatch;; esac",
    );
    const elapsedMs = Date.now() - startedAt;

    expect(malformedPosix.exitCode).toBe(0);
    expect(malformedPosix.stdout).toBe("abc\n");
    expect(malformedPosixEscaped.exitCode).toBe(0);
    expect(malformedPosixEscaped.stdout).toBe("abc\n");
    expect(extglobBracketOutside.exitCode).toBe(0);
    expect(extglobBracketOutside.stdout).toBe("nomatch\n");
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("preserves bracket matching across extglob alternatives", async () => {
    const bash = new Bash();
    const altBracket = await bash.exec(
      "p='@([[|[ab])'; [[ b == $p ]] && echo match || echo nomatch",
    );
    const threeAlts = await bash.exec(
      "p='@([[|[ab]|foo)'; [[ a == $p ]] && echo match || echo nomatch",
    );
    const caseAltBracket = await bash.exec(
      "shopt -s extglob; p='@([[|[ab])'; case b in $p) echo match;; *) echo nomatch;; esac",
    );

    expect(altBracket.exitCode).toBe(0);
    expect(altBracket.stdout).toBe("match\n");
    expect(threeAlts.exitCode).toBe(0);
    expect(threeAlts.stdout).toBe("match\n");
    expect(caseAltBracket.exitCode).toBe(0);
    expect(caseAltBracket.stdout).toBe("match\n");
  });

  it("propagates ExecutionLimitError when rg loads an oversized .gitignore pattern", async () => {
    const bash = new Bash({
      executionLimitProfile: "hardened",
      executionLimits: { maxExecutionTimeMs: 5_000 },
    });
    const result = await bash.exec(
      `${build64K}\nmkdir -p /tmp/rg-ignore\nprintf '%s\\n' "$p" > /tmp/rg-ignore/.gitignore\necho needle > /tmp/rg-ignore/file.txt\nrg needle /tmp/rg-ignore`,
      { signal: AbortSignal.timeout(2_000) },
    );

    expect(result.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "regular expression pattern length limit exceeded",
    );
  });
});
