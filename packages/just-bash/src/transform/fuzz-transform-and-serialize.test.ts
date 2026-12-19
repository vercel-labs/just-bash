/**
 * Structured fuzz suite for AST serialization (`parse -> serialize -> parse`),
 * `TransformPipeline`, `CommandCollectorPlugin`, and `TeePlugin`.
 *
 * Strictly offline and deterministic (`FUZZ_SEED`, `FUZZ_SCALE`).
 */

import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import type { ScriptNode } from "../ast/types.js";
import { Bash } from "../Bash.js";
import { parse } from "../parser/parser.js";
import { BashTransformPipeline } from "./pipeline.js";
import { CommandCollectorPlugin } from "./plugins/command-collector.js";
import { TeePlugin } from "./plugins/tee-plugin.js";
import { serialize } from "./serialize.js";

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

describe("fuzz: AST parse -> serialize -> parse and execution equivalence", () => {
  it("preserves exact execution semantics across heredocs, ANSI-C quotes, braced params, and arithmetic edge cases", async () => {
    const scripts: readonly [string, string][] = [
      ["echo $'foo\\'; echo PWNED #'", "ANSI-C quote with single quote"],
      ["echo $'line1\\nline2\\t\\x41'", "ANSI-C quote with newline/tab/hex"],
      ["echo $'a\\nb\\'c\\\\d\\x01e'", "ANSI-C quote with control byte"],
      ["cat <<EOF | grep a\nalpha\nbeta\nEOF", "heredoc in pipeline"],
      ["cat <<EOF && echo after\nhello\nEOF", "heredoc before &&"],
      ["cat <<EOF || echo fallback\nhello\nEOF", "heredoc before ||"],
      ["cat <<EOF; echo next\nhello\nEOF", "heredoc before ;"],
      ["cat <<A <<B\n1\nA\n2\nB", "multiple heredocs on one command"],
      ["cat <<A && cat <<B\n1\nA\n2\nB", "two heredocs across &&"],
      ["cat <<\"E'O'F\"\nbody\nE'O'F", "heredoc delimiter with single quote"],
      [
        'cat <<"E\'\\"F"\nbody\nE\'"F',
        "heredoc delimiter with single and double quotes",
      ],
      ["cat <<EOF\nEOF", "empty heredoc"],
      ["cat <<-EOF\n\thello\n\tEOF", "tab-stripped heredoc"],
      ["if cat <<EOF\nhi\nEOF\nthen echo ok; fi", "heredoc in if condition"],
      ["(cat <<EOF\nhi\nEOF\n)", "heredoc in subshell"],
      ["{ cat <<EOF\nhi\nEOF\n}", "heredoc in group"],
      ["echo $(cat <<EOF\nhi\nEOF\n)", "heredoc in command substitution"],
      ["echo $(cat <<EOF\nhello\nEOF\n) | cat", "heredoc in cmdsub in pipe"],
      ["case x in x) cat <<EOF\nhi\nEOF\n;; esac", "heredoc in case item"],
      ["for i in 1; do cat <<EOF\n$i\nEOF\ndone", "heredoc in for body"],
      ["if true; then cat; fi <<EOF\nfrom-if\nEOF", "heredoc attached to if"],
      ["(cat) <<EOF\nfrom-sub\nEOF", "heredoc attached to subshell"],
      ["{ cat; } <<EOF\nfrom-grp\nEOF", "heredoc attached to group"],
      ["cat <<EOF &\nhi\nEOF\nwait", "background command with heredoc"],
      [
        'foo=hi; echo "${foo}bar"',
        "braced param before ident in double quotes",
      ],
      ["foo=hi; echo ${foo}_bar", "braced param before ident unquoted"],
      [
        "x=hi; cat <<EOF\n${x}there\nEOF",
        "braced param before ident in heredoc",
      ],
      ["x=hi; echo ${y:-${x}there}", "braced param inside default expansion"],
      ['set -- a b c; echo "${1}0"', "positional param before digit"],
      ["a=5; echo $(( -(-a) + +(+a) ))", "double unary +/- in arithmetic"],
      ["echo {1..5..2}", "brace range with step"],
      ["arr=(a b c); echo ${arr[1]}", "array assignment and subscript"],
      ["[[ a == a && ( b != c || ! -z d ) ]]", "conditional command"],
      ["echo 'unicode: café 日本語'", "unicode in single quotes"],
    ];

    for (const [script, label] of scripts) {
      const ast1 = parse(script);
      const serialized = serialize(ast1);
      // Must re-parse cleanly without throwing.
      expect(
        () => parse(serialized),
        `re-parse failed for ${label}`,
      ).not.toThrow();

      const r1 = await new Bash().exec(script);
      const r2 = await new Bash().exec(serialized);
      expect(r2.stdout, `stdout mismatch for ${label}`).toBe(r1.stdout);
      expect(r2.exitCode, `exitCode mismatch for ${label}`).toBe(r1.exitCode);
    }
  });

  it("safely escapes plugin-constructed SingleQuoted nodes containing single quotes", async () => {
    const syntheticAst: ScriptNode = {
      type: "Script",
      statements: [
        {
          type: "Statement",
          pipelines: [
            {
              type: "Pipeline",
              commands: [
                {
                  type: "SimpleCommand",
                  assignments: [],
                  name: {
                    type: "Word",
                    parts: [{ type: "Literal", value: "printf" }],
                  },
                  args: [
                    {
                      type: "Word",
                      parts: [{ type: "Literal", value: "%s" }],
                    },
                    {
                      type: "Word",
                      parts: [
                        {
                          type: "SingleQuoted",
                          value: "a'; touch /pwned #",
                        },
                      ],
                    },
                  ],
                  redirections: [],
                },
              ],
              negated: false,
            },
          ],
          operators: [],
          background: false,
        },
      ],
    };

    const serialized = serialize(syntheticAst);
    const bash = new Bash();
    const res = await bash.exec(serialized);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("a'; touch /pwned #");
    expect(await bash.fs.exists("/pwned")).toBe(false);
  });

  it(
    "seeded grammar fuzzer round-trips random scripts through parse -> serialize -> parse",
    async () => {
      const rng = createRng(FUZZ_SEED ^ 0x6001);
      const words = [
        "a",
        "b",
        "123",
        "'hi'",
        "'a b'",
        '"$x"',
        '"${x}y"',
        "$'a\\nb'",
        "$'x\\'y'",
        "a\\ b",
        "a\\$b",
        "${x:-def}",
        "${x//a/b}",
        "${#x}",
        "$((1+2))",
        "$(( -(-1) ))",
        "$(echo ok)",
        "`echo ok`",
        "{a,b}",
        "{1..3}",
        "~",
      ];
      const ops = ["|", "|&", "&&", "||", ";", "\n"];
      const redirs = ["", " > /tmp/f", " 2>&1", " <<< hi", " < /dev/null"];

      const iterations = 1500 * FUZZ_SCALE;
      let execChecked = 0;
      const execTarget = 40 * FUZZ_SCALE;

      for (let i = 0; i < iterations; i++) {
        const parts: string[] = [];
        const nCmds = rng.int(1, 3);
        for (let c = 0; c < nCmds; c++) {
          if (c > 0) parts.push(rng.pick(ops));
          const nArgs = rng.int(1, 3);
          const cmdWords = ["echo"];
          for (let a = 1; a < nArgs; a++) {
            cmdWords.push(rng.pick(words));
          }
          parts.push(cmdWords.join(" ") + rng.pick(redirs));
        }
        const script = parts.join(" ");

        let ast1: ScriptNode;
        try {
          ast1 = parse(script);
        } catch {
          continue;
        }

        const serialized = serialize(ast1);
        expect(() => parse(serialized)).not.toThrow();

        if (execChecked < execTarget && !script.includes("> /tmp/f")) {
          execChecked++;
          const r1 = await new Bash({ env: { x: "val" } }).exec(script);
          const r2 = await new Bash({ env: { x: "val" } }).exec(serialized);
          expect(r2.stdout).toBe(r1.stdout);
          expect(r2.exitCode).toBe(r1.exitCode);
        }
      }
    },
    15_000 * FUZZ_SCALE,
  );
});

