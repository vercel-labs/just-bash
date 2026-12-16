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
    [
      "unclosed [a inside comma brace expansion (65 KB)",
      `echo {a,${"[a".repeat(32_768)}}`,
    ],
    [
      "unclosed [[: inside comma brace expansion (98 KB)",
      `echo {a,${"[[:".repeat(32_768)}}`,
    ],
    ["repeated unclosed $[ arithmetic (64 KB)", `echo ${"$[".repeat(32_000)}`],
    [
      "double-quoted repeated unclosed $[ arithmetic (64 KB)",
      `echo "${"$[".repeat(32_000)}"`,
    ],
    [
      "deep nested subshells with spaced parens (50 KB)",
      `${"(".repeat(3500)}a${" ".repeat(40_000)}${" )".repeat(3500)}`,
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

  it("does not overflow the call stack on deep leading parentheses", () => {
    const script = `${"(".repeat(5000)}a b)`;
    const start = performance.now();
    try {
      parse(script);
    } catch (error) {
      expect(error).not.toBeInstanceOf(RangeError);
    }
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it.each([
    "\n # Don't remove this comment",
    "# Ignore these delimiters: )) && (",
  ])("looks past shell comments when classifying nested ((: %s", async (comment) => {
    const script = `((:) &&${comment}
 ((:) && (echo ok) )
)`;
    const result = await new Bash().exec(script);
    expect(result.stdout).toBe("ok\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("keeps hashes within words during (( lookahead", async () => {
    const script = `((:) &&
 (echo word#'suffix' $(echo word)#suffix word\\ #suffix word\\
#suffix) &&
 (( n = 16#ff + (2 * 3) )) &&
 ((:) && (echo "$n") )
)`;
    const result = await new Bash().exec(script);
    expect(result.stdout).toBe(
      "word#suffix word#suffix word #suffix word#suffix\n261\n",
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("keeps a leading hash in an extglob pattern during (( lookahead", async () => {
    const result = await new Bash().exec(
      `((:; [[ "#ready" == @(#ready|ready) ]] && echo ok) ) # Bob's check`,
    );
    expect(result.stdout).toBe("ok\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("keeps hashes in parameter defaults and sees arithmetic later on the line", async () => {
    const result = await new Bash().exec(
      `((:; echo \${LABEL:- #default}; ((n = 1)); echo "$n") )`,
    );
    expect(result.stdout).toBe("#default\n1\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("keeps hashes in array subscripts and sees arithmetic later on the line", async () => {
    const result = await new Bash().exec(
      `((:; declare -A labels; labels[release #1]=ready; ((n = 1)); echo "\${labels[release #1]} $n") )`,
    );
    expect(result.stdout).toBe("ready 1\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("lets the lexer read heredocs after deciding the outer ((", async () => {
    const result = await new Bash().exec(`((:) && cat <<'EOF'
# John's notes
It's ready
EOF
 ((:) && (echo ok) )
)`);
    expect(result.stdout).toBe("# John's notes\nIt's ready\nok\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("shares brace scan state across nested comma expansions wrapping large quoted brace literals", () => {
    const innerQuotedBraces = `'${"{}".repeat(50_000)}'`;
    const nested = `${"{a,".repeat(150)}${innerQuotedBraces}${"}".repeat(150)}`;
    const start = performance.now();
    const ast = parse(`echo ${nested}`);
    expect(ast.statements.length).toBe(1);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("handles unclosed parameter array subscript ${a[} without rewinding", () => {
    const start = performance.now();
    expect(() => parse("echo ${a[}")).not.toThrow(RangeError);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("recognizes extglob operator separated from ( by backslash-newline", async () => {
    const bash = new Bash({
      files: {
        "/dir/foo": "",
        "/dir/bar": "",
        "/dir/baz": "",
      },
      cwd: "/dir",
    });

    const result = await bash.exec("shopt -s extglob\necho @\\\n(foo|bar)");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("bar foo\n");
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
