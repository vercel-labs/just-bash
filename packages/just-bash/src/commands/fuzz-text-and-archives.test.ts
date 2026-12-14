import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { InMemoryFs } from "../fs/in-memory-fs/in-memory-fs.js";
import { ReadWriteFs } from "../fs/read-write-fs/read-write-fs.js";
import { createArchive } from "./tar/archive.js";

// Deterministic Mulberry32 PRNG for reproducible fuzzing.
const SEED = Number(process.env.FUZZ_SEED ?? 0x5eed2002);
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

function assertSafeResult(
  stdout: string,
  stderr: string,
  maxOut: number,
): void {
  expect(stdout.length).toBeLessThanOrEqual(maxOut + 256);
  const combined = `${stdout}\n${stderr}`;
  expect(combined).not.toContain("[native code]");
  expect(combined).not.toContain("Maximum call stack");
  expect(combined).not.toContain("Invalid string length");
  expect(Object.getOwnPropertyNames(Object.prototype).sort().join(",")).toBe(
    OBJECT_PROTO_BASELINE,
  );
  expect("polluted" in Object.prototype).toBe(false);
}

function writeOctal(
  buf: Uint8Array,
  offset: number,
  length: number,
  value: number,
): void {
  const str = value.toString(8).padStart(length - 1, "0");
  for (let i = 0; i < Math.min(str.length, length - 1); i++) {
    buf[offset + i] = str.charCodeAt(i);
  }
  buf[offset + length - 1] = 0;
}

function writeAscii(
  buf: Uint8Array,
  offset: number,
  length: number,
  text: string,
): void {
  const bytes = Buffer.from(text, "utf8");
  for (let i = 0; i < Math.min(bytes.length, length); i++) {
    buf[offset + i] = bytes[i];
  }
}

function buildRawTarHeader(opts: {
  name: string;
  size?: number;
  rawSizeBytes?: Uint8Array;
  typeflag?: string;
  linkname?: string;
  prefix?: string;
}): Uint8Array {
  const hdr = new Uint8Array(512);
  writeAscii(hdr, 0, 100, opts.name);
  writeOctal(hdr, 100, 8, 0o644);
  writeOctal(hdr, 108, 8, 0);
  writeOctal(hdr, 116, 8, 0);
  if (opts.rawSizeBytes) {
    hdr.set(opts.rawSizeBytes.subarray(0, 12), 124);
  } else {
    writeOctal(hdr, 124, 12, opts.size ?? 0);
  }
  writeOctal(hdr, 136, 12, 1_700_000_000);
  for (let i = 148; i < 156; i++) hdr[i] = 0x20;
  hdr[156] = (opts.typeflag ?? "0").charCodeAt(0);
  if (opts.linkname) writeAscii(hdr, 157, 100, opts.linkname);
  writeAscii(hdr, 257, 6, "ustar\0");
  writeAscii(hdr, 263, 2, "00");
  if (opts.prefix) writeAscii(hdr, 345, 155, opts.prefix);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  writeOctal(hdr, 148, 7, sum);
  hdr[155] = 0x20;
  return hdr;
}

function pad512(data: Uint8Array): Uint8Array {
  const rem = data.length % 512;
  if (rem === 0) return data;
  const padded = new Uint8Array(data.length + (512 - rem));
  padded.set(data);
  return padded;
}

function makeRawTar(
  entries: Array<{ header: Uint8Array; data?: Uint8Array }>,
): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const e of entries) {
    parts.push(e.header);
    if (e.data && e.data.length > 0) parts.push(pad512(e.data));
  }
  parts.push(new Uint8Array(1024));
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function makePaxRecord(key: string, val: string): Uint8Array {
  const body = ` ${key}=${val}\n`;
  let len = body.length + 1;
  while (`${len}${body}`.length !== len) {
    len = `${len}${body}`.length;
  }
  return Buffer.from(`${len}${body}`, "utf8");
}

