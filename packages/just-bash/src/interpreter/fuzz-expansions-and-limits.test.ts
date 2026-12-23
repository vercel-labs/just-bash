import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import type { ExecutionLimits } from "../limits.js";
import {
  globignorePatternToRegex,
  splitGlobignorePatterns,
} from "../shell/glob-to-regex.js";
import { patternToRegex } from "./expansion/pattern.js";

const FUZZ_SEED = (() => {
  const raw = process.env.FUZZ_SEED;
  if (!raw) return 0x5eedbabe;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed >>> 0 : 0x5eedbabe;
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

const TIGHT_LIMITS: ExecutionLimits = {
  maxStringLength: 4096,
  maxArrayElements: 100,
  maxBraceExpansionResults: 100,
  maxHeredocSize: 4096,
  maxLoopIterations: 250,
  maxCommandCount: 350,
  maxCallDepth: 20,
  maxSubstitutionDepth: 10,
  maxFileDescriptors: 20,
  maxGlobOperations: 300,
  maxOutputSize: 16384,
  maxSourceDepth: 10,
  maxExecutionTimeMs: 3000,
};

const TRACKED_PROTOTYPES: ReadonlyArray<readonly [string, object]> = [
  ["Object.prototype", Object.prototype],
  ["Array.prototype", Array.prototype],
  ["Map.prototype", Map.prototype],
  ["Function.prototype", Function.prototype],
];

function snapshotPrototypes(): Map<string, string> {
  const snap = new Map<string, string>();
  for (const [name, proto] of TRACKED_PROTOTYPES) {
    snap.set(
      name,
      JSON.stringify({
        names: Object.getOwnPropertyNames(proto).sort(),
        symbols: Object.getOwnPropertySymbols(proto).map(String).sort(),
      }),
    );
  }
  return snap;
}

const BASELINE_PROTOS = snapshotPrototypes();

function assertPrototypesClean(context: string): void {
  const current = snapshotPrototypes();
  for (const [name, expected] of BASELINE_PROTOS) {
    expect(current.get(name), `${context}: ${name} changed`).toBe(expected);
  }
}

async function execBounded(
  script: string,
  limits: ExecutionLimits = TIGHT_LIMITS,
) {
  const bash = new Bash({ executionLimits: limits });
  const result = await bash.exec(script);
  expect(result.stdout).not.toContain("[native code]");
  expect(result.stderr).not.toContain("[native code]");
  expect(result.stdout).not.toContain("[object Object]");
  expect(result.stderr).not.toContain("[object Object]");
  return result;
}

describe("structured interpreter expansions, limits, and prototype-pollution fuzz suite", () => {
  describe("arithmetic security, cycles, DAG budgets, and error propagation", () => {
    it("stops self-referential special variables in arithmetic without OOM", async () => {
      const star = await execBounded("set -- '$*'; echo $(($*))");
      expect(star.exitCode).toBe(1);
      expect(star.stderr).toContain("arithmetic variable cycle detected");

      const at = await execBounded("set -- '$@'; echo $(($@))");
      expect(at.exitCode).toBe(1);
      expect(at.stderr).toContain("arithmetic variable cycle detected");
    });

    it("bounds exponential arithmetic variable DAGs across all evaluation entry points", async () => {
      const dagSetup = Array.from(
        { length: 24 },
        (_, i) => `v${i}='v${i + 1}+v${i + 1}'`,
      ).join("; ");
      const entryPoints = [
        `${dagSetup}; v24=1; echo $((v0))`,
        `${dagSetup}; v24=1; ((v0))`,
        `${dagSetup}; v24=1; let 'r=v0'`,
        `${dagSetup}; v24=1; declare -i r; r=v0`,
        `${dagSetup}; v24=1; [[ v0 -eq 1 ]]`,
        `${dagSetup}; v24=1; s=abc; echo "\${s:v0:1}"`,
        `${dagSetup}; v24=1; arr=(1 2); echo "\${arr[v0]}"`,
        `${dagSetup}; v24=1; arr=(1 2); unset 'arr[v0]'`,
      ];

      const t0 = performance.now();
      for (const script of entryPoints) {
        const res = await execBounded(script);
        expect(res.exitCode).toBe(126);
        expect(res.stderr).toContain("limit exceeded");
      }
      expect(performance.now() - t0).toBeLessThan(3000);
    });

    it("handles ${var:?msg} inside arithmetic as an ExitError instead of uncaught JS Error", async () => {
      const res = await execBounded("echo $(( ${unset_var:?custom boom} ))");
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("custom boom");
    });

    it("preserves full bash operator precedence, associativity, and short-circuiting", async () => {
      const checks: ReadonlyArray<readonly [string, string]> = [
        [`echo $((1 + 2 * 3)) $((10 - 3 - 2)) $((20 / 4 / 2))`, "7 5 2\n"],
        [
          `echo $((2 ** 3 ** 2)) $((2 ** 3 * 2)) $((2 * 3 ** 2))`,
          "512 16 18\n",
        ],
        [
          `echo $((1 << 2 + 1)) $((8 >> 1 + 1)) $((1 << 2 < 5)) $((1 < 2 == 1))`,
          "8 2 1 1\n",
        ],
        [`echo $((1 | 2 ^ 3 & 1)) $((6 & 3 | 8)) $((5 ^ 3 & 1))`, "3 10 4\n"],
        [`a=0; b=0; echo $((1 || (a=1))) $a $((0 && (b=1))) $b`, "1 0 0 0\n"],
        [
          `echo $((1 ? 2 : 3 ? 4 : 5)) $((0 ? 2 : 1 ? 4 : 5)) $((a = 1, b = a + 2, a = b = 10, a + b))`,
          "2 4 20\n",
        ],
      ];
      for (const [script, expectedStdout] of checks) {
        const res = await execBounded(script);
        expect(res.exitCode, script).toBe(0);
        expect(res.stdout, script).toBe(expectedStdout);
      }
    });

    it("enforces maxArrayElements on dynamic arithmetic array assignments", async () => {
      const res = await execBounded(
        `foo=a; for ((i=0;i<150;i++)); do ((x$foo[i]=i)); done; echo "\${#xa[@]}"`,
        {
          ...TIGHT_LIMITS,
          maxArrayElements: 40,
          maxLoopIterations: 300,
          maxCommandCount: 400,
        },
      );
      expect(res.exitCode).toBe(126);
      expect(res.stderr).toContain("array element limit exceeded");
    });
  });

  describe("readonly variable enforcement matrix", () => {
    const readonlyAttackVectors: ReadonlyArray<readonly [string, string]> = [
      ["arithmetic assignment", `declare -r ro=1; ((ro=999)); echo "$ro"`],
      ["arithmetic increment", `declare -r ro=1; ((ro++)); echo "$ro"`],
      [
        "dynamic arithmetic assignment",
        `declare -r ro=1; p=o; ((r$p=999)); echo "$ro"`,
      ],
      [
        "dynamic arithmetic increment",
        `declare -r ro=1; p=o; ((r$p++)); echo "$ro"`,
      ],
      ["let assignment", `declare -r ro=1; let 'ro=999'; echo "$ro"`],
      [
        "for loop variable",
        `declare -r ro=1; for ro in a b; do echo "$ro"; done; echo "$ro"`,
      ],
      [
        "getopts target variable",
        `declare -r ro=1; getopts 'a:' ro -a val; echo "$ro"`,
      ],
      [
        "getopts OPTARG",
        `declare -r OPTARG=safe; getopts 'a:' x -a poison; echo "$OPTARG"`,
      ],
      [
        "default assignment on empty readonly scalar",
        `declare -r ro=""; echo "\${ro:=9}"; echo "$ro"`,
      ],
      [
        "default assignment on readonly array element",
        `declare -r -a ra=(1); echo "\${ra[1]:=9}"; echo "\${ra[@]}"`,
      ],
      [
        "default assignment through nameref to readonly scalar",
        `declare -r ro=""; declare -n r=ro; echo "\${r:=9}"; echo "$ro"`,
      ],
      [
        "arithmetic braced default assignment on unset readonly",
        `declare -r ro; echo $(( \${ro:=9} )); echo "$ro"`,
      ],
      [
        "read via nameref to readonly",
        `declare -r ro=42; declare -n r=ro; read r <<< "999"; echo "$ro"`,
      ],
      [
        "read -a via nameref to readonly",
        `declare -r -a ro=(42); declare -n r=ro; read -a r <<< "999"; echo "\${ro[*]}"`,
      ],
      [
        "mapfile via nameref to readonly",
        `declare -r -a ro=(42); declare -n r=ro; mapfile r <<< "999"; echo "\${ro[*]}"`,
      ],
      [
        "getopts via nameref to readonly",
        `declare -r ro=42; declare -n r=ro; getopts 'a:' r -a val; echo "$ro"`,
      ],
      [
        "for loop via nameref to readonly",
        `declare -r ro=42; declare -n r=ro; for r in 1 2; do :; done; echo "$ro"`,
      ],
      [
        "let via nameref to readonly",
        `declare -r ro=42; declare -n r=ro; let 'r=999'; echo "$ro"`,
      ],
      [
        "export via nameref to readonly",
        `declare -r ro=42; declare -n r=ro; export r=999; echo "$ro"`,
      ],
    ];

    it("blocks every readonly overwrite vector with non-zero exit status", async () => {
      for (const [label, script] of readonlyAttackVectors) {
        const res = await execBounded(script);
        expect(res.exitCode, label).toBe(1);
        expect(res.stderr, label).toContain("readonly variable");
        expect(res.stdout, label).toBe("");
      }

      // cd / pushd / popd must leave readonly PWD / OLDPWD untouched
      const roPwd = await execBounded(
        `declare -r PWD OLDPWD; orig="$PWD"; mkdir -p /tmp/rocd; cd /tmp/rocd; pushd /tmp >/dev/null; popd >/dev/null; echo "$PWD|$orig"`,
      );
      expect(roPwd.exitCode).toBe(0);
      expect(roPwd.stdout).toBe("/home/user|/home/user\n");
    });
  });

  describe("malformed glob and pattern character-class resilience", () => {
    const malformedPatterns = [
      "[z-a]",
      "[a--z]",
      "[[:bad:]]",
      "[a\\",
      "[^]",
      "[]",
      "[[:alpha:]",
      "'][^]\\+(]?([^",
    ] as const;

    it("never leaks uncaught SyntaxError across parameter removal, replacement, case, [[ == ]], and GLOBIGNORE", async () => {
      for (const pat of malformedPatterns) {
        const escaped = pat.replace(/'/g, "'\\''");
        const scripts = [
          `v=hello; p='${escaped}'; echo "\${v#$p}" "\${v##$p}" "\${v%$p}" "\${v%%$p}"`,
          `v=hello; p='${escaped}'; echo "\${v/$p/X}" "\${v//$p/X}"`,
          `v=hello; echo "\${v^^${pat}}" "\${v^${pat}}" "\${v,,${pat}}" "\${v,${pat}}"`,
          `a=(hello world); echo "\${a[@]^^${pat}}" "\${a[*]^^${pat}}"`,
          `set -- hello world; echo "\${@^^${pat}}" "\${*,,${pat}}"`,
          `a=(hello world); p='${escaped}'; echo "\${a[@]#$p}" "\${a[@]%$p}" "\${a[@]/$p/X}"`,
          `p='${escaped}'; case hello in $p) echo y;; *) echo n;; esac`,
          `p='${escaped}'; [[ hello == $p ]] && echo y || echo n`,
          `touch /tmp/f1 /tmp/f2; GLOBIGNORE='${escaped}'; echo /tmp/*`,
        ];
        for (const script of scripts) {
          const res = await execBounded(script);
          expect(typeof res.exitCode).toBe("number");
        }
      }
    });

    it(
      "fuzzes patternToRegex and globignorePatternToRegex directly without non-SyntaxError crashes",
      { timeout: Math.max(15_000, 15_000 * FUZZ_SCALE) },
      () => {
        const rng = createRng(FUZZ_SEED ^ 0x910b);
        const tokens = [
          "*",
          "**",
          "?",
          "[",
          "]",
          "[^",
          "[!",
          "[:alpha:]",
          "[:digit:]",
          "[:bad:]",
          "@(",
          "!(",
          "+(",
          "*(",
          "?(",
          "|",
          ")",
          "\\",
          "/",
          ".",
          "a",
          "z",
          "-",
        ];
        const count = Math.round(600 * FUZZ_SCALE);
        for (let i = 0; i < count; i++) {
          let pat = "";
          const len = rng.int(1, 18);
          for (let j = 0; j < len; j++) pat += rng.pick(tokens);
          const reStr = patternToRegex(pat, rng.chance(0.5), rng.chance(0.6));
          expect(typeof reStr).toBe("string");
          for (const sub of splitGlobignorePatterns(pat)) {
            try {
              globignorePatternToRegex(sub);
            } catch (error) {
              expect(error instanceof SyntaxError).toBe(true);
            }
          }
        }
      },
    );
  });

  describe("prototype pollution matrix", () => {
    const protoKeys = [
      "__proto__",
      "constructor",
      "prototype",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "then",
    ] as const;

    it("preserves built-in prototypes across variables, assoc arrays, namerefs, functions, aliases, and builtins", async () => {
      for (const key of protoKeys) {
        const script = [
          `${key}=polluted`,
          `declare -A m=([${key}]=polluted)`,
          `((m[${key}]=1))`,
          `declare -n ref=${key}`,
          `printf -v ${key} '%s' ok`,
          `printf -v "m[${key}]" '%s' ok`,
          `read -r ${key} <<< val`,
          `mapfile -t arr <<< "${key}"`,
          `getopts 'a:' ${key} -a v`,
          `${key}() { echo fn; }; ${key}; unset -f ${key}`,
          `shopt -s expand_aliases; alias ${key}='echo al'; unalias ${key}`,
          `complete -W "x y" ${key}; compgen -W "x y" -- ${key}`,
          `exec {${key}}>/dev/null 2>/dev/null`,
          `unset "m[${key}]" ${key}`,
        ].join("\n");
        await execBounded(script);
        assertPrototypesClean(`proto-matrix:${key}`);
      }
    });

    it("prevents constructor and prototype-chain access across awk, sed, printf, builtins, and hostile env records", async () => {
      const keys = [
        "constructor",
        "__proto__",
        "prototype",
        "toString",
        "valueOf",
        "hasOwnProperty",
        "__defineGetter__",
        "isPrototypeOf",
      ] as const;

      const suspicious =
        /\[native code\]|\[Function|function Object\(|function Function\(|\[object Object\]|TypeError/i;

      // 1. AWK function calls, arrays, ENVIRON, -v, user functions, split
      const awkLines: string[] = [];
      for (const k of keys) {
        awkLines.push(
          `awk 'BEGIN { print "<" ${k}() "|" ${k}("return 1") "|" a["${k}"] "|" ("${k}" in a) "|" ENVIRON["${k}"] ">" }'`,
          `awk 'BEGIN { a["${k}"]=42; print a["${k}"], ("${k}" in a); delete a["${k}"]; print ("${k}" in a) }'`,
          `awk -v ${k}=77 'BEGIN { print ${k} }'`,
          `awk 'function ${k}(x) { return x+1 } BEGIN { print ${k}(41) }'`,
          `awk 'BEGIN { split("p q", ${k}, " "); print ${k}[1], ${k}[2] }'`,
        );
      }
      const awkRes = await execBounded(awkLines.join("\n"), {
        ...TIGHT_LIMITS,
        maxCommandCount: 400,
        maxOutputSize: 16384,
      });
      expect(awkRes.exitCode).toBe(0);
      expect(awkRes.stdout).not.toMatch(suspicious);
      expect(awkRes.stderr).not.toMatch(suspicious);

      // 2. sed labels named after prototype keys (:label, b, t, T, and undefined label)
      const sedLines: string[] = [];
      for (const k of keys) {
        sedLines.push(
          `printf 'a\\n' | sed 's/a/b/; t ${k}; s/b/FAIL/; :${k}'`,
          `printf 'a\\n' | sed 's/z/y/; T ${k}; s/a/FAIL/; :${k}'`,
          `printf 'a\\n' | sed 'b ${k}' 2>/dev/null || true`,
        );
      }
      const sedRes = await execBounded(sedLines.join("\n"), {
        ...TIGHT_LIMITS,
        maxCommandCount: 400,
        maxOutputSize: 16384,
      });
      expect(sedRes.exitCode).toBe(0);
      expect(sedRes.stdout).not.toContain("FAIL");
      expect(sedRes.stdout).not.toMatch(suspicious);
      expect(sedRes.stderr).not.toMatch(suspicious);

      // 3. Builtins, shopt/set/test -o, printf %(constructor)s, and hostile env JSON
      const builtinLines: string[] = [
        `printf '%(constructor)s\\n' x 2>/dev/null || true`,
        `printf '%(constructor.constructor)s\\n' x 2>/dev/null || true`,
      ];
      for (const k of keys) {
        builtinLines.push(
          `builtin ${k} 2>/dev/null || true`,
          `command -v ${k} >/dev/null 2>&1 || true`,
          `type ${k} >/dev/null 2>&1 || true`,
          `help ${k} >/dev/null 2>&1 || true`,
          `shopt -s ${k} 2>/dev/null || true`,
          `shopt -o ${k} 2>/dev/null || true`,
          `set -o ${k} 2>/dev/null || true`,
          `[[ -o ${k} ]] && echo LEAK_OPT || true`,
          `test -o ${k} && echo LEAK_TESTOPT || true`,
          `compgen -A ${k} a >/dev/null 2>&1 || true`,
          `complete -A ${k} foo >/dev/null 2>&1 || true`,
          `declare -A m; [[ -v m[${k}] ]] && echo LEAK_ASSOC || true`,
        );
      }
      const builtinRes = await execBounded(builtinLines.join("\n"), {
        ...TIGHT_LIMITS,
        maxCommandCount: 500,
        maxOutputSize: 16384,
      });
      expect(builtinRes.stdout).not.toContain("LEAK_");
      expect(builtinRes.stdout).not.toMatch(suspicious);
      expect(builtinRes.stderr).not.toMatch(suspicious);

      const hostileEnv = JSON.parse(
        '{"__proto__":"evil","constructor":"bad","toString":"nope"}',
      ) as Record<string, string>;
      const envBash = new Bash({
        env: hostileEnv,
        executionLimits: TIGHT_LIMITS,
      });
      const envRes = await envBash.exec(
        `echo "$constructor|$__proto__|$toString"; awk 'BEGIN { print ENVIRON["constructor"], ENVIRON["__proto__"] }'`,
      );
      expect(envRes.exitCode).toBe(0);
      expect(envRes.stdout).toBe("bad|evil|nope\nbad evil\n");
      expect(Object.getPrototypeOf(envRes.env)).toBeNull();
      assertPrototypesClean("constructor-prototype-chain-matrix");
    });
  });

  describe("execution limits and seeded randomized interpreter fuzzing", () => {
    it("enforces string, brace, heredoc, FD, and recursion limits", async () => {
      const s3000 = "a".repeat(3000);
      const q3000 = "'".repeat(3000);
      const probes: ReadonlyArray<
        readonly [string, string, readonly number[]]
      > = [
        ["printf width bomb", `printf '%100000000s' a`, [1, 126]],
        ["printf star width bomb", `printf '%*s' 999999999 a`, [1, 126]],
        ["printf float precision bomb", `printf '%.999999999f' 1`, [1, 126]],
        ["printf precision bomb", `printf '%.100000000d' 1`, [1, 126]],
        ["@Q string growth", `v="${q3000}"; x="\${v@Q}"`, [126]],
        ["concat string growth", `v="${s3000}"; x="$v$v"`, [126]],
        ["brace cartesian bomb", `echo {1..50}{1..50}{1..50}`, [126]],
        ["brace chained 2^10", `echo ${"{a,b}".repeat(10)}`, [126]],
        ["brace huge range", `echo {1..1000000000}`, [126]],
        ["heredoc size bomb", `cat <<EOF\n${"a".repeat(5000)}\nEOF\n`, [2]],
        [
          "globstar segment cap",
          `shopt -s globstar; echo /**/**/**/**/**/**/x`,
          [126],
        ],
        [
          "FD exhaustion",
          `for ((i=0;i<30;i++)); do exec {fd}>/dev/null; done`,
          [126],
        ],
        ["eval recursion", `f='eval "$f"'; eval "$f"`, [126]],
        [
          "source recursion",
          `echo 'source /tmp/s.sh' > /tmp/s.sh; source /tmp/s.sh`,
          [126],
        ],
        ["function recursion", `f() { f; }; f`, [126]],
        [
          "compgen -F recursion",
          `f() { COMPREPLY=(a); compgen -F f -- a; }; f`,
          [126],
        ],
      ];

      for (const [label, script, expectedExits] of probes) {
        const res = await execBounded(script);
        expect(expectedExits, label).toContain(res.exitCode);
      }

      // mapfile -O overflow near MAX_SAFE_INTEGER and file-backed read/mapfile limits
      const mapfileOverflow = await execBounded(
        `mapfile -O 9007199254740990 a <<< $'1\\n2\\n3'`,
      );
      expect(mapfileOverflow.exitCode).toBe(1);
      expect(mapfileOverflow.stderr).toContain("invalid array origin");

      const fileBash = new Bash({
        executionLimits: TIGHT_LIMITS,
        files: { "/big.txt": `${"a".repeat(6000)}\n` },
      });
      const readBig = await fileBash.exec("read -r x < /big.txt");
      expect(readBig.exitCode).toBe(126);
      const mapfileBig = await fileBash.exec("mapfile -t a < /big.txt");
      expect(mapfileBig.exitCode).toBe(126);

      // printf unclosed strftime %(...)T must stay linear even with decoy )x)T
      const tPrintf = performance.now();
      const decoyRes = await execBounded(
        `printf '${"%(".repeat(800)}${"x".repeat(2400)})x)T' a`,
        { ...TIGHT_LIMITS, maxStringLength: 16384, maxOutputSize: 32768 },
      );
      expect(typeof decoyRes.exitCode).toBe("number");
      expect(performance.now() - tPrintf).toBeLessThan(1500);

      // alias expansion cycles terminate cleanly
      const aliasCycle = await execBounded(
        `shopt -s expand_aliases\nalias a='b '\nalias b='a '\na x`,
      );
      expect(aliasCycle.exitCode).toBe(127);

      // nameref default assignment to associative array prototype key
      const assocNameref = await execBounded(
        `declare -A m; declare -n r='m[__proto__]'; echo "\${r:=ok}"; echo "\${m[__proto__]}"`,
      );
      expect(assocNameref.exitCode).toBe(0);
      expect(assocNameref.stdout).toBe("ok\nok\n");
      assertPrototypesClean("nameref-assoc-proto-default");

      // parameter expansion matrix: & replacement, slicing, transforms, sparse/assoc arrays, NUL/UTF-8, hostile IFS
      const expansionMatrix = [
        `v="${"a".repeat(200)}"; x="\${v//a*/${"&".repeat(100)}}"; echo "\${#x}"`,
        `a=(hello world); x=("\${a[@]//""/XX}"); echo "\${x[@]}"`,
        `declare -a a; a[100000]=x; a[200000]=y; echo "\${a[@]:0:2}" "\${a[@]: -100000:2}"`,
        `v=hello; echo "\${v:9007199254740990:10}" "\${v: -999999999:999999999}"`,
        `v=$'a\\x00b\\xc3\\xa9\\xf0\\x9f\\x98\\x80'; echo "\${#v}" "\${v@Q}" "\${v@E}" "\${v@P}" "\${v@A}" "\${v@K}" "\${v@k}" "\${v@a}" "\${v@u}" "\${v@U}" "\${v@L}"`,
        `IFS='.*+?^$()[]{}|\\'; v='a.b*c+d[e]f(g)h\\i'; set -- $v; echo "$#|$1|$2"`,
        `IFS=$'\\0'; v=$'a\\0b\\0c'; set -- $v; echo "$#"`,
      ];
      for (const script of expansionMatrix) {
        const res = await execBounded(script);
        expect(res.exitCode, script).toBe(0);
      }

      // prefix listing & array keys & unicode case-mod growth limits
      const growthLimits = [
        `v="${"ß".repeat(3000)}"; x="\${v^^}"`,
        `v="${"ß".repeat(3000)}"; x="\${v@U}"`,
        `v="${"x".repeat(1000)}"; a=($v $v $v $v $v $v); x="\${a[*]:0:6}"`,
        `${Array.from({ length: 40 }, (_, i) => `pfx_${i}_${"a".repeat(120)}=1`).join("; ")}; x="\${!pfx_*}"`,
        `declare -A m; ${Array.from({ length: 40 }, (_, i) => `m[k_${i}_${"a".repeat(120)}]=1`).join("; ")}; x="\${!m[*]}"`,
        `IFS=:; v="${":".repeat(2000)}"; set -- $v`,
      ];
      for (const script of growthLimits) {
        const res = await execBounded(script);
        expect(res.exitCode, script).toBe(126);
      }

      // case and [[ == ]] must preserve escaped/quoted glob metacharacters as literals
      const patternEscapes: ReadonlyArray<readonly [string, string]> = [
        [`case "axb" in a\\*b) echo Y;; *) echo N;; esac`, "N\n"],
        [`case "a*b" in a\\*b) echo Y;; *) echo N;; esac`, "Y\n"],
        [`case "axb" in a\\?b) echo Y;; *) echo N;; esac`, "N\n"],
        [`case "ab" in a\\[b-z\\]) echo Y;; *) echo N;; esac`, "N\n"],
        [`case "a[b-z]" in a\\[b-z\\]) echo Y;; *) echo N;; esac`, "Y\n"],
        [`case 'a\\b' in a\\\\b) echo Y;; *) echo N;; esac`, "Y\n"],
        [`case "axb" in "a*"b) echo Y;; *) echo N;; esac`, "N\n"],
        [`case "axb" in $'a*b') echo Y;; *) echo N;; esac`, "N\n"],
        [`[[ 'a\\b' == a\\\\b ]] && echo Y || echo N`, "Y\n"],
        [`[[ axb == a\\*b ]] && echo Y || echo N`, "N\n"],
      ];
      for (const [script, expected] of patternEscapes) {
        const res = await execBounded(script);
        expect(res.stdout, script).toBe(expected);
      }

      // test \( \( ... \) \) must hit depth limit cleanly even with high maxCallDepth
      const deepTest = await execBounded(
        `test ${"\\( ".repeat(600)}1 = 1${" \\)".repeat(600)}`,
        { ...TIGHT_LIMITS, maxCallDepth: 5000, maxArrayElements: 2000 },
      );
      expect(deepTest.exitCode).toBe(126);
      expect(deepTest.stderr).toContain("maximum depth");

      // pushd directoryStack growth must respect maxArrayElements
      const pushdLimit = await execBounded(
        `for ((i=0;i<150;i++)); do pushd /tmp >/dev/null; done`,
        {
          ...TIGHT_LIMITS,
          maxArrayElements: 30,
          maxLoopIterations: 200,
          maxCommandCount: 500,
        },
      );
      expect(pushdLimit.exitCode).toBe(126);
      expect(pushdLimit.stderr).toContain("directory stack limit exceeded");

      // extreme numeric arguments & hostile symbol names across builtins
      const builtinEdge = await execBounded(
        [
          `set -- a b c; shift 999999999 2>/dev/null; shift -1 2>/dev/null; shift NaN 2>/dev/null`,
          `for i in 1; do break 999999999; done`,
          `(exit -1); (exit 999999999)`,
          `pushd +999999999 2>/dev/null; popd -999999999 2>/dev/null; dirs -c`,
          `alias '__proto__=echo ok'; unalias '__proto__'`,
          `hash -p /bin/echo '__proto__'; hash -t '__proto__' >/dev/null; hash -d '__proto__'`,
          `complete -W 'a b' '__proto__'; compopt -o default '__proto__' 2>/dev/null; complete -r '__proto__'`,
          `compgen -X '[z-a]' -W 'a b' a >/dev/null 2>&1; echo done`,
        ].join("\n"),
      );
      expect(builtinEdge.stdout).toContain("done\n");
      assertPrototypesClean("builtin-edge-matrix");

      // arithmetic edge cases: all compound ops on readonly & nameref, huge ** without Infinity, sparse neg array inc/oob, short-circuit, xtrace PS4 limits
      const compoundOps = [
        "+=",
        "-=",
        "*=",
        "/=",
        "%=",
        "<<=",
        ">>=",
        "&=",
        "^=",
        "|=",
      ] as const;
      for (const op of compoundOps) {
        const direct = await execBounded(
          `declare -r ro=10; (( ro ${op} 2 )); echo "leak:$ro"`,
        );
        expect(direct.exitCode, `direct ${op}`).toBe(1);
        expect(direct.stderr, `direct ${op}`).toContain("readonly variable");
        expect(direct.stdout, `direct ${op}`).toBe("");

        const viaNameref = await execBounded(
          `declare -r ro=10; declare -n r=ro; (( r ${op} 2 )); echo "leak:$ro"`,
        );
        expect(viaNameref.exitCode, `nameref ${op}`).toBe(1);
        expect(viaNameref.stderr, `nameref ${op}`).toContain(
          "readonly variable",
        );
        expect(viaNameref.stdout, `nameref ${op}`).toBe("");
      }

      const arithEdge = await execBounded(
        [
          `echo $(( 0 ** 0 )) $(( (-2) ** 1000 )) $(( 2 ** 999999999 ))`,
          `a=(); a[10000]=5; (( a[-1]++, ++a[-1] )); echo "\${a[10000]}"`,
          `declare -r ro=1; echo $(( 0 ? (ro=9) : 2 )) $(( 1 ? 3 : (1/0) )) $(( 0 && (1/0) )) $(( 1 || (ro=9) )) "$ro"`,
        ].join("\n"),
      );
      expect(arithEdge.exitCode).toBe(0);
      expect(arithEdge.stdout).toBe("1 0 0\n7\n2 3 0 1 1\n");
      expect(arithEdge.stdout).not.toContain("Infinity");
      expect(arithEdge.stdout).not.toContain("NaN");

      const oobNegArr = await execBounded(
        `a=(1 2); (( a[-999999]++ )); s1=$?; (( a[-999999]=5 )); s2=$?; echo "$s1|$s2|\${a[*]}"`,
      );
      expect(oobNegArr.stdout).toBe("1|1|1 2\n");
      expect(oobNegArr.stderr).toContain("bad array subscript");

      // xtrace PS4 limit propagation & stateful set/shopt interaction
      const ps4Limit = await execBounded(
        `PS4='$(for ((i=0;i<500;i++)); do :; done)+ '; set -x; echo hi`,
        { ...TIGHT_LIMITS, maxLoopIterations: 30, maxCommandCount: 80 },
      );
      expect(ps4Limit.exitCode).toBe(126);

      const xtraceSubshell = await execBounded(
        `set +x; (set -x; echo sub); echo after`,
      );
      expect(xtraceSubshell.stdout).toBe("sub\nafter\n");
      expect(xtraceSubshell.stderr).toBe("+ echo sub\n");

      // binary / lone-surrogate execution smoke check
      const surrogateExec = await execBounded(
        `v=$'a\\x00b\ud800\udfff😀'; echo "\${#v}" "\${v@Q}"`,
      );
      expect(surrogateExec.exitCode).toBe(0);

      // nested ((...)) inside $(...) inside $((...)) and unclosed [^] glob literal
      const nestedArithAndGlob = await execBounded(
        [
          `echo $(( 1 + $(for ((i=0;i<3;i++)); do echo 1; done | wc -l) ))`,
          `echo $(( 1 + $( ((x=2)); echo $x ) ))`,
          `touch /tmp/g_a; echo /tmp/[^] /tmp/[!]`,
        ].join("\n"),
      );
      expect(nestedArithAndGlob.exitCode).toBe(0);
      expect(nestedArithAndGlob.stdout).toBe("4\n3\n/tmp/[^] /tmp/[!]\n");
    });

    it(
      "runs chained compound-feature scripts with defenseInDepth enabled without crashes or prototype mutations",
      { timeout: 15_000 * FUZZ_SCALE },
      async () => {
        const rng = createRng(FUZZ_SEED ^ 0x7c4a1a01);
        const preambles = [
          "set -e",
          "set -u",
          "set -o pipefail",
          "set -x; PS4='+$(echo T): '",
          "shopt -s extglob patsub_replacement",
          "shopt -s nullglob dotglob nocasematch",
        ] as const;
        const fragments = [
          `declare -A m=([k]=1 [constructor]=2 [__proto__]=3); echo "\${m[k]}" "\${m[constructor]}"`,
          `declare -a a=(10 20 30); (( a[-1]++, a[0] -= 2, a[1] <<= 1 )); echo "\${a[*]}"`,
          `f() { local x=1; local -n r=$1 2>/dev/null || true; echo "$x|$r"; }; v=hi; f v`,
          `exec {fd}>/tmp/cf; echo hi >&$fd; exec {fd}>&-; exec {rd}</tmp/cf; read -u "$rd" l1; exec {rd}>&-; echo "$l1"`,
          `mapfile -t ls < <(printf 'a\\nb\\n'); echo "\${#ls[@]}:\${ls[1]}"`,
          `if [[ $(( 1 + $( ((x=2)); echo $x ) )) -eq 3 ]]; then echo ok; fi`,
          `x=$(cat <<'EOF'\nhello $world\nEOF\n); echo "$x"`,
          `eval 'y=$(( 10 / 2 )); echo "$y"'`,
          `case "a*b" in a\\*b) echo lit;; *) echo other;; esac`,
          `v="hello"; echo "\${v^^[z-a]}" "\${v#[z-a]}" "\${v//l/&&}"`,
        ] as const;

        const count = Math.round(45 * FUZZ_SCALE);
        for (let i = 0; i < count; i++) {
          const lines = [
            rng.pick(preambles),
            rng.pick(fragments),
            rng.pick(fragments),
          ];
          const bash = new Bash({
            executionLimits: TIGHT_LIMITS,
            defenseInDepth: true,
          });
          const res = await bash.exec(lines.join("\n"));
          expect(res.stdout).not.toContain("[native code]");
          expect(res.stderr).not.toContain("[native code]");
          expect(res.stdout).not.toContain("[object Object]");
          expect(res.stderr).not.toContain("[object Object]");
        }
        assertPrototypesClean("chained-compound-defense-in-depth");
      },
    );

    it(
      "executes seeded combinations of expansions, arithmetic, arrays, and builtins without uncaught errors or prototype pollution",
      { timeout: Math.max(15_000, 15_000 * FUZZ_SCALE) },
      async () => {
        const rng = createRng(FUZZ_SEED ^ 0xbadc0de);
        const snippets = [
          `a=1; b=hello; echo "\${a:-def}" "\${b//l/L}" "\${b#he}" "\${b%%lo}"`,
          `declare -A m=([k]=v [__proto__]=p); echo "\${m[__proto__]}" "\${!m[@]}"`,
          `declare -a arr=(1 2 3); ((arr[0]+=2)); echo "\${arr[-1]}" "\${#arr[@]}"`,
          `declare -n ref=a; a=7; echo "$ref" "\${!ref}"`,
          `v=hello; p='[z-a]'; echo "\${v#$p}" "\${v%$p}" "\${v/$p/X}"`,
          `case abc in [z-a]|[[:bad:]]) echo bad;; a*) echo ok;; esac`,
          `[[ abc == a*c && abc =~ ^a.*c$ ]] && echo y`,
          `printf -v out '%s:%d' hi 42; echo "$out"`,
          `read -r x y <<< "foo bar"; mapfile -t ls <<< $'1\\n2'; echo "$x|\${#ls[@]}"`,
          `set -- a b c; shift 1; getopts 'ab' opt -a; echo "$opt|$#"`,
          `foo=a; ((x$foo[0]=5)); ((x$foo[0]++)); echo "\${xa[0]}"`,
          `echo $(( $ )) $[$[1]] $((1+2*3))`,
          `shopt -s extglob; [[ abc == !(xyz) ]] && echo ext`,
          `GLOBIGNORE='[z-a]:[a\\'; echo /tmp/*`,
          `eval 'echo $((2**3))'; let 'z=3+4'; echo "$z"`,
        ] as const;

        const count = Math.round(180 * FUZZ_SCALE);
        const t0 = performance.now();
        for (let i = 0; i < count; i++) {
          const lines: string[] = [];
          const n = rng.int(2, 5);
          for (let j = 0; j < n; j++) {
            lines.push(rng.pick(snippets));
          }
          await execBounded(lines.join("\n"));
        }
        assertPrototypesClean("seeded-interpreter-fuzz");
        expect(performance.now() - t0).toBeLessThan(15_000 * FUZZ_SCALE);
      },
    );
  });
});