describe("fuzz: CommandCollectorPlugin, TeePlugin, and TransformPipeline", () => {
  it("CommandCollectorPlugin captures commands across redirections, heredocs, arithmetic, conditionals, braces, case patterns, and quoted names", () => {
    const pipeline = new BashTransformPipeline().use(
      new CommandCollectorPlugin(),
    );
    const probes: readonly [string, string][] = [
      ["echo hi > $(secret_redir)", "secret_redir"],
      ["cat <<< $(secret_herestr)", "secret_herestr"],
      ["cat <<EOF\n$(secret_heredoc)\nEOF", "secret_heredoc"],
      ["cat < <(secret_procsub_redir)", "secret_procsub_redir"],
      ["(( $(secret_arith_cmd) ))", "secret_arith_cmd"],
      ["echo $(( $(secret_arith_exp) ))", "secret_arith_exp"],
      [
        "for ((i=$(secret_cfor1); i<$(secret_cfor2); i+=$(secret_cfor3))); do true; done",
        "secret_cfor1",
      ],
      ["for ((i=0; i<$(secret_cfor2); i++)); do true; done", "secret_cfor2"],
      ["for ((i=0; i<1; i+=$(secret_cfor3))); do true; done", "secret_cfor3"],
      ["[[ $(secret_cond1) == $(secret_cond2) ]]", "secret_cond1"],
      ["[[ $(secret_cond1) == $(secret_cond2) ]]", "secret_cond2"],
      ["[[ -n $(secret_cond_unary) ]]", "secret_cond_unary"],
      ["echo {$(secret_brace),b}", "secret_brace"],
      ["case x in $(secret_casepat)) echo ok;; esac", "secret_casepat"],
      ["x=abc; echo ${x:$(secret_substr):1}", "secret_substr"],
      [
        'cat <<EOF\n"${x:-$(( $(secret_deep) + ${y:-$(secret_arith_braced)} ))}"\nEOF',
        "secret_arith_braced",
      ],
      ["'secret_sq' arg", "secret_sq"],
      ['"secret_dq" arg', "secret_dq"],
      ["\\secret_esc arg", "secret_esc"],
      ["sec'ret'_mix arg", "secret_mix"],
      ["if true; then true; fi > $(secret_if_redir)", "secret_if_redir"],
      ["( true ) > $(secret_sub_redir)", "secret_sub_redir"],
      ["{ true; } > $(secret_grp_redir)", "secret_grp_redir"],
      ["f() { true; } > $(secret_fn_redir)", "secret_fn_redir"],
    ];

    for (const [script, expectedCmd] of probes) {
      const res = pipeline.transform(script);
      expect(
        res.metadata.commands,
        `CommandCollectorPlugin missed ${expectedCmd} in: ${script}`,
      ).toContain(expectedCmd);
      expect(Object.getPrototypeOf(res.metadata)).toBeNull();
    }

    // Quoted heredocs do not execute expansions and must not produce false positives.
    const quotedRes = pipeline.transform("cat <<'EOF'\n$(not_executed)\nEOF");
    expect(quotedRes.metadata.commands).toEqual(["cat"]);
  });

  it("TeePlugin preserves exit codes across short-circuit &&/|| chains, negations, and heredocs", async () => {
    const fixedDate = new Date("2024-01-15T10:30:45.123Z");
    const chains = [
      "true | false && echo a | cat",
      "false | true || echo a | cat",
      "false | true && echo a | cat || echo b | cat",
      "true | false && ! echo a | grep nope",
      "true | false || ! echo a | grep nope",
      "cat <<EOF | grep a\nalpha\nbeta\nEOF",
      "cat <<EOF | grep a && echo ok | cat\nalpha\nEOF",
    ];

    for (const script of chains) {
      const plain = new Bash();
      const withTee = new Bash();
      withTee.registerTransformPlugin(
        new TeePlugin({ outputDir: "/tmp/tee", timestamp: fixedDate }),
      );
      const r1 = await plain.exec(script);
      const r2 = await withTee.exec(script);
      expect(r2.stdout, `stdout mismatch for ${script}`).toBe(r1.stdout);
      expect(r2.exitCode, `exitCode mismatch for ${script}`).toBe(r1.exitCode);
    }
  });

  it("TeePlugin resists command injection and variable expansion via hostile outputDir", async () => {
    const fixedDate = new Date("2024-01-15T10:30:45.123Z");
    const hostileDirs = [
      "/tmp/$SECRET",
      "/tmp/dir'q/$SECRET",
      "/tmp/a\ntouch /pwned",
      "/tmp/a$(touch /pwned)",
      "/tmp/a`touch /pwned`",
      "/tmp/a;touch /pwned",
      "/tmp/a b/$HOME",
    ];

    for (const dir of hostileDirs) {
      const res = new BashTransformPipeline()
        .use(new TeePlugin({ outputDir: dir, timestamp: fixedDate }))
        .transform("echo hi | cat");
      const bash = new Bash({ env: { SECRET: "LEAKED", HOME: "/leaked" } });
      await bash.exec(res.script);
      expect(await bash.fs.exists("/pwned")).toBe(false);
      expect(await bash.fs.exists("/tmp/LEAKED")).toBe(false);
      expect(await bash.fs.exists("/tmp/dir'q/LEAKED")).toBe(false);
    }

    // Invalid / traversal directories fail closed
    for (const badDir of ["relative/dir", "/tmp/../etc", "/tmp/a\x00b"]) {
      expect(() =>
        new BashTransformPipeline()
          .use(new TeePlugin({ outputDir: badDir, timestamp: fixedDate }))
          .transform("echo hi | cat"),
      ).toThrow();
    }
  });

  it("BashTransformPipeline validates maxSourceBytes and stays linear-time on large scripts", () => {
    for (const badLimit of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(() => new BashTransformPipeline(badLimit)).toThrow();
    }
    expect(() =>
      new BashTransformPipeline(16).transform("echo 12345678901234567890"),
    ).toThrow();

    const start = performance.now();
    const bigScript = Array.from(
      { length: 200 },
      (_, i) => `echo "item_${i}" | cat`,
    ).join("\n");
    const result = new BashTransformPipeline()
      .use(new CommandCollectorPlugin())
      .transform(bigScript);
    expect(result.metadata.commands).toEqual(["cat", "echo"]);
    expect(() => parse(result.script)).not.toThrow();
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("preserves distilled spec-corpus edge cases across parse -> serialize -> parse -> serialize", async () => {
    const trickyCorpus = [
      // Quoted/unquoted array subscripts inside [[ -v ... ]] (closing `]` after Glob `[`)
      `typeset -A assoc\nassoc=([empty]='' [k]=v)\n[[ -v assoc["empty"] ]]\necho $?`,
      `typeset -a arr\narr=('' x)\nzero=0\n[[ -v arr[zero+1] ]]\necho $?`,
      // Nested subshells and command-sub subshells must not collapse into ((...)) / $((...))
      `(( echo 1\necho 2 ) )`,
      `echo $(( echo 1\necho 2 ) )`,
      // Backtick command substitution escaping (plain and inside double quotes)
      `echo 1 \`echo $\`\necho 2 \`echo \\$\`\necho 3 \`echo \\\\$\``,
      `echo "1 \`echo $\`"\necho "2 \`echo \\\\$\`"`,
      `echo "123 \`[[ $(echo \\\\\\" > /tmp/out) ]]\` 456"`,
      `echo \`echo \\\\\\"foo\\\\\\"\``,
      // Invalid numeric-subscript arithmetic error node must stay idempotent
      `(( 1[2] = 3 ))\necho $?`,
      // Unquoted heredoc containing backticks and nested-subshell command substitution
      `cat <<EOF\n\`echo \\\\$\` $( (echo hi) )\nEOF`,
    ];

    for (const script of trickyCorpus) {
      const ast1 = parse(script);
      const ser1 = serialize(ast1);
      const ast2 = parse(ser1);
      const ser2 = serialize(ast2);
      const ast3 = parse(ser2);
      const ser3 = serialize(ast3);
      expect(ser3, `non-idempotent serialization for:\n${script}`).toBe(ser2);
    }

    // Execution equivalence for nested subshells & [[ -v assoc["empty"] ]]
    for (const script of [
      `typeset -A assoc; assoc=([empty]='' [k]=v); [[ -v assoc["empty"] ]]; echo $?`,
      `(( echo a; echo b ) )`,
      `echo $(( echo a; echo b ) )`,
    ]) {
      const b1 = new Bash();
      const b2 = new Bash();
      const orig = await b1.exec(script);
      const roundTripped = await b2.exec(serialize(parse(script)));
      expect(roundTripped.stdout).toBe(orig.stdout);
      expect(roundTripped.exitCode).toBe(orig.exitCode);
    }
  });

  it("combined CommandCollectorPlugin + TeePlugin seeded fuzzer preserves parseability and execution semantics", async () => {
    const rng = createRng(FUZZ_SEED ^ 0x5c05);
    const pipelineBoth = new BashTransformPipeline()
      .use(new CommandCollectorPlugin())
      .use(new TeePlugin({ outputDir: "/tmp/tee-comb" }));
    const pipelineReversed = new BashTransformPipeline()
      .use(new TeePlugin({ outputDir: "/tmp/tee-comb" }))
      .use(new CommandCollectorPlugin());

    const atoms = [
      'echo "hello"',
      "echo 'a b'",
      "printf '%s\\n' foo",
      "true",
      "false",
      "cat",
      "wc -c",
      "tr a-z A-Z",
      "echo $(echo sub)",
      "echo $((1 + 2))",
      "cat <<EOF\nhello world\nEOF",
      "cat <<< 'herestr'",
      "(echo in_sub)",
      "{ echo in_grp; }",
      "if true; then echo yes; else echo no; fi",
      "for i in 1 2; do echo $i; done",
      "case a in a) echo matched;; esac",
    ];
    const ops = [" | ", " && ", " || ", "; ", "\n"];

    const iterations = 500 * FUZZ_SCALE;
    for (let i = 0; i < iterations; i++) {
      const n = rng.int(1, 4);
      let script = "";
      for (let j = 0; j < n; j++) {
        if (j > 0) script += script.endsWith("EOF") ? "\n" : rng.pick(ops);
        script += rng.pick(atoms);
      }
      try {
        parse(script);
      } catch {
        continue;
      }
      const r1 = pipelineBoth.transform(script);
      expect(() => parse(r1.script)).not.toThrow();
      expect(() => parse(serialize(parse(r1.script)))).not.toThrow();
      const r2 = pipelineReversed.transform(script);
      expect(() => parse(r2.script)).not.toThrow();
    }

    for (const [script, expectedCmds] of [
      ["echo hello | tr a-z A-Z", ["echo", "tr"]],
      ["true | false && echo yes | cat", ["true", "false", "echo", "cat"]],
      ["false | true || echo fallback | cat", ["false", "true", "echo", "cat"]],
      ["cat <<EOF | tr a-z A-Z\nhello\nEOF", ["cat", "tr"]],
      [
        "set -o pipefail; false | true; echo pf=$?",
        ["set", "false", "true", "echo"],
      ],
    ] as const) {
      const bOrig = new Bash();
      const bTrans = new Bash();
      await bTrans.fs.mkdir("/tmp/tee-comb", { recursive: true });
      const orig = await bOrig.exec(script);
      const transformed = pipelineBoth.transform(script);
      const trans = await bTrans.exec(transformed.script);
      expect(trans.stdout, script).toBe(orig.stdout);
      expect(trans.stderr, script).toBe(orig.stderr);
      expect(trans.exitCode, script).toBe(orig.exitCode);
      for (const cmd of expectedCmds) {
        expect(transformed.metadata.commands).toContain(cmd);
      }
    }

    // Prototype-chain command names must stay isolated in null-prototype metadata
    for (const key of [
      "constructor",
      "prototype",
      "__proto__",
      "toString",
      "valueOf",
      "hasOwnProperty",
    ]) {
      const res = pipelineBoth.transform(`${key} a | ${key} b`);
      expect(Object.getPrototypeOf(res.metadata)).toBeNull();
      expect(res.metadata.commands).toContain(key);
      expect(() => parse(res.script)).not.toThrow();
    }
  });
});