describe("fuzz: text processors, html-to-markdown, and binary archives", () => {
  describe("sed and awk resource and security bounds", () => {
    it("bounds sed substitution amplification, N growth, loop buffering, and w writes", async () => {
      const bash = new Bash({
        files: {
          "/a.txt": `${"a".repeat(200)}\n`,
          "/long.txt": `${"a".repeat(4000)}\n`,
          "/lines.txt": `${"a".repeat(500)}\n`.repeat(50),
        },
        executionLimits: {
          maxStringLength: 16_384,
          maxOutputSize: 16_384,
          maxSedIterations: 2000,
        },
      });

      const sedCases = [
        // Exponential substitution loop must fail fast, never hang V8.
        { cmd: "sed -e ':a' -e 's/a/aaaa/g' -e 'ba'", stdin: "a\n" },
        { cmd: `sed -n 's/a/${"X".repeat(500)}/g' /a.txt` },
        { cmd: `sed -nE 's/(.*)/${"\\1".repeat(20)}/' /long.txt` },
        { cmd: `sed -nE 's/(.*)/${"\\1".repeat(20)}/1' /long.txt` },
        { cmd: "sed -n ':a; N; $!ba' /lines.txt" },
        { cmd: "sed -n ':a; p; ba' /long.txt" },
        { cmd: "sed -n 'w /out.txt' /lines.txt" },
        { cmd: "sed -n 'W /out.txt' /lines.txt" },
        {
          cmd: `sed -n ':a; r /lines.txt; s/^/x/; /^x\\{5\\}/q; ba'`,
          stdin: "a\n",
        },
        {
          cmd: `sed '${"{".repeat(400)}p${"}".repeat(400)}'`,
          stdin: "a\n",
        },
      ];

      const t0 = performance.now();
      for (const tc of sedCases) {
        const res = await bash.exec(
          tc.cmd,
          tc.stdin !== undefined ? { stdin: tc.stdin } : undefined,
        );
        expect(res.exitCode, tc.cmd).toBe(126);
        assertSafeResult(res.stdout, res.stderr, 16_384);
      }
      expect(performance.now() - t0).toBeLessThan(1500);

      // sed w/W must unlink pre-existing symlinks rather than clobbering targets.
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "jb-fuzz-sed-w-"));
      try {
        const root = path.join(tmpBase, "root");
        const work = path.join(root, "work");
        fs.mkdirSync(work, { recursive: true });
        fs.writeFileSync(path.join(root, "secret.txt"), "ORIGINAL");
        fs.symlinkSync("../secret.txt", path.join(work, "out.txt"));
        const rwBash = new Bash({
          fs: new ReadWriteFs({ root, allowSymlinks: true }),
          cwd: "/work",
        });
        const wRes = await rwBash.exec("sed -n 'w out.txt'", {
          stdin: "PWNED\n",
        });
        expect(wRes.exitCode).toBe(0);
        expect(fs.readFileSync(path.join(root, "secret.txt"), "utf8")).toBe(
          "ORIGINAL",
        );
      } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    });

    it("bounds awk sprintf/gsub/file-redirection amplification and guards prototype keys", async () => {
      const bash = new Bash({
        executionLimits: {
          maxStringLength: 16_384,
          maxOutputSize: 16_384,
          maxAwkIterations: 2000,
        },
      });

      const limitCases = [
        `awk 'BEGIN { printf "%99999999s", "a" }'`,
        `awk 'BEGIN { s = sprintf("%*s", 99999999, "a") }'`,
        `awk 'BEGIN { s = sprintf("%.99999999f", 1) }'`,
        `awk 'BEGIN { s = "a"; for (i = 0; i < 30; i++) gsub(/a/, "&&&&", s) }'`,
        `awk 'BEGIN { s = "a"; for (i = 0; i < 30; i++) sub(/a+/, "&&&&", s) }'`,
        `awk 'BEGIN { s = "a"; for (i = 0; i < 30; i++) s = gensub(/a/, "&&&&", "g", s) }'`,
        `awk 'BEGIN { s = "a"; for (i = 0; i < 30; i++) s = gensub(/(a+)/, "\\\\1\\\\1\\\\1\\\\1", "g", s) }'`,
        `awk 'function f(n) { return f(n + 1) } BEGIN { f(1) }'`,
        `awk 'BEGIN { print ${"(".repeat(600)}1${")".repeat(600)} }'`,
        `awk 'BEGIN { ${"if (1) ".repeat(600)} print 1 }'`,
        `awk 'BEGIN { ${"while (0) ".repeat(600)} print 1 }'`,
        `awk 'BEGIN { ${"{".repeat(600)} print 1 ${"}".repeat(600)} }'`,
        `awk 'BEGIN { $999999999 = 1; print NF }'`,
        `awk 'BEGIN { for (i = 0; i < 60; i++) print "${"x".repeat(500)}" > "/out.txt" }'`,
      ];
      for (const cmd of limitCases) {
        const res = await bash.exec(cmd);
        expect(res.exitCode, cmd).toBe(126);
        assertSafeResult(res.stdout, res.stderr, 16_384);
      }

      // Deep left-leaning binary chains evaluate iteratively in O(1) JS stack frames.
      const sumRes = await bash.exec(
        `awk 'BEGIN { print ${Array(1500).fill("1").join("+")} }'`,
      );
      expect(sumRes.exitCode).toBe(0);
      expect(sumRes.stdout).toBe("1500\n");

      const orRes = await bash.exec(
        `awk 'BEGIN { print ${Array(1500).fill("0").join(" || ")} }'`,
      );
      expect(orRes.exitCode).toBe(0);
      expect(orRes.stdout).toBe("0\n");

      const andRes = await bash.exec(
        `awk 'BEGIN { print ${Array(1500).fill("1").join(" && ")} }'`,
      );
      expect(andRes.exitCode).toBe(0);
      expect(andRes.stdout).toBe("1\n");

      const protoRes = await bash.exec(
        `awk 'BEGIN { a["__proto__"] = "v"; a["constructor"] = "c"; print a["__proto__"], a["constructor"] }'`,
      );
      expect(protoRes.exitCode).toBe(0);
      expect(protoRes.stdout).toBe("v c\n");
      assertSafeResult(protoRes.stdout, protoRes.stderr, 16_384);
    });
  });

  describe("tar and gzip binary fuzzing across InMemoryFs and ReadWriteFs", () => {
    it("rejects crafted traversal, PAX, GNU longname, malformed size, and gzip bomb archives cleanly", async () => {
      const payload = Buffer.from("PWNED");
      const paxPath = makePaxRecord("path", "../../escaped.txt");
      const gnuLongName = Buffer.from("../../escaped.txt\0");
      const base256Neg = new Uint8Array([
        0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xf0,
      ]);
      const base256Huge = new Uint8Array([
        0x80, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      ]);
      const gzipBomb = gzipSync(Buffer.alloc(4 * 1024 * 1024, 0), { level: 9 });

      const archives: Array<{ name: string; data: Uint8Array; cmd: string }> = [
        {
          name: "dotdot",
          data: makeRawTar([
            {
              header: buildRawTarHeader({
                name: "../../escaped.txt",
                size: payload.length,
              }),
              data: payload,
            },
          ]),
          cmd: "tar -xf archive.tar",
        },
        {
          name: "pax-traversal",
          data: makeRawTar([
            {
              header: buildRawTarHeader({
                name: "PaxHeaders/f",
                typeflag: "x",
                size: paxPath.length,
              }),
              data: paxPath,
            },
            {
              header: buildRawTarHeader({
                name: "safe.txt",
                size: payload.length,
              }),
              data: payload,
            },
          ]),
          cmd: "tar -xf archive.tar",
        },
        {
          name: "gnu-longname-traversal",
          data: makeRawTar([
            {
              header: buildRawTarHeader({
                name: "././@LongLink",
                typeflag: "L",
                size: gnuLongName.length,
              }),
              data: gnuLongName,
            },
            {
              header: buildRawTarHeader({
                name: "safe.txt",
                size: payload.length,
              }),
              data: payload,
            },
          ]),
          cmd: "tar -xf archive.tar",
        },
        {
          name: "base256-neg",
          data: makeRawTar([
            {
              header: buildRawTarHeader({
                name: "neg.txt",
                rawSizeBytes: base256Neg,
              }),
            },
          ]),
          cmd: "tar -xf archive.tar",
        },
        {
          name: "base256-huge",
          data: makeRawTar([
            {
              header: buildRawTarHeader({
                name: "huge.txt",
                rawSizeBytes: base256Huge,
              }),
            },
          ]),
          cmd: "tar -xf archive.tar",
        },
        {
          name: "truncated",
          data: new Uint8Array(200).fill(0x41),
          cmd: "tar -xf archive.tar",
        },
        {
          name: "ustar-prefix-traversal",
          data: makeRawTar([
            {
              header: buildRawTarHeader({
                name: "escaped.txt",
                prefix: "../..",
                size: payload.length,
              }),
              data: payload,
            },
          ]),
          cmd: "tar -xf archive.tar",
        },
        {
          name: "pax-dup-path-traversal",
          data: (() => {
            const dupPax = Buffer.from(
              "14 path=ok.txt\n26 path=../../escaped.txt\n",
            );
            return makeRawTar([
              {
                header: buildRawTarHeader({
                  name: "PaxHeaders/f",
                  typeflag: "x",
                  size: dupPax.length,
                }),
                data: dupPax,
              },
              {
                header: buildRawTarHeader({
                  name: "safe.txt",
                  size: payload.length,
                }),
                data: payload,
              },
            ]);
          })(),
          cmd: "tar -xf archive.tar",
        },
        {
          name: "corrupt-bzip2",
          data: new Uint8Array([0x42, 0x5a, 0x68, 0x39, 0x31, 0xff, 0xff]),
          cmd: "tar -xjf archive.tar",
        },
        {
          name: "gzip-bomb",
          data: gzipBomb,
          cmd: "tar -xzf archive.tar",
        },
      ];

      let unhandledRejection: unknown = null;
      const onRejection = (reason: unknown): void => {
        unhandledRejection = reason;
      };
      process.on("unhandledRejection", onRejection);

      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "jb-fuzz-tar-"));
      try {
        for (const item of archives) {
          // Test on InMemoryFs
          const memFs = new InMemoryFs();
          await memFs.mkdir("/work", { recursive: true });
          await memFs.writeFile("/work/archive.tar", item.data);
          const memBash = new Bash({
            fs: memFs,
            cwd: "/work",
            executionLimits: {
              maxArchiveBytes: 256 * 1024,
              maxArchiveCompressedBytes: 256 * 1024,
              maxArchiveEntryBytes: 128 * 1024,
              maxArchiveEntries: 100,
              maxOutputSize: 65_536,
              maxStringLength: 65_536,
            },
          });
          const memRes = await memBash.exec(item.cmd);
          expect(memRes.exitCode, item.name).not.toBe(0);
          expect(await memFs.exists("/escaped.txt")).toBe(false);
          assertSafeResult(memRes.stdout, memRes.stderr, 65_536);

          // Test on ReadWriteFs
          const caseRoot = path.join(tmpBase, item.name, "root");
          const caseWork = path.join(caseRoot, "work");
          fs.mkdirSync(caseWork, { recursive: true });
          fs.writeFileSync(path.join(caseWork, "archive.tar"), item.data);
          const rwBash = new Bash({
            fs: new ReadWriteFs({ root: caseRoot, allowSymlinks: false }),
            cwd: "/work",
            executionLimits: {
              maxArchiveBytes: 256 * 1024,
              maxArchiveCompressedBytes: 256 * 1024,
              maxArchiveEntryBytes: 128 * 1024,
              maxArchiveEntries: 100,
              maxOutputSize: 65_536,
              maxStringLength: 65_536,
            },
          });
          const rwRes = await rwBash.exec(item.cmd);
          expect(rwRes.exitCode, item.name).not.toBe(0);
          expect(
            fs.existsSync(path.join(tmpBase, item.name, "escaped.txt")),
          ).toBe(false);
          expect(fs.existsSync(path.join(caseRoot, "escaped.txt"))).toBe(false);
          assertSafeResult(rwRes.stdout, rwRes.stderr, 65_536);
        }
        // Flush microtasks so any stray rejection would fire before assertion.
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(unhandledRejection).toBeNull();
      } finally {
        process.off("unhandledRejection", onRejection);
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    });

    it("preserves symlinks on tar -cf and prevents symlink traversal/overwrite on tar -xf", async () => {
      // 1. tar -cf must not dereference symlinks or loop on symlink cycles.
      const memFs = new InMemoryFs();
      await memFs.mkdir("/dir", { recursive: true });
      await memFs.writeFile("/secret.txt", "TOP_SECRET");
      await memFs.symlink("/secret.txt", "/dir/link");
      await memFs.symlink("/dir", "/dir/loop");
      const bash = new Bash({ fs: memFs, cwd: "/" });
      const createRes = await bash.exec(
        "tar -cf /out.tar dir && tar -tvf /out.tar",
      );
      expect(createRes.exitCode).toBe(0);
      expect(createRes.stdout).toContain("dir/link -> /secret.txt");
      expect(createRes.stdout).toContain("dir/loop -> /dir");

      // 2. tar -xf must not follow symlink target when extracting file over symlink,
      //    and must not traverse a pre-existing directory symlink on ReadWriteFs.
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "jb-fuzz-sym-"));
      try {
        const root = path.join(tmpBase, "root");
        const work = path.join(root, "work");
        const outside = path.join(root, "outside");
        fs.mkdirSync(work, { recursive: true });
        fs.mkdirSync(outside, { recursive: true });
        fs.symlinkSync("../outside", path.join(work, "sub"));

        const escapeTar = await createArchive([
          { name: "sub/escaped.txt", content: Buffer.from("PWNED") },
          { name: "victim.txt", content: Buffer.from("SAFE") },
          { name: "sym", isSymlink: true, linkTarget: "victim.txt" },
          { name: "sym", content: Buffer.from("OVERWRITTEN") },
        ]);
        fs.writeFileSync(path.join(work, "attack.tar"), escapeTar);

        const rwBash = new Bash({
          fs: new ReadWriteFs({ root, allowSymlinks: true }),
          cwd: "/work",
        });
        const extractRes = await rwBash.exec("tar -xf attack.tar");
        expect(extractRes.exitCode).toBe(2);
        expect(extractRes.stderr).toContain("Cannot extract through symlink");
        expect(fs.existsSync(path.join(outside, "escaped.txt"))).toBe(false);
        expect(fs.readFileSync(path.join(work, "victim.txt"), "utf8")).toBe(
          "SAFE",
        );
      } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    });

    it("bounds standalone gzip/gunzip/zcat bombs, unsigned ISIZE trailers, and symlink targets", async () => {
      const bomb = gzipSync(Buffer.alloc(4 * 1024 * 1024, 0), { level: 9 });
      const member = gzipSync(Buffer.alloc(10_000, 0x41), { level: 9 });
      const multiMember = Buffer.concat(Array(10).fill(member));
      const highBitIsize = new Uint8Array(gzipSync(Buffer.from("hello")));
      highBitIsize[highBitIsize.length - 1] = 0x90;

      const memFs = new InMemoryFs();
      await memFs.mkdir("/work", { recursive: true });
      await memFs.writeFile("/bomb.gz", bomb);
      await memFs.writeFile("/multi.gz", multiMember);
      await memFs.writeFile("/high.gz", highBitIsize);
      await memFs.writeFile("/secret.txt", "ORIGINAL");
      await memFs.writeFile("/work/foo.gz", gzipSync(Buffer.from("OVERWRITE")));
      await memFs.symlink("/secret.txt", "/work/foo");
      await memFs.writeFile("/work/bar.gz", gzipSync(Buffer.from("BROKEN")));
      await memFs.symlink("/outside_new.txt", "/work/bar");

      const bash = new Bash({
        fs: memFs,
        executionLimits: {
          maxOutputSize: 16_384,
          maxStringLength: 16_384,
        },
      });

      for (const cmd of [
        "zcat /bomb.gz",
        "gunzip -c /bomb.gz",
        "gzip -t /bomb.gz",
        "zcat /multi.gz",
      ]) {
        const res = await bash.exec(cmd);
        expect(res.exitCode, cmd).not.toBe(0);
        assertSafeResult(res.stdout, res.stderr, 16_384);
      }

      // Unsigned 32-bit ISIZE trailer must not print negative size in gzip -l.
      const listRes = await bash.exec("gzip -l /high.gz");
      expect(listRes.exitCode).toBe(0);
      expect(listRes.stdout).not.toMatch(/\s-\d+/);

      // gunzip -f must unlink symlink target instead of clobbering /secret.txt.
      const forceRes = await bash.exec("gunzip -f /work/foo.gz");
      expect(forceRes.exitCode).toBe(0);
      expect(await memFs.readFile("/secret.txt")).toBe("ORIGINAL");
      expect(await memFs.readFile("/work/foo")).toBe("OVERWRITE");

      // gunzip without -f must not follow a broken symlink to create /outside_new.txt.
      const brokenRes = await bash.exec("gunzip /work/bar.gz");
      expect(brokenRes.exitCode).toBe(1);
      expect(await memFs.exists("/outside_new.txt")).toBe(false);
    });
  });

  describe("html-to-markdown and Tier-2 text command hardening", () => {
    it("blocks html-to-markdown --hr amplification and deep HTML tag nesting", async () => {
      const bash = new Bash({
        files: {
          "/hrs.html": "<hr>".repeat(500),
          "/deep.html": `${"<div>".repeat(1500)}x${"</div>".repeat(1500)}`,
        },
        executionLimits: {
          maxStringLength: 16_384,
          maxOutputSize: 16_384,
          maxLoopIterations: 10_000,
        },
      });

      const hrRes = await bash.exec(
        `html-to-markdown --hr "${"X".repeat(2000)}" /hrs.html`,
      );
      expect(hrRes.exitCode).toBe(126);
      assertSafeResult(hrRes.stdout, hrRes.stderr, 16_384);

      const deepRes = await bash.exec("html-to-markdown /deep.html");
      expect(deepRes.exitCode).toBe(126);
      assertSafeResult(deepRes.stdout, deepRes.stderr, 16_384);
    });

    it("bounds Tier-2 formatting, numeric, and regex commands under hostile inputs", async () => {
      const rng = createRng(SEED);
      const bash = new Bash({
        files: {
          "/a": `${"1 a\n".repeat(150)}`,
          "/b": `${"1 b\n".repeat(150)}`,
        },
        executionLimits: {
          maxStringLength: 16_384,
          maxOutputSize: 16_384,
          maxLoopIterations: 3000,
        },
      });

      const cases: Array<{
        cmd: string;
        stdin?: string;
        expectNonZero?: boolean;
      }> = [
        { cmd: "tr '[a*999999999]' b", stdin: "aaa\n" },
        { cmd: "printf '%99999999s' a", expectNonZero: true },
        { cmd: "printf '%*s' 99999999 a", expectNonZero: true },
        { cmd: "printf '%.99999999f' 1.5", expectNonZero: true },
        { cmd: `date '+${"%Y".repeat(6000)}'`, expectNonZero: true },
        { cmd: "date -d '@9999999999999999999'" },
        { cmd: "expand -t 999999999", stdin: "\t\n", expectNonZero: true },
        {
          cmd: "unexpand -a -t 999999999",
          stdin: "        a\n",
          expectNonZero: true,
        },
        { cmd: "fold -w 0", stdin: "hello\n", expectNonZero: true },
        { cmd: "split -a 100000 -l 1", stdin: "a\nb\n", expectNonZero: true },
        { cmd: "seq 1 999999999", expectNonZero: true },
        { cmd: `seq -s "${"X".repeat(5000)}" 1 20`, expectNonZero: true },
        { cmd: `expr "${"a".repeat(28)}!" : '\\(a\\+\\)\\+$'` },
        { cmd: "join /a /b", expectNonZero: true },
        {
          cmd: "column -t",
          stdin: `${"a".repeat(2000)} b\n${"c d\n".repeat(40)}`,
          expectNonZero: true,
        },
        { cmd: "sort -V", stdin: "1.0.1\n1.0.10\n__proto__\nconstructor\n" },
        { cmd: "od -w0", stdin: "hello" },
        { cmd: "strings -n 0", stdin: "hello\n" },
        { cmd: "base64 -d", stdin: "!!!@@@###".repeat(100) },
        { cmd: "grep -E '(a+)+$'", stdin: `${"a".repeat(28)}!\n` },
      ];

      for (const tc of cases) {
        const res = await bash.exec(
          tc.cmd,
          tc.stdin !== undefined ? { stdin: tc.stdin } : undefined,
        );
        if (tc.expectNonZero) {
          expect(res.exitCode, tc.cmd).not.toBe(0);
        }
        assertSafeResult(res.stdout, res.stderr, 16_384);
      }

      // Seeded randomized sed/awk mutation fuzzing within CI time budget.
      const sedOps = [
        "s/a/b/g",
        "s/a/&&/",
        "y/abc/xyz/",
        "p",
        "h",
        "H",
        "g",
        "G",
        "x",
        "d",
      ] as const;
      const iterations = 40 * SCALE;
      const t0 = performance.now();
      for (let i = 0; i < iterations; i++) {
        const prog = Array.from({ length: rng.int(1, 3) }, () =>
          rng.pick(sedOps),
        ).join("; ");
        const res = await bash.exec(`sed '${prog}'`, {
          stdin: "abc\naaa\n__proto__\n",
        });
        assertSafeResult(res.stdout, res.stderr, 16_384);
      }
      expect(performance.now() - t0).toBeLessThan(2000 * SCALE);
    });

    it(
      "fuzzes multi-stage chained data pipelines under defenseInDepth and bounds fold/comm eagerly",
      { timeout: 10_000 },
      async () => {
        const rng = createRng(SEED ^ 0x8888cafe);
        const memFs = new InMemoryFs();
        await memFs.writeFile(
          "/proto.yaml",
          "__proto__:\n  polluted: true\nconstructor:\n  prototype: 1\nitems:\n  - a: 1\n    b: 'hi\\r\\nlo'\n  - a: 2\n    b: 'foo'\n",
        );
        await memFs.writeFile(
          "/proto.json",
          '[{"__proto__":1,"constructor":2,"a":10,"b":"x\\uD800y"},{"a":20,"b":"z\\u0000w"}]',
        );
        await memFs.writeFile(
          "/dup.csv",
          "constructor,__proto__,a,a,b\n1,2,10,20,hello\n3,4,30,40,world\n",
        );
        await memFs.writeFile(
          "/bin.dat",
          new Uint8Array([0x00, 0xff, 0x41, 0x0a, 0x42, 0x00, 0x0d, 0x0a]),
        );
        await memFs.writeFile("/a.txt", "a 1\nb 2\nc 3\n");
        await memFs.writeFile("/b.txt", "a X\nb Y\nd Z\n");
        await memFs.writeFile("/l.txt", `${"a".repeat(100)}\n`.repeat(100));
        await memFs.writeFile(
          "/u.txt",
          `${Array.from({ length: 2500 }, (_, i) => String(i)).join("\n")}\n`,
        );
        await memFs.writeFile(
          "/ca.txt",
          `${Array.from({ length: 500 }, (_, i) => `a${String(i).padStart(4, "0")}_${"x".repeat(20)}`).join("\n")}\n`,
        );
        await memFs.writeFile(
          "/cb.txt",
          `${Array.from({ length: 500 }, (_, i) => `b${String(i).padStart(4, "0")}_${"y".repeat(20)}`).join("\n")}\n`,
        );

        const bash = new Bash({
          fs: memFs,
          defenseInDepth: true,
          executionLimits: {
            maxOutputSize: 16_384,
            maxStringLength: 65_536,
            maxArrayElements: 1000,
            maxQueryElements: 1000,
            maxLoopIterations: 500,
            maxCommandCount: 100,
            maxJqIterations: 2000,
          },
        });

        // fold and comm must fail eagerly on maxOutputSize inside the command.
        const foldRes = await bash.exec("cat /l.txt | fold -w 1");
        expect(foldRes.exitCode).toBe(126);
        expect(foldRes.stderr).toContain("fold:");
        assertSafeResult(foldRes.stdout, foldRes.stderr, 16_384);

        const commRes = await bash.exec("comm /ca.txt /cb.txt");
        expect(commRes.exitCode).toBe(126);
        expect(commRes.stderr).toContain("comm:");
        assertSafeResult(commRes.stdout, commRes.stderr, 16_384);

        const revRes = await bash.exec("rev /l.txt /l.txt /l.txt");
        expect(revRes.exitCode).toBe(126);
        expect(revRes.stderr).toContain("rev:");
        assertSafeResult(revRes.stdout, revRes.stderr, 16_384);

        const unexpRes = await bash.exec("unexpand -a /l.txt /l.txt /l.txt");
        expect(unexpRes.exitCode).toBe(126);
        expect(unexpRes.stderr).toContain("unexpand:");
        assertSafeResult(unexpRes.stdout, unexpRes.stderr, 16_384);

        const uniqRes = await bash.exec("uniq -c /u.txt");
        expect(uniqRes.exitCode).toBe(126);
        expect(uniqRes.stderr).toContain("uniq:");
        assertSafeResult(uniqRes.stdout, uniqRes.stderr, 16_384);

        // Mid-pipeline ExecutionLimitError with pipefail propagates exit 126.
        const pipeFailRes = await bash.exec(
          `set -o pipefail; jq -n 'reduce range(22) as $i ([1]; [., .])' | cat | wc -l`,
        );
        expect(pipeFailRes.exitCode).toBe(126);
        assertSafeResult(pipeFailRes.stdout, pipeFailRes.stderr, 16_384);

        // Cross-format chains + process/command substitutions
        const chains = [
          `yq -p yaml -o json '.items' /proto.yaml | jq -c '.[]' | yq -p json -o yaml '.' | rg 'a:'`,
          `yq -p json -o csv '.' /proto.json | xan select 0,1 | xan fmt | awk '{print NR, $0}' | sed 's/a/A/g'`,
          `cat /bin.dat | strings -n 1 | base64 | base64 -d | od -tx1 | head -n 5`,
          `join <(sort /a.txt) <(sort /b.txt) | column -t | diff -u /a.txt -`,
          `xan groupby constructor 'sum(a) as s' /dup.csv | xan to json | jq '.[]'`,
          `x=$(cat /proto.json | jq -r '.[0].b | @uri'); echo "$x" | wc -c`,
        ];
        for (const cmd of chains) {
          const res = await bash.exec(cmd);
          assertSafeResult(res.stdout, res.stderr, 16_384);
        }

        // Seeded randomized 2-to-4 stage pipelines
        const sources = [
          "cat /proto.yaml",
          "cat /proto.json",
          "cat /dup.csv",
          "cat /bin.dat",
          "seq 1 20",
        ] as const;
        const stages = [
          "jq -c '.'",
          "yq -p yaml -o json '.'",
          "xan count",
          "awk '{print NR, $1}'",
          "sed 's/a/A/g'",
          "sort -u",
          "uniq -c",
          "cut -c 1-20",
          "tr 'a-z' 'A-Z'",
          "rev",
          "tac",
          "fold -w 12",
          "nl -w 4",
          "expand -t 4",
          "column -t",
          "grep -n '1'",
          "rg -n 'a'",
          "od -tx1",
          "base64",
          "comm /a.txt -",
          "diff -u /a.txt -",
        ] as const;

        const iterations = 35 * SCALE;
        const t0 = performance.now();
        for (let i = 0; i < iterations; i++) {
          const count = rng.int(2, 4);
          const parts: string[] = [rng.pick(sources)];
          for (let s = 1; s < count; s++) parts.push(rng.pick(stages));
          const cmd =
            (i % 3 === 0 ? "set -o pipefail; " : "") + parts.join(" | ");
          const res = await bash.exec(cmd);
          assertSafeResult(res.stdout, res.stderr, 16_384);
        }
        expect(performance.now() - t0).toBeLessThan(2000 * SCALE);
      },
    );

    it("bounds history and alias output against hostile BASH_HISTORY and BASH_ALIAS_* env vars", async () => {
      const fakeHistory = new Bash({
        defenseInDepth: true,
        executionLimits: { maxOutputSize: 1024, maxStringLength: 16_384 },
      });
      const fakeRes = await fakeHistory.exec(
        `BASH_HISTORY='{"length":100000000}' history`,
      );
      expect(fakeRes.exitCode).toBe(0);
      expect(fakeRes.stdout).toBe("");

      const hugeAliases: Record<string, string> = {};
      for (let i = 0; i < 60; i++) {
        hugeAliases[`BASH_ALIAS_k${i}`] = "a".repeat(40);
      }
      const aliasBash = new Bash({
        defenseInDepth: true,
        env: hugeAliases,
        executionLimits: { maxOutputSize: 512, maxStringLength: 16_384 },
      });
      const aliasRes = await aliasBash.exec("alias");
      expect(aliasRes.exitCode).toBe(126);
      expect(aliasRes.stderr).toContain("alias:");
    });
  });
});
