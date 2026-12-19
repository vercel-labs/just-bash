import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { createArchive, parseArchive } from "../commands/tar/archive.js";
import { InMemoryFs } from "./in-memory-fs/in-memory-fs.js";
import type { IFileSystem } from "./interface.js";
import { MountableFs } from "./mountable-fs/mountable-fs.js";
import { OverlayFs } from "./overlay-fs/overlay-fs.js";
import { ReadWriteFs } from "./read-write-fs/read-write-fs.js";

const PROTO_KEYS: readonly string[] = [
  "constructor",
  "prototype",
  "__proto__",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
];

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function assertNoProtoLeakOrPollution(text: string, context: string): void {
  expect(text, `${context}: [native code] leak`).not.toContain("[native code]");
  expect(text, `${context}: [Function leak`).not.toContain("[Function");
  expect(text, `${context}: Object ctor leak`).not.toContain(
    "function Object()",
  );
  expect(text, `${context}: toString leak`).not.toContain(
    "function toString()",
  );
  expect(Object.keys(Object.prototype), `${context}: Object.prototype`).toEqual(
    [],
  );
  expect(
    Object.keys(Function.prototype),
    `${context}: Function.prototype`,
  ).toEqual([]);
  expect(Object.keys(Array.prototype), `${context}: Array.prototype`).toEqual(
    [],
  );
}

