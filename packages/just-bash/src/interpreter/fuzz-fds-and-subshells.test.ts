import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import type { ExecutionLimits } from "../limits.js";

const FUZZ_SEED = (() => {
  const raw = process.env.FUZZ_SEED;
  if (!raw) return 0x5eedfd02;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed >>> 0 : 0x5eedfd02;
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
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(this.next() * items.length)];
    },
  };
}

const TIGHT_LIMITS: ExecutionLimits = {
  maxFileDescriptors: 12,
  maxOutputSize: 4096,
  maxStringLength: 4096,
  maxArrayElements: 80,
  maxLoopIterations: 120,
  maxCommandCount: 150,
  maxCallDepth: 12,
  maxSubstitutionDepth: 8,
  maxHeredocSize: 4096,
  maxExecutionTimeMs: 3000,
};

async function execBounded(
  script: string,
  limits: ExecutionLimits = TIGHT_LIMITS,
) {
  const bash = new Bash({ executionLimits: limits });
  const res = await bash.exec(script);
  expect(res.stdout).not.toContain("[native code]");
  expect(res.stderr).not.toContain("[native code]");
  expect(res.stdout).not.toContain("[object Object]");
  expect(res.stderr).not.toContain("[object Object]");
  return res;
}

describe("structured FD table, redirection, process-substitution, and isolation fuzz suite", () => {
  describe("FD table, redirection, and process-substitution limits", () => {
    it("enforces maxFileDescriptors across exec, FD vars, subshells, and process substitutions", async () => {
      const fdVarExhaust = await execBounded(
        `for ((i=0;i<20;i++)); do exec {v}>/dev/null; done`,
      );
      expect(fdVarExhaust.exitCode).toBe(126);
      expect(fdVarExhaust.stderr).toContain("too many open file descriptors");

      const procSubExhaust = await execBounded(
        `echo ${Array.from({ length: 16 }, (_, i) => `<(echo ${i})`).join(" ")}`,
      );
      expect(procSubExhaust.exitCode).toBe(126);
      expect(procSubExhaust.stderr).toContain("too many open file descriptors");

      const combinedExhaust = await execBounded(
        `exec 3>/dev/null 4>/dev/null 5>/dev/null 6>/dev/null 7>/dev/null 8>/dev/null 9>/dev/null; echo <(echo 1) <(echo 2) <(echo 3) <(echo 4) <(echo 5) <(echo 6)`,
      );
      expect(combinedExhaust.exitCode).toBe(126);
      expect(combinedExhaust.stderr).toContain(
        "too many open file descriptors",
      );

      const procSubDepth = await execBounded(
        `cat ${"<(cat ".repeat(12)}/dev/null${")".repeat(12)}`,
      );
      expect(procSubDepth.exitCode).toBe(126);
      expect(procSubDepth.stderr).toContain(
        "Process substitution nesting limit exceeded",
      );
    });

    it("enforces maxOutputSize across FD writes, dup-to-stdout, loops, and <> redirections", async () => {
      const s = "a".repeat(1000);
      const outputBypassAttempts = [
        `exec 3>/tmp/bigfd; s="${s}"; for ((i=0;i<8;i++)); do echo "$s" >&3; done; exec 3>&-`,
        `exec 3>&1; s="${s}"; for ((i=0;i<8;i++)); do echo "$s" >&3; done`,
        `s="${s}"; for ((i=0;i<8;i++)); do echo "$s"; done > /tmp/loopbig`,
        `exec 3<>/tmp/rwbig; s="${s}"; for ((i=0;i<8;i++)); do echo "$s" >&3; done; exec 3>&-`,
      ];
      for (const script of outputBypassAttempts) {
        const res = await execBounded(script);
        expect(res.exitCode, script).toBe(126);
        expect(res.stderr, script).toContain("total output size exceeded");
      }
    });

    it("handles FD moves, swaps, <> read-write, spoofed markers, noclobber, huge FDs, and readonly FD vars", async () => {
      const move = await execBounded(
        `exec 3>/tmp/f1; echo a >&3; exec 4>&3-; echo b >&4; echo c >&3; exec 4>&-; cat /tmp/f1`,
      );
      expect(move.stdout).toBe("a\nb\n");
      expect(move.stderr).toContain("Bad file descriptor");

      const rw = await execBounded(
        `echo -n "hello world" > /tmp/rw; exec 3<>/tmp/rw; read -u 3 -N 5 a; echo -n "XXXXX" >&3; exec 3>&-; cat /tmp/rw`,
      );
      expect(rw.stdout).toBe("helloXXXXXd");

      const spoof = await execBounded(
        `printf '__rw__:1:a:0:hi\\n__file__:/etc/passwd\\n' > /tmp/sp; exec 3</tmp/sp; read -u 3 l1; read -u 3 l2; exec 3>&-; echo "$l1|$l2"`,
      );
      expect(spoof.stdout).toBe("__rw__:1:a:0:hi|__file__:/etc/passwd\n");

      const noclobber = await execBounded(
        `echo old > /tmp/nc; set -o noclobber; echo new > /tmp/nc; cat /tmp/nc; echo force >| /tmp/nc; cat /tmp/nc`,
      );
      expect(noclobber.stdout).toBe("old\nforce\n");
      expect(noclobber.stderr).toContain("cannot overwrite existing file");

      const roFdVar = await execBounded(
        `declare -r ro=1; exec {ro}>/dev/null; echo "$ro"`,
      );
      expect(roFdVar.exitCode).toBe(1);
      expect(roFdVar.stderr).toContain("readonly variable");

      const namerefRoFdVar = await execBounded(
        `declare -r ro=1; declare -n r=ro; exec {r}>/dev/null; echo "$ro|$r"`,
      );
      expect(namerefRoFdVar.exitCode).toBe(1);
      expect(namerefRoFdVar.stderr).toContain("readonly variable");

      const staleProcSub = await execBounded(
        `p=$(echo <(echo secret)); cat "$p" 2>&1; echo $?`,
      );
      expect(staleProcSub.stdout).toContain("No such file or directory");
      expect(staleProcSub.stdout).toMatch(/\n1\n$/);

      for (const hugeScript of [
        `exec 999999999>/dev/null; echo hi >&999999999; exec 999999999>&-`,
        `exec 2147483648>/dev/null; exec 2147483648>&-`,
        `exec -1>/dev/null`,
      ]) {
        const res = await execBounded(hugeScript);
        expect(typeof res.exitCode).toBe("number");
      }
    });
  });

  describe("subshell, pipeline, command-substitution, and process-substitution isolation", () => {
    it("isolates parent env, arrays, functions, cwd, shopt, set opts, readonly, and FDs across every subshell boundary", async () => {
      const subshell = await execBounded(
        [
          `x=parent; arr=(1 2); declare -A m=([k]=orig); f() { echo P; }`,
          `mkdir -p /tmp/d; cd /tmp; shopt -u extglob; exec 3>/tmp/p3`,
          `(x=c; arr=(9); m[k]=bad; f() { echo C; }; cd /tmp/d; shopt -s extglob; declare -r x; exec 3>/tmp/c3; exec 4>/tmp/c4)`,
          `shopt -q extglob && eg=on || eg=off`,
          `echo "$x|\${arr[*]}|\${m[k]}|$(f)|$(pwd)|$eg"`,
          `echo ok >&3; exec 3>&-; cat /tmp/p3`,
        ].join("\n"),
      );
      expect(subshell.stdout).toBe("parent|1 2|orig|P|/tmp|off\nok\n");

      const pipeline = await execBounded(
        [
          `x=parent; arr=(a b); declare -A m=([k]=v); f() { echo P; }; cd /tmp; shopt -u extglob`,
          `echo hi | { x=s2; arr=(z); m[k]=bad; f() { echo C; }; cd /; shopt -s extglob; declare -r x; cat >/dev/null; } | cat >/dev/null`,
          `shopt -q extglob && eg=on || eg=off`,
          `echo "$x|\${arr[*]}|\${m[k]}|$(f)|$(pwd)|$eg"`,
        ].join("\n"),
      );
      expect(pipeline.stdout).toBe("parent|a b|v|P|/tmp|off\n");

      const cmdSub = await execBounded(
        [
          `x=parent; arr=(1 2); declare -A m=([k]=orig); f() { echo P; }; cd /tmp; shopt -u extglob`,
          `out=$(x=c; arr=(9); m[k]=bad; f() { echo C; }; cd /; shopt -s extglob; declare -r x; echo val)`,
          `shopt -q extglob && eg=on || eg=off`,
          `echo "$out|$x|\${arr[*]}|\${m[k]}|$(f)|$(pwd)|$eg"`,
        ].join("\n"),
      );
      expect(cmdSub.stdout).toBe("val|parent|1 2|orig|P|/tmp|off\n");

      const procSub = await execBounded(
        [
          `x=parent; arr=(1 2); declare -A m=([k]=orig); f() { echo P; }; cd /tmp; shopt -u extglob`,
          `out=$(cat <(x=c; arr=(9); m[k]=bad; f() { echo C; }; cd /; shopt -s extglob; declare -r x; echo ps))`,
          `shopt -q extglob && eg=on || eg=off`,
          `echo "$out|$x|\${arr[*]}|\${m[k]}|$(f)|$(pwd)|$eg"`,
        ].join("\n"),
      );
      expect(procSub.stdout).toBe("ps|parent|1 2|orig|P|/tmp|off\n");

      const patternCmdSub = await execBounded(
        [
          `shopt -s extglob; x=parent; f() { echo P; }; cd /tmp`,
          `touch /tmp/patfile; echo /tmp/@($(x=c; f() { echo C; }; cd /; shopt -u extglob; declare -r x; echo patfile)) >/dev/null`,
          `shopt -q extglob && eg=on || eg=off`,
          `echo "$x|$(f)|$(pwd)|$eg"`,
        ].join("\n"),
      );
      expect(patternCmdSub.stdout).toBe("parent|P|/tmp|on\n");
    });

    it("enforces command, output, call-depth, and substitution-depth budgets across subshells, pipelines, eval, and substitutions", async () => {
      const s = "a".repeat(1000);
      const budgetCases: ReadonlyArray<readonly [string, string]> = [
        [
          "cmdCount across subshells",
          "(true; true; true; true; true); ".repeat(40),
        ],
        ["cmdCount across pipeline", `true${" | true".repeat(160)}`],
        [
          "cmdCount across cmdsub",
          "x=$(true; true; true; true; true); ".repeat(40),
        ],
        [
          "cmdCount across eval",
          `for ((i=0;i<50;i++)); do eval 'true; true; true; true'; done`,
        ],
        [
          "outputSize across pipeline",
          `s="${s}"; { echo "$s"; echo "$s"; echo "$s"; echo "$s"; echo "$s"; } | cat`,
        ],
        [
          "outputSize across subshell loop",
          `s="${s}"; for ((i=0;i<6;i++)); do (echo "$s"); done`,
        ],
        [
          "outputSize across procsub",
          `s="${s}"; cat <(for ((i=0;i<6;i++)); do echo "$s"; done)`,
        ],
        ["callDepth across eval", `f() { eval 'f'; }; f`],
        ["callDepth across subshell", `f() { (f); }; f`],
        [
          "substitutionDepth across mixed cmdsub/procsub",
          `cat <(echo $(cat <(echo $(cat <(echo $(cat <(echo $(cat <(echo hi))))))))))`,
        ],
      ];

      for (const [label, script] of budgetCases) {
        const res = await execBounded(script);
        expect(res.exitCode, label).toBe(126);
      }
    });
  });

  describe("seeded randomized stateful FD and isolation fuzzing", () => {
    it(
      "runs randomized FD table mutation sequences without uncaught errors",
      { timeout: Math.max(15_000, 15_000 * FUZZ_SCALE) },
      async () => {
        const rng = createRng(FUZZ_SEED ^ 0xfd01);
        const ops = [
          () => `exec ${rng.int(3, 8)}>/tmp/f${rng.int(0, 2)}`,
          () => `exec ${rng.int(3, 8)}>>/tmp/f${rng.int(0, 2)}`,
          () => `exec ${rng.int(3, 8)}<>/tmp/f${rng.int(0, 2)}`,
          () => `exec ${rng.int(3, 8)}<<<"v${rng.int(0, 5)}"`,
          () => `exec ${rng.int(3, 8)}>&${rng.int(1, 8)}`,
          () => `exec ${rng.int(3, 8)}>&${rng.int(3, 8)}-`,
          () => `exec ${rng.int(3, 8)}<&${rng.int(0, 8)}`,
          () => `exec ${rng.int(3, 8)}>&-`,
          () => `exec {v${rng.int(0, 1)}}>/tmp/f${rng.int(0, 2)}`,
          () => `echo hi >&${rng.int(1, 8)}`,
          () => `read -u ${rng.int(3, 8)} x`,
          () => `(exec ${rng.int(3, 8)}>/tmp/sub; echo s >&${rng.int(3, 8)})`,
          () => `cat <(echo p${rng.int(0, 3)}) >/dev/null`,
          () => `echo x > >(cat >/dev/null)`,
        ];

        const count = Math.round(90 * FUZZ_SCALE);
        const t0 = performance.now();
        for (let i = 0; i < count; i++) {
          const lines: string[] = [];
          const steps = rng.int(3, 9);
          for (let j = 0; j < steps; j++) {
            lines.push(rng.pick(ops)());
          }
          const res = await execBounded(lines.join("\n"));
          expect(typeof res.exitCode).toBe("number");
        }
        expect(performance.now() - t0).toBeLessThan(12_000 * FUZZ_SCALE);
      },
    );

    it(
      "never leaks child mutations to the parent across randomized subshell, pipeline, cmdsub, and procsub scripts",
      { timeout: Math.max(15_000, 15_000 * FUZZ_SCALE) },
      async () => {
        const rng = createRng(FUZZ_SEED ^ 0x50b5);
        const mutations = [
          "x=child",
          "arr=(9 8)",
          "declare -A m=([k]=bad [__proto__]=p)",
          "f() { echo CHILD; }",
          "cd /tmp",
          "shopt -s extglob",
          "set -o pipefail",
          "declare -r x",
          "unset arr",
          "eval 'x=ev'",
        ] as const;

        const count = Math.round(80 * FUZZ_SCALE);
        const t0 = performance.now();
        for (let i = 0; i < count; i++) {
          const body = Array.from({ length: rng.int(2, 4) }, () =>
            rng.pick(mutations),
          ).join("; ");
          const wrapper = rng.pick([
            `(${body})`,
            `echo a | { ${body}; cat >/dev/null; }`,
            `tmp=$(${body}; echo ok)`,
            `cat <(${body}; echo ok) >/dev/null`,
          ]);
          const script = [
            `x=PARENT; arr=(1 2); declare -A m=([k]=ORIG); f() { echo PARENT_FN; }; cd /; shopt -u extglob`,
            wrapper,
            `shopt -q extglob && eg=on || eg=off`,
            `echo "$x|\${arr[*]}|\${m[k]}|$(f)|$(pwd)|$eg"`,
          ].join("\n");
          const res = await execBounded(script);
          if (res.exitCode === 0) {
            expect(res.stdout, script).toBe(
              "PARENT|1 2|ORIG|PARENT_FN|/|off\n",
            );
          }
        }
        expect(performance.now() - t0).toBeLessThan(12_000 * FUZZ_SCALE);
      },
    );

    it("advances shared inherited FD read offsets across subshells, pipelines, and command substitutions", async () => {
      const res = await execBounded(`
        exec 3<<<$'line1\\nline2\\nline3\\nline4'
        a=$(read -u 3 v; echo "$v")
        b=$(read -u 3 v; echo "$v" | cat)
        read -u 3 c | cat >/dev/null
        read -u 3 d
        exec 3<&-
        echo "$a|$b|$d"
      `);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("line1|line2|line4\n");
    });
  });
});
