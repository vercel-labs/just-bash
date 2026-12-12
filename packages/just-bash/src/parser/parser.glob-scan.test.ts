import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { parse } from "./parser.js";

describe("linear-time word and lexer scanning for unterminated delimiters", () => {
  const linearPayloads: Array<[string, string]> = [
    ["repeated unclosed [[: (6 KB)", `echo ${"[[:".repeat(2048)}`],
    ["repeated unclosed [[: (98 KB)", `echo ${"[[:".repeat(32_768)}`],
    ["repeated unclosed [. (65 KB)", `echo ${"[.".repeat(32_768)}`],
    ["repeated unclosed [= (65 KB)", `echo ${"[=".repeat(32_768)}`],
    ["repeated [' with odd quote (65 KB)", `echo ${"['".repeat(32_767)}['`],
    ["repeated unclosed [a (65 KB)", `echo ${"[a".repeat(32_768)}`],
    [
      "repeated nested array brackets a[[[[ (65 KB)",
      `echo a${"[".repeat(65_536)}`,
    ],
    [
      "repeated [[: with trailing :] and aborting quote",
      `echo ${"[[:".repeat(8192)}:]"`,
    ],
    ["repeated unclosed extglob *( (65 KB)", `echo ${"*(".repeat(32_768)}`],
    ["repeated unclosed { in argument (32 KB)", `echo ${"{".repeat(32_768)}`],
    ["repeated unclosed { in command position (32 KB)", "{".repeat(32_768)],
    [
      "deeply nested non-expanding braces (32 KB)",
      `echo ${"{".repeat(16_384)}a${"}".repeat(16_384)}`,
    ],
    [
      "deeply nested braces around range (16 KB)",
      `echo ${"{".repeat(8192)}1..2${"}".repeat(8192)}`,
    ],
  ];

  it.each(linearPayloads)("parses %s in linear time", (_name, script) => {
    const start = performance.now();
    try {
      parse(script);
    } catch {
      // Syntax errors (e.g. unclosed quotes or bare '(' tokens) are expected
      // for some malformed inputs; the invariant is bounded linear parse time.
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(2000);
  });

  it("executes repeated unclosed [[: quickly and preserves literal output", async () => {
    const payload = "[[:".repeat(2048);
    const bash = new Bash();
    const start = performance.now();
    const result = await bash.exec(`echo ${payload}`);
    const elapsedMs = performance.now() - start;

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${payload}\n`);
    expect(elapsedMs).toBeLessThan(2000);
  });

  it("preserves character class, extglob, and brace expansion semantics", async () => {
    const bash = new Bash({
      files: {
        "/dir/a": "",
        "/dir/1": "",
        "/dir/]": "",
        "/dir/foo": "",
        "/dir/bar": "",
        "/dir/baz": "",
      },
      cwd: "/dir",
    });

    const posix = await bash.exec("echo [[:alpha:]] [[:digit:]] []a] [^]1]");
    expect(posix.exitCode).toBe(0);
    expect(posix.stdout).toBe("a 1 ] a a\n");

    const quotedBracket = await bash.exec("echo [^'1]']");
    expect(quotedBracket.exitCode).toBe(0);
    expect(quotedBracket.stdout).toBe("a\n");

    const escapedQuote = await bash.exec('echo [\\"]');
    expect(escapedQuote.exitCode).toBe(0);
    expect(escapedQuote.stdout).toBe('["]\n');

    const varInBrackets = await bash.exec('x=1; y=9; echo ["$x"] ["$y"]');
    expect(varInBrackets.exitCode).toBe(0);
    expect(varInBrackets.stdout).toBe("1 [9]\n");

    const extglob = await bash.exec("shopt -s extglob; echo @(foo|b@(ar|az))");
    expect(extglob.exitCode).toBe(0);
    expect(extglob.stdout).toBe("bar baz foo\n");

    const braces = await bash.exec("echo {a,b} {1..3} {foo} {a,b}{{{");
    expect(braces.exitCode).toBe(0);
    expect(braces.stdout).toBe("a b 1 2 3 {foo} a{{{ b{{{\n");
  });
});
