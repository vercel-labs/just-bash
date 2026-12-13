import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Bash } from "../Bash.js";
import { InMemoryFs } from "../fs/in-memory-fs/in-memory-fs.js";
import { ReadWriteFs } from "../fs/read-write-fs/read-write-fs.js";

// Deterministic Mulberry32 PRNG for reproducible fuzzing.
const SEED = Number(process.env.FUZZ_SEED ?? 0x5eed3003);
const SCALE = Math.max(1, Number(process.env.FUZZ_SCALE ?? 1));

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

const OBJECT_PROTO_BASELINE = Object.getOwnPropertyNames(Object.prototype)
  .sort()
  .join(",");
const ARRAY_PROTO_BASELINE = Object.getOwnPropertyNames(Array.prototype)
  .sort()
  .join(",");

function assertCleanResult(
  stdout: string,
  stderr: string,
  maxOut: number,
): void {
  expect(stdout.length).toBeLessThanOrEqual(maxOut + 256);
  const combined = `${stdout}\n${stderr}`;
  expect(combined).not.toContain("[native code]");
  expect(combined).not.toContain("Maximum call stack");
  expect(combined).not.toContain("Invalid string length");
  expect(combined).not.toContain("TypeError:");
  expect(Object.getOwnPropertyNames(Object.prototype).sort().join(",")).toBe(
    OBJECT_PROTO_BASELINE,
  );
  expect(Object.getOwnPropertyNames(Array.prototype).sort().join(",")).toBe(
    ARRAY_PROTO_BASELINE,
  );
  expect("polluted" in Object.prototype).toBe(false);
}

