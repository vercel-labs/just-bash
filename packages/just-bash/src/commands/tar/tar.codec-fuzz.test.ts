import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { createRng, FUZZ_SCALE, FUZZ_SEED } from "../../fs/fuzz-fs-helpers.js";
import { InMemoryFs } from "../../fs/in-memory-fs/in-memory-fs.js";
import type { IFileSystem } from "../../fs/interface.js";
import { ReadWriteFs } from "../../fs/read-write-fs/read-write-fs.js";
import { ExecutionAbortedError } from "../../interpreter/errors.js";
import {
  createArchive,
  createBzip2CompressedArchive,
  createCompressedArchive,
  parseArchive,
  parseBzip2CompressedArchive,
  parseCompressedArchive,
  parseZstdCompressedArchive,
} from "./archive.js";
import { bzip2Compress } from "./bzip2-compress.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function mutateBytes(
  src: Uint8Array,
  rng: ReturnType<typeof createRng>,
): Uint8Array {
  const out = new Uint8Array(src);
  const mode = rng.int(0, 4);
  if (mode === 0 && out.length > 0) {
    const flips = rng.int(1, 5);
    for (let i = 0; i < flips; i++) {
      out[rng.int(0, out.length - 1)] ^= 1 << rng.int(0, 7);
    }
    return out;
  }
  if (mode === 1 && out.length > 4) {
    return out.subarray(0, rng.int(1, out.length - 1));
  }
  if (mode === 2 && out.length > 0) {
    const start = rng.int(0, out.length - 1);
    const len = Math.min(rng.int(1, 16), out.length - start);
    out.fill(rng.pick([0x00, 0xff, 0x80, 0x37]), start, start + len);
    return out;
  }
  if (mode === 3 && out.length >= 16) {
    out[rng.int(0, Math.min(160, out.length - 1))] = rng.int(0, 255);
    return out;
  }
  const rand = new Uint8Array(rng.int(0, 256));
  for (let i = 0; i < rand.length; i++) rand[i] = rng.int(0, 255);
  return rand;
}

