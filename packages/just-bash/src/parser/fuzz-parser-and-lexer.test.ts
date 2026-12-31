import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { ArithmeticError } from "../interpreter/errors.js";
import { Lexer, LexerError } from "./lexer.js";
import { parse } from "./parser.js";
import { MAX_PARSER_DEPTH, ParseException } from "./types.js";

const FUZZ_SEED = (() => {
  const raw = process.env.FUZZ_SEED;
  if (!raw) return 0x5eed1337;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed >>> 0 : 0x5eed1337;
})();

const FUZZ_SCALE = (() => {
  const raw = process.env.FUZZ_SCALE;
  if (!raw) return 1;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
})();

interface Rng {
  next(): number;
  int(min: number, max: number): number;
  chance(probability: number): boolean;
  pick<T>(items: readonly T[]): T;
}

function createRng(seed: number): Rng {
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
    chance(probability: number): boolean {
      return this.next() < probability;
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(this.next() * items.length)];
    },
  };
}

function isExpectedParserError(error: unknown): boolean {
  return (
    error instanceof ParseException ||
    error instanceof LexerError ||
    error instanceof ArithmeticError
  );
}

function assertSafeParse(script: string, alsoTokenize = false): void {
  if (alsoTokenize) {
    try {
      new Lexer(script).tokenize();
    } catch (error) {
      if (!isExpectedParserError(error)) {
        throw new Error(
          `Unexpected Lexer crash on ${JSON.stringify(script)}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
        );
      }
    }
  }
  try {
    parse(script);
  } catch (error) {
    if (!isExpectedParserError(error)) {
      throw new Error(
        `Unexpected parse() crash on ${JSON.stringify(script)}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      );
    }
  }
}

const GRAMMAR_TOKENS = [
  "echo",
  "cat",
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "in",
  "do",
  "done",
  "while",
  "until",
  "case",
  "esac",
  "function",
  "select",
  "time",
  "coproc",
  "[[",
  "]]",
  "[",
  "]",
  "((",
  "))",
  "(",
  ")",
  "{",
  "}",
  ";",
  ";;",
  ";&",
  ";;&",
  "|",
  "||",
  "&&",
  "&",
  "|&",
  "!",
  "\n",
  "\\\n",
  "<",
  ">",
  ">>",
  "<<",
  "<<-",
  "<<<",
  "<&",
  ">&",
  "<>",
  ">|",
  "&>",
  "{fd}>file",
  "<(echo 1)",
  ">(cat)",
  "$",
  "$a",
  "$1",
  "$@",
  "$*",
  "$?",
  "$$",
  "$#",
  "${a}",
  "${#a}",
  "${a:-b}",
  "${a:=b}",
  "${a:+b}",
  "${a:?b}",
  "${a#p}",
  "${a##p}",
  "${a%p}",
  "${a%%p}",
  "${a/p/r}",
  "${a//p/r}",
  "${a:1:2}",
  "${a^^}",
  "${a,,}",
  "${a@Q}",
  "${a@E}",
  "${a@P}",
  "${a@A}",
  "${a@K}",
  "${!a}",
  "${!a@}",
  "${!a[@]}",
  "${a[0]}",
  "$((",
  "$((1+2))",
  "$((a[0]+=1))",
  "$((a?b:c))",
  "$((64#_@))",
  "$((2#101))",
  "$((0x1f))",
  "$((a++ + --b))",
  "$((1,2,3))",
  "$[",
  "$[1+2]",
  "$(echo hi)",
  "`echo hi`",
  "'single'",
  '"double $a"',
  "$'\\x41\\u0041\\U0001f600\\cA\\101'",
  '$"l10n"',
  "{1..10..2}",
  "{a..z}",
  "{a,{b,c}}",
  "@(a|b)",
  "!(a|b)",
  "+(a|b)",
  "?(a|b)",
  "*(a|b)",
  "[[:alpha:]]",
  "[z-a]",
  "=~",
  "==",
  "!=",
  "-eq",
  "-z",
  "-v",
  "-R",
  "a=1",
  "a+=(1 2)",
  "a[0]=1",
  "a=([k]=v)",
  "<<EOF\nhello\nEOF\n",
  "<<'EOF'\n$a\nEOF\n",
  "<<-EOF\n\thello\n\tEOF\n",
  "# comment\n",
  "\\",
  "\0",
  "\ud800",
  "\r\n",
] as const;

const MUTATION_SEEDS = [
  "cat <<EOF <<EOF2\n$(echo hi)\nEOF\nEOF2\n",
  "echo $(( $((1+2)) + $((3)) ))",
  "echo $(( (echo hi) ))",
  "[[ a == !(b|c) && d =~ (e|f)+ ]]",
  "case x in @(a|b)|!(c)) echo 1 ;& *) echo 2 ;; esac",
  "a=([__proto__]=1 [constructor]=2); echo ${a[@]//[a-z]/X}",
  'echo "${a:-"$(echo "${b:-"c"}")"}"',
  "for ((i=0; i<10; i++)); do echo $((a[i]+=1)); done",
  "f() { local a=1; eval 'echo $a'; } < <(echo hi) 2>&1",
] as const;

describe("structured parser and lexer fuzz suite", () => {
  describe("Cartesian regression matrices", () => {
    const arithWrappers = [
      (body: string) => `echo $(( ${body} ))`,
      (body: string) => `(( ${body} ))`,
      (body: string) => `echo $[ ${body} ]`,
      (body: string) => `for (( ${body}; 0; 0 )); do :; done`,
    ] as const;

    const pathologicalArithBodies = [
      "$",
      "$ ",
      "a$",
      "$`",
      "$```",
      "$[1]",
      "$[$[1]]",
      "$/",
      "$+",
      "1 + $",
      "a[$]",
      "1 ? $ : 0",
      "1, $, 2",
      "1 || 2 && 3 | 4 ^ 5 & 6 == 7 != 8 < 9 <= 10 << 11 >> 12 + 13 - 14 * 15 / 16 % 17 ** 18",
      "1 +",
      "1 &&",
      "1 ||",
      "1 **",
      "1 <<",
      '"1 + 2" * 3',
      "'1' + $'\\x41' + $\"2\"",
    ] as const;

    it("handles every arithmetic wrapper x pathological body without hanging or crashing", () => {
      for (const wrap of arithWrappers) {
        for (const body of pathologicalArithBodies) {
          assertSafeParse(wrap(body), true);
        }
      }
    });

    it("enforces MAX_PARSER_DEPTH with ParseException across deeply nested constructs", () => {
      const overLimit = MAX_PARSER_DEPTH + 40;
      const deepCases: Array<[string, string]> = [
        [
          "nested $((...)) closed",
          `echo ${"$((".repeat(overLimit)}1${"))".repeat(overLimit)}`,
        ],
        ["nested $((...)) unclosed", `echo ${"$((".repeat(overLimit)}`],
        [
          "nested case statements",
          `${"case x in a) ".repeat(overLimit)}echo 1${";; esac".repeat(overLimit)}`,
        ],
        [
          "nested arithmetic ternary",
          `echo $(( ${"1 ? ".repeat(overLimit)}1${" : 0".repeat(overLimit)} ))`,
        ],
        [
          "nested arithmetic array subscripts",
          `echo $(( ${"a[".repeat(overLimit)}0${"]".repeat(overLimit)} ))`,
        ],
        [
          "nested arithmetic parentheses",
          `echo $(( ${"(".repeat(overLimit)}1${")".repeat(overLimit)} ))`,
        ],
        [
          "nested arithmetic binary + parens",
          `echo $(( ${"(1+".repeat(overLimit)}1${")".repeat(overLimit)} ))`,
        ],
        [
          "nested if statements",
          `${"if true; then ".repeat(overLimit)}true${"; fi".repeat(overLimit)}`,
        ],
        [
          "nested while statements",
          `${"while false; do ".repeat(overLimit)}true${"; done".repeat(overLimit)}`,
        ],
        [
          "nested until statements",
          `${"until true; do ".repeat(overLimit)}true${"; done".repeat(overLimit)}`,
        ],
        [
          "nested for statements",
          `${"for i in a; do ".repeat(overLimit)}true${"; done".repeat(overLimit)}`,
        ],
        [
          "nested C-style for statements",
          `${"for ((i=0;i<1;i++)); do ".repeat(overLimit)}true${"; done".repeat(overLimit)}`,
        ],
        [
          "nested subshells",
          `${"(".repeat(overLimit)}true${")".repeat(overLimit)}`,
        ],
        [
          "nested command groups",
          `${"{ ".repeat(overLimit)}true; ${"}".repeat(overLimit)}`,
        ],
        [
          "nested function bodies",
          `${"f() { ".repeat(overLimit)}true;${" }".repeat(overLimit)}`,
        ],
        [
          "nested conditional groups",
          `[[ ${"( ".repeat(overLimit)}a${" )".repeat(overLimit)} ]]`,
        ],
        ["nested conditional negations", `[[ ${"! ".repeat(overLimit)}a ]]`],
        [
          "nested parameter default expansions",
          `echo ${"${a:-".repeat(overLimit)}x${"}".repeat(overLimit)}`,
        ],
        [
          "nested command substitutions",
          `echo ${"$(".repeat(overLimit)}echo 1${")".repeat(overLimit)}`,
        ],
        [
          "nested process substitutions",
          `cat ${"<(cat ".repeat(overLimit)}/dev/null${")".repeat(overLimit)}`,
        ],
        [
          "nested brace lists",
          `echo ${"{a,".repeat(overLimit)}b${"}".repeat(overLimit)}`,
        ],
      ];

      for (const [label, script] of deepCases) {
        expect(() => parse(script), label).toThrowError(ParseException);
      }
    });

    it("handles heredoc, quoting, and substitution boundary combinations", () => {
      const heredocOps = ["<<EOF", "<<-EOF", "<<'EOF'", '<<"EOF"', "<<\\EOF"];
      const heredocBodies = [
        "",
        "plain line",
        "$(( $ )) $((1+2))",
        "$(echo 'nested')",
        "`echo hi`",
        "\t\tindented",
        "unterminated 'quote \"double",
      ];
      for (const op of heredocOps) {
        for (const body of heredocBodies) {
          assertSafeParse(`cat ${op}\n${body}\nEOF\n`, true);
          assertSafeParse(`echo $(cat ${op}\n${body}\nEOF\n)`, true);
          assertSafeParse(`cat ${op}\n${body}`, true);
        }
      }

      const lexerEdgeCases = [
        "echo a\\\r\nb",
        "cat <<EOF\r\nhello\r\nEOF\r\n",
        "cat <<-EOF\r\n\thello\r\n\tEOF\r\n",
        "cat <<E <<E <<E\na\nE\nb\nE\nc\nE\n",
        "echo $(cat <<E1) $(cat <<E2)\nbody1\nE1\nbody2\nE2\n",
        "cat <<E\0F\nhello\nE\0F\n",
        "echo a\0b 'c\0d' \"e\0f\" $'g\\0h'",
        "echo \\",
        "echo $'abc\\",
        "echo $'\\x' $'\\u' $'\\U' $'\\c' $'\\U00110000' $'\\uD800'",
        'echo "abc\\',
        "echo `abc\\",
        "echo hi # 'unclosed \"quote <<EOF\necho ok\n",
        "# comment at EOF without newline",
        "for ((a=1;b=2;c=3;d=4)); do true; done",
        "[[ -a ]] ; [[ -o ]] ; [[ a =~ ]] ; [[ a == !(b|c ]] ; [[ (a =~ (b)) ]]",
      ];
      for (const script of lexerEdgeCases) {
        assertSafeParse(script, true);
      }
    });
  });

  describe("seeded grammar and mutation fuzzing", () => {
    it(
      "parses and tokenizes thousands of seeded grammar and mutated scripts without uncaught JS errors",
      { timeout: Math.max(15_000, 15_000 * FUZZ_SCALE) },
      () => {
        const rng = createRng(FUZZ_SEED ^ 0x1a2b3c4d);
        const count = Math.round(4000 * FUZZ_SCALE);
        const t0 = performance.now();

        for (let i = 0; i < count; i++) {
          let script = "";
          if (i % 2 === 0) {
            const tokenCount = rng.int(2, 22);
            for (let j = 0; j < tokenCount; j++) {
              script += rng.pick(GRAMMAR_TOKENS);
              if (rng.chance(0.4)) script += " ";
            }
          } else {
            let out: string = rng.pick(MUTATION_SEEDS);
            const edits = rng.int(1, 4);
            for (let k = 0; k < edits; k++) {
              const op = rng.int(0, 5);
              const pos = rng.int(0, out.length);
              if (op === 0) {
                out =
                  out.slice(0, pos) + rng.pick(GRAMMAR_TOKENS) + out.slice(pos);
              } else if (op === 1 && out.length > 0) {
                out = out.slice(0, pos) + out.slice(pos + rng.int(1, 6));
              } else if (op === 2) {
                const ch = rng.pick([
                  "(",
                  ")",
                  "[",
                  "]",
                  "{",
                  "}",
                  "$",
                  "'",
                  '"',
                  "`",
                  "\\",
                  "\n",
                  "\0",
                  "<",
                  ">",
                  "|",
                  "&",
                  ";",
                ]);
                out =
                  out.slice(0, pos) + ch.repeat(rng.int(1, 4)) + out.slice(pos);
              } else if (op === 3 && out.length > 2) {
                const a = rng.int(0, out.length - 1);
                const b = rng.int(a, Math.min(out.length, a + 10));
                out =
                  out.slice(0, pos) +
                  out.slice(a, b).repeat(2) +
                  out.slice(pos);
              } else if (op === 4) {
                out = out.slice(0, rng.int(0, out.length));
              } else {
                out =
                  rng.pick([
                    "echo ",
                    "[[ ",
                    "$(( ",
                    "cat <<E\n",
                    "case x in ",
                  ]) + out;
              }
              if (out.length > 1500) out = out.slice(0, 1500);
            }
            script = out;
          }
          assertSafeParse(script, i % 5 === 0);
        }

        const elapsedMs = performance.now() - t0;
        expect(elapsedMs).toBeLessThan(15_000 * FUZZ_SCALE);
      },
    );

    it("parses arithmetic commands with -=, /=, <<=, -, /, and <<- without subshell or heredoc misparsing", () => {
      const arithCommands = [
        "(( a -= 2 ))",
        "(( a /= 2 ))",
        "(( a <<= 2 ))",
        "(( a - 2 ))",
        "(( a / 2 ))",
        "(( a -- ))",
        "(( a <<- 1 ))",
        "(( 1 << 32 ))",
      ];
      for (const script of arithCommands) {
        const ast = parse(script);
        const cmd = ast.statements[0]?.pipelines[0]?.commands[0];
        expect(cmd?.type, script).toBe("ArithmeticCommand");
      }

      // Nested `((...))` inside `$(...)` inside `$((...))` must track LIFO nesting
      for (const nested of [
        `echo $(( 1 + $(for ((i=0;i<3;i++)); do echo 1; done | wc -l) ))`,
        `echo $(( 1 + $( ((x=2)); echo $x ) ))`,
        `echo $(( 1 + $(echo "))" | wc -c) ))`,
      ]) {
        const ast = parse(nested);
        expect(ast.statements.length, nested).toBe(1);
      }
    });

    it(
      "handles binary, control-character, lone UTF-16 surrogate, and Unicode parser/lexer mutations safely",
      { timeout: Math.max(15_000, 15_000 * FUZZ_SCALE) },
      () => {
        const rng = createRng(FUZZ_SEED ^ 0x4c0b1a99);
        const weirdChars = [
          "\x00",
          "\x01",
          "\x07",
          "\x0b",
          "\x0c",
          "\x1b",
          "\x1f",
          "\x7f",
          "\r\n",
          "\\\r\n",
          "\u2028",
          "\u2029",
          "\ufeff",
          "\ud800",
          "\udbff",
          "\udc00",
          "\udfff",
          "\ud800\ud800",
          "\udfff\ud800",
          "😀",
          "e\u0301",
          "ß",
          "\\",
          "'",
          '"',
          "`",
          "$",
          "(",
          ")",
          "{",
          "}",
          "[",
          "]",
          "<",
          ">",
        ] as const;

        const count = Math.round(2500 * FUZZ_SCALE);
        const t0 = performance.now();
        for (let i = 0; i < count; i++) {
          let out: string = rng.pick(MUTATION_SEEDS);
          const edits = rng.int(1, 4);
          for (let k = 0; k < edits; k++) {
            const pos = rng.int(0, out.length);
            const ch = rng.pick(weirdChars);
            if (rng.int(0, 1) === 0) {
              out = out.slice(0, pos) + ch + out.slice(pos);
            } else {
              out = out.slice(0, pos) + ch + out.slice(pos + rng.int(1, 4));
            }
          }
          assertSafeParse(out, i % 4 === 0);
        }
        expect(performance.now() - t0).toBeLessThan(10_000 * FUZZ_SCALE);
      },
    );
  });

  describe("algorithmic complexity bounds", () => {
    const scalingTemplates: Array<[string, (n: number) => string]> = [
      [
        "legacy $[...] nested",
        (n) => `echo ${"$[".repeat(n)}1${"]".repeat(n)}`,
      ],
      ["legacy $[...] unclosed", (n) => `echo ${"$[".repeat(n)}`],
      ["bare dollar in arith", (n) => `echo $(( ${"$ ".repeat(n)} ))`],
      ["arith binary chain", (n) => `echo $(( ${"1+".repeat(n)}1 ))`],
      ["arith comma chain", (n) => `echo $(( ${"1,".repeat(n)}1 ))`],
      ["dquote $((1)) seq", (n) => `echo "${"$((1))".repeat(n)}"`],
      ["dquote $((a) ) subshell seq", (n) => `echo "${"$((a) )".repeat(n)}"`],
      ["backtick repeated", (n) => `echo ${"`a`".repeat(n)}`],
      ["param pattern brackets", (n) => `echo \${a//${"[a".repeat(n)}/b}`],
      ["brace nested open", (n) => `echo ${"{a,".repeat(n)}`],
      ["extglob unclosed", (n) => `echo ${"!( ".repeat(n)}`],
      ["cond regex groups", (n) => `[[ a =~ ${"(a|b)".repeat(n)} ]]`],
      [
        "case many patterns",
        (n) => `case x in ${"a|".repeat(n)}b) echo 1;; esac`,
      ],
      [
        "heredoc body lines",
        (n) => `cat <<EOF\n${"hello $a\n".repeat(n)}EOF\n`,
      ],
      [
        "nested case over depth limit",
        (n) => `${"case x in a) ".repeat(n)}echo 1${";; esac".repeat(n)}`,
      ],
    ];

    it("completes all scaling templates in bounded time at n=2000", () => {
      const n = Math.round(2000 * Math.min(FUZZ_SCALE, 2));
      const t0 = performance.now();
      for (const [, build] of scalingTemplates) {
        assertSafeParse(build(n));
      }
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(5000 * Math.min(FUZZ_SCALE, 2));
    });
  });
});