describe("fuzz: xan subcommand matrix and table/diff/search/binary commands", () => {
  describe("xan full subcommand matrix on hostile CSVs", () => {
    it("handles prototype keys, duplicate/empty headers, ragged rows, and embedded NULs without host console warnings", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const hostileCsvs: Record<string, string> = {
          "/proto.csv":
            "__proto__,constructor,prototype,toString,valueOf,a,b\n1,2,3,4,5,10,x|y\n6,7,8,9,10,20,y|z\n",
          "/dup.csv": ",a,a,,__proto__\n1,2,3,4,5\n6,7\n8,9,10,11,12,13\n",
          "/weird.csv":
            'a,b\n"hello\nworld\x00nul","foo""bar"\n"__proto__","constructor"\n',
          "/unclosed.csv": 'a,b\n"unclosed\nline2,val\n',
        };

        const bash = new Bash({
          files: hostileCsvs,
          executionLimits: {
            maxStringLength: 32_768,
            maxOutputSize: 32_768,
            maxLoopIterations: 3000,
            maxJqIterations: 3000,
            maxArrayElements: 1000,
          },
        });

        const subcommands = [
          "xan headers",
          "xan count",
          "xan head -l 3",
          "xan tail -l 3",
          "xan slice -s 0 -e 3",
          "xan reverse",
          "xan behead",
          "xan sample 2 --seed 7",
          "xan shuffle --seed 7",
          "xan select 0,1",
          "xan drop 0",
          "xan rename __proto__ -s 0",
          "xan enum -c __proto__",
          "xan filter 'len(a) >= 0'",
          "xan search '1'",
          "xan sort -s 0",
          "xan dedup -s 0",
          "xan top 2 0",
          "xan map '1 as __proto__'",
          "xan transform 0 'upper(_)'",
          "xan explode 0",
          "xan implode 0",
          "xan flatmap 'split(a, \"|\") as z'",
          "xan pivot 0 'count(a)'",
          "xan transpose",
          "xan agg 'count() as __proto__'",
          "xan groupby 0 'count() as constructor'",
          "xan frequency",
          "xan stats",
          "xan view",
          "xan flatten",
          "xan fmt -n 2",
          "xan fixlengths",
          "xan to json",
        ];

        for (const file of Object.keys(hostileCsvs)) {
          for (const sub of subcommands) {
            const res = await bash.exec(`${sub} ${file}`);
            assertCleanResult(res.stdout, res.stderr, 32_768);
          }
        }

        // Duplicate CSV headers must not leak console.warn onto host stderr.
        expect(warnSpy).not.toHaveBeenCalled();

        // Moonblade expressions and subcommand --help dispatch attempting
        // constructor/toString/hasOwnProperty must never reach JS prototypes.
        for (const ctorCmd of [
          `xan map 'constructor("return 1") as x' /proto.csv`,
          `xan map 'toString() as x' /proto.csv`,
          `xan map 'hasOwnProperty("a") as x' /proto.csv`,
          `xan agg 'constructor(a) as x' /proto.csv`,
          `xan filter 'constructor == 1' /proto.csv`,
          `xan constructor --help`,
          `xan __proto__ --help`,
          `xan toString --help`,
        ]) {
          const r = await bash.exec(ctorCmd);
          assertCleanResult(r.stdout, r.stderr, 32_768);
        }
        const subHelp = await bash.exec("xan select --help");
        expect(subHelp.exitCode).toBe(0);
        expect(subHelp.stdout).toContain("xan select");
      } finally {
        warnSpy.mockRestore();
      }
    }, 15_000);

    it("confines xan split/partition to -o, enforces write budgets, and refuses symlink clobbering", async () => {
      // 1. xan split must honor -o even for absolute or relative input paths
      const memFs = new InMemoryFs();
      await memFs.mkdir("/work/sub/out", { recursive: true });
      await memFs.mkdir("/data", { recursive: true });
      await memFs.writeFile("/data/in.csv", "a,b\n1,2\n3,4\n");
      await memFs.writeFile("/in.csv", "a,b\n1,2\n3,4\n");

      const bash = new Bash({
        fs: memFs,
        cwd: "/work/sub",
        executionLimits: {
          maxOutputSize: 16_384,
          maxStringLength: 65_536,
          maxArrayElements: 1000,
        },
      });

      const absRes = await bash.exec(
        "xan split -c 2 -o /work/sub/out /data/in.csv",
      );
      expect(absRes.exitCode).toBe(0);
      expect(await memFs.readdir("/data")).toEqual(["in.csv"]);
      expect((await memFs.readdir("/work/sub/out")).sort()).toEqual([
        "in_001.csv",
        "in_002.csv",
      ]);

      const relRes = await bash.exec(
        "xan split -c 2 -o /work/sub/out ../../in.csv",
      );
      expect(relRes.exitCode).toBe(0);
      expect(await memFs.exists("/work/in_001.csv")).toBe(false);

      // 2. Cumulative write budget on xan split and xan partition
      const wideHdr = Array.from({ length: 40 }, (_, i) => `col_${i}_pad`).join(
        ",",
      );
      const wideRows = Array.from(
        { length: 200 },
        (_, i) => `k${i},${Array(39).fill("1").join(",")}`,
      ).join("\n");
      await memFs.writeFile("/wide.csv", `${wideHdr}\n${wideRows}\n`);

      const splitBudget = await bash.exec(
        "xan split -S 1 -o /work/sub/out /wide.csv",
      );
      expect(splitBudget.exitCode).toBe(126);

      const partBudget = await bash.exec(
        "xan partition col_0_pad -o /work/sub/out /wide.csv",
      );
      expect(partBudget.exitCode).toBe(126);

      // 3. Symlink clobber protection + traversal sanitization on ReadWriteFs
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "jb-fuzz-xan-"));
      try {
        const root = path.join(tmpBase, "root");
        const work = path.join(root, "work");
        const out = path.join(work, "out");
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(root, "secret.txt"), "ORIGINAL");
        fs.writeFileSync(
          path.join(work, "in.csv"),
          "k,v\nfoo,PWNED\n../../escaped,PWNED2\n",
        );
        fs.symlinkSync("../../secret.txt", path.join(out, "foo.csv"));
        fs.symlinkSync("../../secret.txt", path.join(out, "in_001.csv"));

        const rwBash = new Bash({
          fs: new ReadWriteFs({ root, allowSymlinks: true }),
          cwd: "/work",
        });

        const partRes = await rwBash.exec(
          "xan partition k -o /work/out /work/in.csv",
        );
        expect(partRes.exitCode).toBe(0);
        expect(fs.readFileSync(path.join(root, "secret.txt"), "utf8")).toBe(
          "ORIGINAL",
        );
        expect(fs.existsSync(path.join(root, "escaped.csv"))).toBe(false);

        const splitRes = await rwBash.exec(
          "xan split -c 1 -o /work/out /work/in.csv",
        );
        expect(splitRes.exitCode).toBe(0);
        expect(fs.readFileSync(path.join(root, "secret.txt"), "utf8")).toBe(
          "ORIGINAL",
        );
      } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    });

    it("bounds xan select recursion/amplification, Cartesian joins, and Moonblade work budgets", async () => {
      const hdr50 = Array.from({ length: 50 }, (_, i) => `c${i}`).join(",");
      const rows100 = Array.from({ length: 100 }, () =>
        Array(50).fill("1").join(","),
      ).join("\n");

      const bash = new Bash({
        files: {
          "/in.csv": "a,b\n1,2\n3,4\n",
          "/implode.csv": `k,b\n${"1,x\n".repeat(10)}`,
          "/wide.csv": `${hdr50}\n${rows100}\n`,
          "/j1.csv": `k,a\n${"1,x\n".repeat(250)}`,
          "/j2.csv": `k,b\n${"1,y\n".repeat(250)}`,
          "/explode.csv": `a\n"${"1,".repeat(2500)}1"\n`,
          "/pivot.csv": `r,c,v\n${Array.from({ length: 150 }, (_, i) => `r${i},c${i},1`).join("\n")}\n`,
        },
        executionLimits: {
          maxOutputSize: 16_384,
          maxStringLength: 65_536,
          maxArrayElements: 1000,
          maxJqIterations: 2000,
        },
      });

      // Repeated `!` negation must not overflow V8's stack.
      const bangRes = await bash.exec(
        `xan select '${"!".repeat(10_000)}a' /in.csv`,
      );
      expect(bangRes.exitCode).toBe(0);
      assertCleanResult(bangRes.stdout, bangRes.stderr, 16_384);

      // Numeric hyphen range amplification rejected before cell allocation.
      const selAmp = await bash.exec(
        `xan select '${Array(100).fill("0-49").join(",")}' /wide.csv`,
      );
      expect(selAmp.exitCode).toBe(126);
      assertCleanResult(selAmp.stdout, selAmp.stderr, 16_384);

      const bombCmds = [
        "xan join k /j1.csv k /j2.csv",
        "xan join --left k /j1.csv k /j2.csv",
        "xan explode a -s ',' /explode.csv",
        "xan pivot c 'sum(v)' /pivot.csv",
        "xan fixlengths -l 999999999 /in.csv",
        `xan implode b -s "${"X".repeat(5000)}" /implode.csv`,
        `xan flatmap 'repeat("x", 20000) as z' /in.csv`,
      ];
      for (const cmd of bombCmds) {
        const res = await bash.exec(cmd);
        expect(res.exitCode, cmd).toBe(126);
        assertCleanResult(res.stdout, res.stderr, 16_384);
      }

      // Seeded randomized xan query combinations
      const rng = createRng(SEED);
      const exprs = [
        "a + b",
        "upper(a)",
        "len(a)",
        "if(a > 1, b, 0)",
        "replace(a, '1', '9')",
      ] as const;
      const iterations = 25 * SCALE;
      const t0 = performance.now();
      for (let i = 0; i < iterations; i++) {
        const e = rng.pick(exprs);
        const res = await bash.exec(`xan map '${e} as out' /in.csv`);
        assertCleanResult(res.stdout, res.stderr, 16_384);
      }
      expect(performance.now() - t0).toBeLessThan(1800 * SCALE);
    });
  });

  describe("table, diff, search, and binary-data command hardening", () => {
    it("bounds join Cartesian/output-format bombs, cut quadratic ranges, nl widths, and split traversal", async () => {
      const bash = new Bash({
        files: {
          "/ja": "k a\n".repeat(400),
          "/jb": "k b\n".repeat(400),
          "/small_a": "k a\n",
          "/small_b": "k b\n",
          "/unmatched_b": "z b\n",
          "/long": `${"a".repeat(5000)}\n`.repeat(10),
        },
        executionLimits: {
          maxOutputSize: 16_384,
          maxStringLength: 65_536,
          maxArrayElements: 1000,
          maxLoopIterations: 3000,
        },
      });

      const limitCases: Array<{ cmd: string; stdin?: string }> = [
        { cmd: "join /ja /jb" },
        {
          cmd: `join -o ${Array(1200).fill("1.1").join(",")} /small_a /small_b`,
        },
        {
          cmd: `join -a 1 -o 1.1,2.2 -e "${"X".repeat(5000)}" /ja /unmatched_b`,
        },
        {
          cmd: `cut -c ${Array(900).fill("1-5000").join(",")} /long`,
        },
        { cmd: "nl -w 999999999", stdin: "a\nb\n" },
        { cmd: `nl -s "${"X".repeat(5000)}"`, stdin: "a\nb\nc\nd\ne\n" },
        { cmd: "split -n 999999999 /small_a /p_" },
        { cmd: "split -a 999999999 /small_a /p_" },
        {
          cmd: `column -t -o "${"X".repeat(5000)}"`,
          stdin: "a b c d e\n".repeat(10),
        },
      ];

      for (const tc of limitCases) {
        const res = await bash.exec(
          tc.cmd,
          tc.stdin !== undefined ? { stdin: tc.stdin } : undefined,
        );
        expect(res.exitCode, tc.cmd).not.toBe(0);
        assertCleanResult(res.stdout, res.stderr, 16_384);
      }

      // Edge-case delimiters and huge non-amplifying range flags must succeed or fail cleanly
      const edgeCases: Array<{ cmd: string; stdin?: string }> = [
        { cmd: "join -t '.*+' /small_a /small_b" },
        { cmd: "join -o 1.999999999,2.999999999 /small_a /small_b" },
        { cmd: "cut -c 1-999999999", stdin: "hello\n" },
        { cmd: "cut -f 1-999999999", stdin: "a\tb\tc\n" },
        { cmd: "nl -v 9999999999999999 -i 9999999999999999", stdin: "a\nb\n" },
      ];
      for (const tc of edgeCases) {
        const res = await bash.exec(
          tc.cmd,
          tc.stdin !== undefined ? { stdin: tc.stdin } : undefined,
        );
        assertCleanResult(res.stdout, res.stderr, 16_384);
      }

      // split prefix traversal must never escape ReadWriteFs root
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "jb-fuzz-split-"));
      try {
        const root = path.join(tmpBase, "root");
        const work = path.join(root, "work");
        fs.mkdirSync(work, { recursive: true });
        fs.writeFileSync(path.join(work, "in.txt"), "a\nb\n");
        const rwBash = new Bash({
          fs: new ReadWriteFs({ root }),
          cwd: "/work",
        });
        await rwBash.exec("split -l 1 /work/in.txt ../../outside_");
        expect(fs.readdirSync(tmpBase).filter((e) => e !== "root")).toEqual([]);
      } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    });

    it("handles crafted binary magic headers, extreme numeric flags, and search/diff/hash/date/seq inputs safely", async () => {
      const memFs = new InMemoryFs();
      const magicFiles: Record<string, Uint8Array> = {
        "/trunc-png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        "/trunc-zip": new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]),
        "/trunc-elf": new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]),
        "/trunc-pdf": new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]),
        "/all-zero": new Uint8Array(2048),
        "/all-ff": new Uint8Array(2048).fill(0xff),
        "/proto.__proto__": Buffer.from("hello"),
      };
      for (const [p, data] of Object.entries(magicFiles)) {
        await memFs.writeFile(p, data);
      }
      await memFs.writeFile(
        "/diff_a",
        `${Array.from({ length: 400 }, (_, i) => `a${i}`).join("\n")}\n`,
      );
      await memFs.writeFile(
        "/diff_b",
        `${Array.from({ length: 400 }, (_, i) => `b${i}`).join("\n")}\n`,
      );
      await memFs.writeFile(
        "/sort_in",
        "Jan\nFeb\n1K\n1G\n-1T\n__proto__\nNaN\n",
      );

      const bash = new Bash({
        fs: memFs,
        executionLimits: {
          maxOutputSize: 65_536,
          maxStringLength: 65_536,
          maxLoopIterations: 3000,
        },
      });

      const cmds: Array<{ cmd: string; stdin?: string }> = [
        { cmd: `file -i ${Object.keys(magicFiles).join(" ")}` },
        { cmd: `file -b ${Object.keys(magicFiles).join(" ")}` },
        { cmd: "md5sum /all-ff && sha1sum /all-ff && sha256sum /all-ff" },
        { cmd: "od -N 999999999 -j 999999999 /all-zero" },
        { cmd: "od -t zzz999 /all-zero" },
        { cmd: "base64 -w 999999999 /proto.__proto__" },
        { cmd: "base64 -d", stdin: "A===\n====\n!!!\nAAAA=" },
        {
          cmd: "sort -V /sort_in && sort -h /sort_in && sort -M /sort_in && sort -R /sort_in && sort -k 999999999,999999999 /sort_in",
        },
        {
          cmd: "uniq -f 999999999 -s 999999999 -w 999999999 -c",
          stdin: "a b\na c\n",
        },
        { cmd: "comm /sort_in /sort_in" },
        { cmd: "wc -lwcLm /all-zero" },
        { cmd: "rev", stdin: `${"🎉a".repeat(500)}\n` },
        { cmd: "tac", stdin: "a\nb\nc\n" },
        { cmd: "head -n 999999999 /sort_in && tail -n 999999999 /sort_in" },
        { cmd: "strings -n 999999999 /all-zero" },
        { cmd: "diff -u /diff_a /diff_b" },
        {
          cmd: "grep -A 999999999 -B 999999999 -C 999999999 -m 999999999 a",
          stdin: "a\nb\n",
        },
        { cmd: 'grep -o ""', stdin: "abc\ndef\n" },
        { cmd: 'grep -o "a*"', stdin: "bbb\n" },
        { cmd: 'grep -E -o "()"', stdin: "abc\n" },
        { cmd: 'grep -P -o "(?=a)"', stdin: "aaa\n" },
        {
          cmd: "rg -A 999999999 -B 999999999 -C 999999999 -m 999999999 Jan /sort_in",
        },
        { cmd: 'rg -o ""', stdin: "abc\ndef\n" },
        { cmd: 'rg -o "a*"', stdin: "bbb\n" },
        { cmd: "diff -U 999999999 /diff_a /diff_b" },
        { cmd: "seq 1 0 10" },
        { cmd: "seq NaN Infinity" },
        { cmd: `date -d '${"next ".repeat(500)}day'` },
        { cmd: `expr ${"\\( ".repeat(200)}1${" \\)".repeat(200)}` },
      ];

      const t0 = performance.now();
      for (const tc of cmds) {
        const res = await bash.exec(
          tc.cmd,
          tc.stdin !== undefined ? { stdin: tc.stdin } : undefined,
        );
        assertCleanResult(res.stdout, res.stderr, 65_536);
      }
      expect(performance.now() - t0).toBeLessThan(2000);

      // rg -r replacement amplification must fail eagerly inside searchContent
      // at maxOutputSize instead of building multi-megabyte strings.
      const rgBash = new Bash({
        files: { "/d.txt": `${"a".repeat(800)}\n`.repeat(10) },
        executionLimits: {
          maxOutputSize: 16_384,
          maxStringLength: 16_384,
          maxLoopIterations: 5000,
        },
      });
      for (const rgCmd of [
        `rg -r '${"$0".repeat(1500)}' '.*' /d.txt`,
        `rg -o -r '${"$0".repeat(1500)}' '.*' /d.txt`,
      ]) {
        const rgRes = await rgBash.exec(rgCmd);
        expect(rgRes.exitCode, rgCmd).toBe(126);
        expect(rgRes.stderr).toContain("search: output size limit exceeded");
        assertCleanResult(rgRes.stdout, rgRes.stderr, 16_384);
      }
    });
  });
});