function makeRawTarHeader(
  name: string,
  typeflag: string,
  size: number,
  linkname = "",
  rawSizeField?: string,
): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
  h.write("0000644\0", 100, 8, "ascii");
  h.write("0000000\0", 108, 8, "ascii");
  h.write("0000000\0", 116, 8, "ascii");
  if (rawSizeField !== undefined) {
    h.write(rawSizeField, 124, 12, "ascii");
  } else {
    h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  }
  h.write("00000000000\0", 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii");
  h.write(typeflag, 156, 1, "ascii");
  if (linkname) {
    h.write(linkname, 157, Math.min(100, Buffer.byteLength(linkname)), "utf8");
  }
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return h;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Structured Fuzzing: Binary Archive Codecs, html-to-markdown, & Fatal-Error Hygiene", () => {
  it(
    "rejects gzip, bzip2, and zstd frame-header bombs and survives seeded binary codec mutations",
    { timeout: 15_000 * FUZZ_SCALE },
    async () => {
      const rng = createRng(FUZZ_SEED ^ 0x7777a001);
      const limits = {
        maxArchiveSize: 16_384,
        maxCompressedSize: 32_768,
        maxEntries: 64,
        maxEntrySize: 8_192,
      };

      // 1. Decompression bombs: gzip (256KB zeros), bzip2 (256KB zeros), and zstd frame header declaring 100MB!
      const zeros = Buffer.alloc(256 * 1024, 0);
      const gzBomb = gzipSync(zeros);
      const bz2Bomb = await bzip2Compress(zeros, 9, 512 * 1024, 65_536);

      const gzRes = await parseCompressedArchive(gzBomb, limits);
      expect(gzRes.entries).toEqual([]);
      expect(gzRes.error).toBeDefined();

      const bz2Res = await parseBzip2CompressedArchive(bz2Bomb, limits);
      expect(bz2Res.entries).toEqual([]);
      expect(bz2Res.error).toContain("Decompressed archive too large");

      // RFC 8878 zstd frame with fcsFlag=2 (4-byte FCS), singleSegment=1 -> declared size 100,000,000 bytes
      const zstdBombHeader = new Uint8Array(10);
      zstdBombHeader.set([0x28, 0xb5, 0x2f, 0xfd, 0xa0], 0);
      new DataView(zstdBombHeader.buffer).setUint32(5, 100_000_000, true);
      const zstRes = await parseZstdCompressedArchive(zstdBombHeader, limits);
      expect(zstRes.entries).toEqual([]);
      expect(zstRes.error).toContain("Decompressed archive too large");

      // 2. Hostile tar structures + extraction containment on ReadWriteFs
      const tmp = makeTempDir("jb-c7-tar-");
      const sandbox = nodePath.join(tmp, "sandbox");
      const outside = nodePath.join(tmp, "outside");
      fs.mkdirSync(sandbox, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });

      const hostileTars: ReadonlyArray<readonly [string, Uint8Array]> = [
        [
          "huge_octal",
          Buffer.concat([
            makeRawTarHeader("a.txt", "0", 0, "", "77777777777\0"),
            Buffer.alloc(1024),
          ]),
        ],
        [
          "neg_size",
          Buffer.concat([
            makeRawTarHeader("a.txt", "0", 0, "", "-0000000001\0"),
            Buffer.alloc(1024),
          ]),
        ],
        [
          "sym_dir_nested",
          Buffer.concat([
            makeRawTarHeader("linkdir", "2", 0, "../outside"),
            makeRawTarHeader("linkdir/pwn.txt", "0", 3),
            Buffer.concat([Buffer.from("PWN"), Buffer.alloc(509)]),
            Buffer.alloc(1024),
          ]),
        ],
        [
          "nul_win",
          Buffer.concat([
            makeRawTarHeader("ok\x00evil.txt", "0", 1),
            Buffer.concat([Buffer.from("x"), Buffer.alloc(511)]),
            makeRawTarHeader("..\\..\\outside\\win.txt", "0", 1),
            Buffer.concat([Buffer.from("x"), Buffer.alloc(511)]),
            Buffer.alloc(1024),
          ]),
        ],
      ];
      const rw = new ReadWriteFs({ root: sandbox, allowSymlinks: true });
      const bash = new Bash({ fs: rw, cwd: "/" });
      for (const [label, bytes] of hostileTars) {
        await parseArchive(bytes, limits);
        await rw.writeFile(`/${label}.tar`, bytes);
        await bash.exec(
          `mkdir -p /out_${label} && tar -xf /${label}.tar -C /out_${label}`,
        );
        expect(fs.readdirSync(outside), label).toEqual([]);
      }

      // 3. Seeded binary mutations across tar, gzip, and bzip2
      const baseTar = await createArchive([
        { name: "a.txt", content: Buffer.from("hello\n"), mode: 0o644 },
      ]);
      const baseGz = await createCompressedArchive([
        { name: "a.txt", content: Buffer.from("hello\n"), mode: 0o644 },
      ]);
      const baseBz2 = await createBzip2CompressedArchive([
        { name: "a.txt", content: Buffer.from("hello\n"), mode: 0o644 },
      ]);

      const count = 150 * FUZZ_SCALE;
      for (let i = 0; i < count; i++) {
        await parseArchive(mutateBytes(baseTar, rng), limits);
        await parseCompressedArchive(mutateBytes(baseGz, rng), limits);
        await parseBzip2CompressedArchive(mutateBytes(baseBz2, rng), limits);
      }
    },
  );

  it(
    "bounds html-to-markdown across deep nesting, unclosed tags, entity bombs, and seeded HTML mutations",
    { timeout: 15_000 * FUZZ_SCALE },
    async () => {
      const rng = createRng(FUZZ_SEED ^ 0x7777b002);
      const bash = new Bash({
        fs: new InMemoryFs(),
        cwd: "/",
        executionLimits: {
          maxLoopIterations: 2000,
          maxOutputSize: 65_536,
          maxInputBytes: 65_536,
        },
      });

      const stressInputs: readonly string[] = [
        `${"<div>".repeat(600)}x${"</div>".repeat(600)}`,
        `${"<blockquote>".repeat(600)}x`,
        `${"<table><tr><td>".repeat(250)}x${"</td></tr></table>".repeat(250)}`,
        "<script><div>".repeat(250),
        `${"<!-- ".repeat(400)}hello`,
        "&amp;".repeat(4000),
        `<a href="${"x".repeat(16_000)}">link</a>`,
        "<hr>".repeat(1200),
      ];
      for (const html of stressInputs) {
        const res = await bash.exec("html-to-markdown", { stdin: html });
        expect(res.stdout.length).toBeLessThanOrEqual(65_536);
      }

      const tags = [
        "div",
        "p",
        "a",
        "ul",
        "li",
        "table",
        "tr",
        "td",
        "blockquote",
        "pre",
        "code",
        "h1",
        "strong",
        "img",
        "hr",
        "script",
        "style",
        "svg",
        "math",
      ];
      const weirds = [
        "<!--",
        "-->",
        "<![CDATA[",
        "]]>",
        "&amp;",
        "&#99999999;",
        "\ud800",
        "\udfff",
        "\0",
        "/>",
        "</",
      ];
      const iters = 150 * FUZZ_SCALE;
      for (let i = 0; i < iters; i++) {
        const parts: string[] = [];
        const len = rng.int(1, 16);
        for (let j = 0; j < len; j++) {
          const kind = rng.int(0, 3);
          if (kind === 0) parts.push(`<${rng.pick(tags)} href="u">`);
          else if (kind === 1) parts.push(`</${rng.pick(tags)}>`);
          else if (kind === 2) parts.push(rng.pick(weirds));
          else parts.push("txt");
        }
        await bash.exec("html-to-markdown", { stdin: parts.join("") });
      }
    },
  );

  it(
    "propagates fatal ExecutionAbortedError through tar/archive and gzip catch blocks",
    { timeout: 10_000 },
    async () => {
      // parseArchive throws signal.reason (ExecutionAbortedError), while CodecBudget reports aborted error
      const ac = new AbortController();
      ac.abort(new ExecutionAbortedError("aborted codec"));

      const rawTar = await createArchive([
        { name: "f.txt", content: Buffer.from("hi"), mode: 0o644 },
      ]);
      await expect(parseArchive(rawTar, { signal: ac.signal })).rejects.toThrow(
        ExecutionAbortedError,
      );

      const gz = await createCompressedArchive([
        { name: "f.txt", content: Buffer.from("hi"), mode: 0o644 },
      ]);
      const gzAborted = await parseCompressedArchive(gz, { signal: ac.signal });
      expect(gzAborted.entries).toEqual([]);
      expect(gzAborted.error).toContain("operation aborted");

      // tar & gzip commands must propagate ExecutionAbortedError thrown by underlying FS
      const base = new InMemoryFs();
      const abortingFs: IFileSystem = {
        readFile: async () => {
          throw new ExecutionAbortedError("aborted readFile");
        },
        readFileBuffer: async () => {
          throw new ExecutionAbortedError("aborted readFileBuffer");
        },
        writeFile: async () => {
          throw new ExecutionAbortedError("aborted writeFile");
        },
        appendFile: base.appendFile.bind(base),
        exists: base.exists.bind(base),
        stat: async () => {
          throw new ExecutionAbortedError("aborted stat");
        },
        lstat: async () => {
          throw new ExecutionAbortedError("aborted lstat");
        },
        mkdir: base.mkdir.bind(base),
        readdir: base.readdir.bind(base),
        rm: base.rm.bind(base),
        cp: base.cp.bind(base),
        mv: base.mv.bind(base),
        resolvePath: base.resolvePath.bind(base),
        getAllPaths: base.getAllPaths.bind(base),
        chmod: base.chmod.bind(base),
        symlink: base.symlink.bind(base),
        link: base.link.bind(base),
        readlink: base.readlink.bind(base),
        realpath: base.realpath.bind(base),
        utimes: base.utimes.bind(base),
      };
      const bash = new Bash({ fs: abortingFs, cwd: "/" });
      const tarRes = await bash.exec("tar -xf /a.tar");
      expect(tarRes.exitCode).toBe(124);
      const gzRes = await bash.exec("gzip /a.txt");
      expect(gzRes.exitCode).toBe(124);
    },
  );
});