function buildPaxTar(
  typeflag: "x" | "g",
  kv: ReadonlyArray<readonly [string, string]>,
): Uint8Array {
  let pax = "";
  for (const [k, v] of kv) {
    const tail = ` ${k}=${v}\n`;
    let len = tail.length + 1;
    while (String(len).length + tail.length !== len) {
      len = String(len).length + tail.length;
    }
    pax += `${len}${tail}`;
  }
  const paxBuf = Buffer.from(pax, "utf8");
  const makeHeader = (name: string, tf: string, size: number): Buffer => {
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, 100, "utf8");
    hdr.write("0000644\0", 100, 8, "ascii");
    hdr.write("0000000\0", 108, 8, "ascii");
    hdr.write("0000000\0", 116, 8, "ascii");
    hdr.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    hdr.write("00000000000\0", 136, 12, "ascii");
    hdr.write("        ", 148, 8, "ascii");
    hdr.write(tf, 156, 1, "ascii");
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    return hdr;
  };
  const pad512 = (buf: Buffer): Buffer => {
    const rem = buf.length % 512;
    return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
  };
  const body = Buffer.from("pax-body\n", "utf8");
  return Buffer.concat([
    makeHeader("PaxHeaders/f", typeflag, paxBuf.length),
    pad512(paxBuf),
    makeHeader("pax_file.txt", "0", body.length),
    pad512(body),
    Buffer.alloc(1024, 0),
  ]);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Structured Fuzzing: Prototype-Chain & constructor Isolation (FS + File/Archive/Text Commands)", () => {
  describe("Generator 1: src/fs/ Backends & initialFiles Prototype-Key Isolation", () => {
    it("isolates prototype keys in JSON.parse initialFiles, Bash({ files }), and all 4 FS backends", async () => {
      const hostileJson = JSON.parse(
        '{"__proto__":"proto_v","constructor":"ctor_v","prototype":"pt_v","toString":"ts_v","valueOf":"vo_v","/constructor":"root_ctor","/__proto__":"root_proto","/hasOwnProperty/a":"hop_v"}',
      ) as Record<string, string>;

      const mem = new InMemoryFs(hostileJson);
      expect(await mem.readFile("/constructor")).toBe("root_ctor");
      expect(await mem.readFile("/__proto__")).toBe("root_proto");
      expect(await mem.readFile("/prototype")).toBe("pt_v");
      expect(await mem.readFile("/toString")).toBe("ts_v");
      expect(await mem.readFile("/hasOwnProperty/a")).toBe("hop_v");
      assertNoProtoLeakOrPollution("", "InMemoryFs(JSON.parse)");

      const bashInit = new Bash({ files: hostileJson });
      const initRes = await bashInit.exec(
        "cat /constructor /__proto__ /toString /hasOwnProperty/a",
      );
      expect(initRes.exitCode).toBe(0);
      assertNoProtoLeakOrPollution(
        initRes.stdout + initRes.stderr,
        "Bash({ files: hostile })",
      );

      // Inherited `content` property must not satisfy isFileInit
      const inheritedProto = Object.assign(
        Object.create(null) as Record<string, unknown>,
        { content: "inherited" },
      );
      const nonOwnInit = Object.create(inheritedProto) as Record<
        string,
        unknown
      >;
      expect(
        () => new InMemoryFs({ "/bad": nonOwnInit as unknown as string }),
      ).toThrow();

      // All 4 backends with paths named after all 10 PROTO_KEYS
      const tmp = makeTempDir("jb-proto-fs-");
      const rwDir = nodePath.join(tmp, "rw");
      const ovDir = nodePath.join(tmp, "ov");
      fs.mkdirSync(rwDir, { recursive: true });
      fs.mkdirSync(ovDir, { recursive: true });

      const backends: ReadonlyArray<{
        readonly name: string;
        readonly fs: IFileSystem;
        readonly prefix: string;
      }> = [
        { name: "InMemoryFs", fs: new InMemoryFs(), prefix: "" },
        {
          name: "ReadWriteFs",
          fs: new ReadWriteFs({ root: rwDir, allowSymlinks: true }),
          prefix: "",
        },
        {
          name: "OverlayFs",
          fs: new OverlayFs({
            root: ovDir,
            mountPoint: "/",
            allowSymlinks: true,
          }),
          prefix: "",
        },
        {
          name: "MountableFs",
          fs: new MountableFs({
            base: new InMemoryFs(),
            mounts: [
              { mountPoint: "/constructor", filesystem: new InMemoryFs() },
            ],
          }),
          prefix: "/constructor",
        },
      ];

      for (const b of backends) {
        for (const key of PROTO_KEYS) {
          const p = `${b.prefix}/${key}`;
          await b.fs.writeFile(p, `v:${key}`);
          expect(await b.fs.readFile(p)).toBe(`v:${key}`);
          expect((await b.fs.stat(p)).isFile).toBe(true);
          expect((await b.fs.lstat(p)).isFile).toBe(true);
          expect(await b.fs.realpath(p)).toBe(p);
          await b.fs.cp(p, `${p}_cp`);
          await b.fs.mv(`${p}_cp`, `${p}_mv`);
          await b.fs.rm(`${p}_mv`);
          await b.fs.symlink(key, `${p}_sym`);
          expect(await b.fs.readlink(`${p}_sym`)).toBe(key);
          await b.fs.rm(`${p}_sym`);
        }
        const dir = b.prefix || "/";
        const names = await b.fs.readdir(dir);
        const dirents = await b.fs.readdirWithFileTypes?.(dir);
        expect(dirents?.map((e) => e.name)).toEqual(names);
        assertNoProtoLeakOrPollution(
          JSON.stringify({ names, dirents, all: b.fs.getAllPaths() }),
          b.name,
        );
      }
    });
  });

  describe("Generator 2: Archive, HTML, & File/Text Commands Prototype-Key Matrix", () => {
    it("prevents constructor/prototype leaks and pollution across tar PAX, html-to-markdown, printf, tr, file, date, and core commands", async () => {
      const start = performance.now();

      // 1. tar PAX extended headers ('x' and 'g') with all prototype keys + SCHILY.xattr.*
      const paxKv: Array<[string, string]> = [
        ...PROTO_KEYS.map((k): [string, string] => [k, "polluted_val"]),
        ["SCHILY.xattr.constructor", "1"],
        ["SCHILY.xattr.__proto__", "1"],
        ["SCHILY.xattr.prototype", "1"],
      ];
      for (const tf of ["x", "g"] as const) {
        const tarBytes = buildPaxTar(tf, paxKv);
        const parsed = await parseArchive(tarBytes);
        expect(parsed.error).toBeUndefined();
        expect(parsed.entries.length).toBe(1);
        assertNoProtoLeakOrPollution(
          JSON.stringify(parsed),
          `tar parseArchive(${tf})`,
        );
      }
      const protoTar = await createArchive([
        {
          name: "constructor",
          content: Buffer.from("c"),
          mode: 0o644,
          mtime: new Date(),
        },
        {
          name: "__proto__",
          content: Buffer.from("p"),
          mode: 0o644,
          mtime: new Date(),
        },
      ]);

      const mem = new InMemoryFs({
        "/in.txt":
          "constructor\n__proto__\nprototype\ntoString\nvalueOf\nhasOwnProperty\n",
        "/in2.txt": "constructor 1\n__proto__ 2\ntoString 3\n",
        "/constructor": "ctor content\n",
        "/__proto__": "proto content\n",
        "/file.constructor": "ext\n",
        "/file.__proto__": "ext\n",
        "/proto.html": `<html><body>${PROTO_KEYS.map((k) => `<${k} ${k}="1" id="${k}">&${k}; ${k}</${k}>`).join("")}<form name="constructor"><input name="__proto__"></form></body></html>`,
      });
      await mem.writeFile("/pax.tar", buildPaxTar("x", paxKv));
      await mem.writeFile("/proto.tar", protoTar);

      const bash = new Bash({ fs: mem, cwd: "/" });

      // 2. printf must reject sprintf-js named placeholders and non-POSIX JS extensions (%T/%j/%t/%v)
      for (const fmt of [
        "%(constructor)s",
        "%(constructor.constructor)s",
        "%(__proto__)s",
        "%(toString)s",
        "%T",
        "%j",
        "%t",
        "%v",
      ]) {
        const res = await bash.exec(`printf ${JSON.stringify(fmt)} hello`);
        expect(res.exitCode, `printf ${fmt}`).toBe(1);
        assertNoProtoLeakOrPollution(res.stdout + res.stderr, `printf ${fmt}`);
      }

      // 3. Batched command sweep across tar, html-to-markdown, tr, file, date, stat, od, chmod, find, etc.
      const batches: readonly string[] = [
        [
          "tar -tvf /pax.tar",
          "mkdir -p /pax_out && tar -xf /pax.tar -C /pax_out",
          "tar -tvf /proto.tar",
          "html-to-markdown /proto.html",
          "file /file.constructor /file.__proto__ /constructor /__proto__",
        ].join("; "),
        PROTO_KEYS.map((k) => `echo abc | tr '[:${k}:]' 'X'`).join("; "),
        [
          "date -d constructor",
          "date '+%constructor'",
          "TZ=constructor date",
          "printf '%(constructor)T' 0",
          "stat -c '%n %F %a %A %s' /constructor /__proto__",
          "od -t constructor /constructor",
          "chmod constructor /constructor",
          "find / -maxdepth 1 -name constructor -o -name __proto__",
          "find / -constructor",
        ].join("; "),
        [
          "ls -la /constructor /__proto__",
          "sort /in.txt | uniq -c",
          "comm /in.txt /in.txt",
          "join /in2.txt /in2.txt",
          "cut -d' ' -f1 /in2.txt",
          "paste /in.txt /in2.txt",
          "diff /in.txt /in.txt",
          "wc -lwc /constructor /__proto__",
          "expand /in.txt",
          "column -t /in2.txt",
          "nl /in.txt",
          "base64 /constructor | base64 -d",
          "md5sum /constructor /__proto__",
          "sha256sum /constructor /__proto__",
          "expr length constructor",
          "env constructor=1 toString=2 printenv constructor toString",
          "timeout -s constructor 1 true",
        ].join("; "),
        // --constructor / --__proto__ / --toString flags across option-parsing commands
        [
          "sort --constructor /in.txt",
          "uniq --__proto__ /in.txt",
          "ls --toString /",
          "stat --constructor /constructor",
          "tr --__proto__ a b",
          "cut --prototype /in.txt",
          "tar --constructor",
          "gzip --__proto__",
          "html-to-markdown --constructor /proto.html",
        ].join("; "),
      ];

      for (const batch of batches) {
        const res = await bash.exec(batch);
        assertNoProtoLeakOrPollution(res.stdout, `batch stdout`);
        assertNoProtoLeakOrPollution(res.stderr, `batch stderr`);
      }

      expect(performance.now() - start).toBeLessThan(10_000);
    });
  });
});
