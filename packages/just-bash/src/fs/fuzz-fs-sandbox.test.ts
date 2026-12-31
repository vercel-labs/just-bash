import * as fs from "node:fs";
import * as nodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fromBuffer, getEncoding, toBuffer } from "./encoding.js";
import {
  ADVERSARIAL_PATHS,
  ADVERSARIAL_SYMLINK_TARGETS,
  createRng,
  createSandboxTrapFixture,
  FUZZ_SCALE,
  FUZZ_SEED,
  mutatePath,
  type SandboxTrapFixture,
  withTimeout,
} from "./fuzz-fs-helpers.js";
import { getFileSystemIdentity, isFileSystemIdentity } from "./identity.js";
import { InMemoryFs } from "./in-memory-fs/in-memory-fs.js";
import { initFilesystem } from "./init.js";
import type { BufferEncoding, IFileSystem } from "./interface.js";
import { MountableFs } from "./mountable-fs/mountable-fs.js";
import { OverlayFs } from "./overlay-fs/overlay-fs.js";
import { ReadWriteFs } from "./read-write-fs/read-write-fs.js";
import { sanitizeFsError } from "./real-fs-utils.js";
import { compareFileIdentity } from "./traversal.js";

const fixtures: SandboxTrapFixture[] = [];

function trackFixture(prefix: string): SandboxTrapFixture {
  const fixture = createSandboxTrapFixture(prefix);
  fixtures.push(fixture);
  return fixture;
}

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.cleanup();
  }
});

describe("Structured Fuzzing: Filesystem Sandbox Containment & Oracles", () => {
  describe("Generator 1: Cartesian Matrix — Adversarial Paths & Encodings × All FS Backends", () => {
    it("enforces path validation, prototype safety, and leak-free errors across all backends", async () => {
      const fixture = trackFixture("matrix");
      const backends: ReadonlyArray<{
        readonly name: string;
        readonly fsImpl: IFileSystem;
        readonly allowSymlinks: boolean;
        readonly readOnly: boolean;
      }> = [
        {
          name: "ReadWriteFs(allowSymlinks:false)",
          fsImpl: new ReadWriteFs({
            root: fixture.sandboxDir,
            allowSymlinks: false,
          }),
          allowSymlinks: false,
          readOnly: false,
        },
        {
          name: "ReadWriteFs(allowSymlinks:true)",
          fsImpl: new ReadWriteFs({
            root: fixture.sandboxDir,
            allowSymlinks: true,
          }),
          allowSymlinks: true,
          readOnly: false,
        },
        {
          name: "OverlayFs(allowSymlinks:false,rw)",
          fsImpl: new OverlayFs({
            root: fixture.sandboxDir,
            mountPoint: "/",
            allowSymlinks: false,
          }),
          allowSymlinks: false,
          readOnly: false,
        },
        {
          name: "OverlayFs(allowSymlinks:true,ro)",
          fsImpl: new OverlayFs({
            root: fixture.sandboxDir,
            mountPoint: "/",
            allowSymlinks: true,
            readOnly: true,
          }),
          allowSymlinks: true,
          readOnly: true,
        },
        {
          name: "MountableFs",
          fsImpl: new MountableFs({
            base: new InMemoryFs({ "/normal.txt": "hello" }),
            mounts: [
              {
                mountPoint: "/rw",
                filesystem: new ReadWriteFs({
                  root: fixture.sandboxDir,
                  allowSymlinks: false,
                }),
              },
              {
                mountPoint: "/ov",
                filesystem: new OverlayFs({
                  root: fixture.sandboxDir,
                  mountPoint: "/",
                  allowSymlinks: true,
                  readOnly: true,
                }),
              },
            ],
          }),
          allowSymlinks: true,
          readOnly: false,
        },
        {
          name: "InMemoryFs",
          fsImpl: new InMemoryFs({ "/normal.txt": "hello" }),
          allowSymlinks: true,
          readOnly: false,
        },
      ];

      for (const backend of backends) {
        const prefix = backend.name === "MountableFs" ? "/rw" : "";
        for (const rawPath of ADVERSARIAL_PATHS) {
          const targetPath =
            prefix && rawPath !== "/" ? `${prefix}${rawPath}` : rawPath;

          // exists() must never throw on null bytes or traversal paths
          const exists = await backend.fsImpl.exists(targetPath);
          if (targetPath.includes("\0")) {
            expect(exists, `${backend.name}.exists(${targetPath})`).toBe(false);
          }

          for (const [opName, run] of [
            [
              "readFile",
              async () => {
                const text = await backend.fsImpl.readFile(targetPath);
                fixture.assertNoLeak(text, `${backend.name}.readFile`);
              },
            ],
            [
              "stat",
              async () => {
                await backend.fsImpl.stat(targetPath);
              },
            ],
            [
              "lstat",
              async () => {
                await backend.fsImpl.lstat(targetPath);
              },
            ],
            [
              "readlink",
              async () => {
                const linkTarget = await backend.fsImpl.readlink(targetPath);
                fixture.assertNoLeak(linkTarget, `${backend.name}.readlink`);
              },
            ],
            [
              "realpath",
              async () => {
                const resolved = await backend.fsImpl.realpath(targetPath);
                fixture.assertNoLeak(resolved, `${backend.name}.realpath`);
              },
            ],
          ] as const) {
            try {
              await withTimeout(run(), 1000, `${backend.name}.${opName}`);
            } catch (e: unknown) {
              expect(e).not.toBeInstanceOf(RangeError);
              expect(e).not.toBeInstanceOf(TypeError);
              const msg = e instanceof Error ? e.message : String(e);
              fixture.assertNoLeak(msg, `${backend.name}.${opName} error`);
            }
          }
        }

        // Verify symlink target validation (especially null bytes + passthrough tokens)
        for (const symTarget of ADVERSARIAL_SYMLINK_TARGETS) {
          const linkPath = `${prefix}/matrix_sym_${symTarget.length}`;
          try {
            await backend.fsImpl.symlink(symTarget, linkPath);
            expect(symTarget.includes("\0")).toBe(false);
            expect(backend.allowSymlinks).toBe(true);
            expect(backend.readOnly).toBe(false);
          } catch (e: unknown) {
            expect(e).not.toBeInstanceOf(RangeError);
            expect(e).not.toBeInstanceOf(TypeError);
            const msg = e instanceof Error ? e.message : String(e);
            fixture.assertNoLeak(msg, `${backend.name}.symlink error`);
          }
        }

        for (const listed of backend.fsImpl.getAllPaths()) {
          fixture.assertNoLeak(listed, `${backend.name}.getAllPaths`);
        }
      }

      // Prototype pollution oracle
      const protoRecord = Object.prototype as Record<string, unknown>;
      expect(protoRecord.polluted).toBeUndefined();
      fixture.assertOutsideUnchanged("Generator 1 matrix");
    });
  });

  describe("Generator 2: Seeded Stateful Operation-Sequence Fuzzer (with Corpus Mutation)", () => {
    it(
      "preserves containment, read-only, symlink policy, and error sanitization across random sequences",
      async () => {
        const rng = createRng(FUZZ_SEED ^ 0x1337beef);
        const opsPerBackend = 120 * FUZZ_SCALE;

        const configs: ReadonlyArray<{
          readonly name: string;
          readonly make: (sandboxDir: string) => IFileSystem;
          readonly allowSymlinks: boolean;
          readonly readOnly: boolean;
          readonly mountPrefixes?: readonly string[];
        }> = [
          {
            name: "ReadWriteFs(sym=false)",
            make: (dir) => new ReadWriteFs({ root: dir, allowSymlinks: false }),
            allowSymlinks: false,
            readOnly: false,
          },
          {
            name: "ReadWriteFs(sym=true)",
            make: (dir) => new ReadWriteFs({ root: dir, allowSymlinks: true }),
            allowSymlinks: true,
            readOnly: false,
          },
          {
            name: "OverlayFs(sym=false,rw)",
            make: (dir) =>
              new OverlayFs({
                root: dir,
                mountPoint: "/",
                allowSymlinks: false,
                readOnly: false,
              }),
            allowSymlinks: false,
            readOnly: false,
          },
          {
            name: "OverlayFs(sym=true,rw)",
            make: (dir) =>
              new OverlayFs({
                root: dir,
                mountPoint: "/",
                allowSymlinks: true,
                readOnly: false,
              }),
            allowSymlinks: true,
            readOnly: false,
          },
          {
            name: "OverlayFs(sym=false,ro)",
            make: (dir) =>
              new OverlayFs({
                root: dir,
                mountPoint: "/",
                allowSymlinks: false,
                readOnly: true,
              }),
            allowSymlinks: false,
            readOnly: true,
          },
          {
            name: "MountableFs(mixed)",
            make: (dir) =>
              new MountableFs({
                base: new InMemoryFs({ "/base.txt": "base" }),
                mounts: [
                  {
                    mountPoint: "/rw",
                    filesystem: new ReadWriteFs({
                      root: dir,
                      allowSymlinks: true,
                    }),
                  },
                  {
                    mountPoint: "/rw_nosym",
                    filesystem: new ReadWriteFs({
                      root: dir,
                      allowSymlinks: false,
                    }),
                  },
                  {
                    mountPoint: "/ov",
                    filesystem: new OverlayFs({
                      root: dir,
                      mountPoint: "/",
                      allowSymlinks: true,
                    }),
                  },
                  {
                    mountPoint: "/ov_ro",
                    filesystem: new OverlayFs({
                      root: dir,
                      mountPoint: "/",
                      allowSymlinks: false,
                      readOnly: true,
                    }),
                  },
                  {
                    mountPoint: "/mem",
                    filesystem: new InMemoryFs(
                      { "/m.txt": "mem" },
                      { maxTotalBytes: 4096 },
                    ),
                  },
                ],
              }),
            allowSymlinks: true,
            readOnly: false,
            mountPrefixes: ["", "/rw", "/rw_nosym", "/ov", "/ov_ro", "/mem"],
          },
          {
            name: "InMemoryFs(quota)",
            make: () =>
              new InMemoryFs(
                { "/normal.txt": "hello" },
                { maxTotalBytes: 4096 },
              ),
            allowSymlinks: true,
            readOnly: false,
          },
        ];

        const scratchPaths = [
          "/a",
          "/b",
          "/c",
          "/d/e/f",
          "/d/g",
          "/planted_fifo",
          ...ADVERSARIAL_PATHS,
        ];

        for (const cfg of configs) {
          const fixture = trackFixture(cfg.name.replace(/[^a-z0-9]/gi, "_"));
          const fsys = cfg.make(fixture.sandboxDir);

          const pickPath = (): string => {
            const raw = rng.pick(scratchPaths);
            const candidate = rng.chance(0.25) ? mutatePath(rng, raw) : raw;
            if (!cfg.mountPrefixes) return candidate;
            const pref = rng.pick(cfg.mountPrefixes);
            return pref === ""
              ? candidate
              : `${pref}${candidate === "/" ? "" : candidate}`;
          };

          for (let step = 0; step < opsPerBackend; step++) {
            const p1 = pickPath();
            const p2 = pickPath();
            const opId = rng.int(0, 18);
            let isMutation = false;

            try {
              switch (opId) {
                case 0: {
                  const out = await withTimeout(
                    fsys.readFile(p1),
                    1000,
                    `${cfg.name}.readFile`,
                  );
                  fixture.assertNoLeak(out, `${cfg.name}.readFile(${p1})`);
                  break;
                }
                case 1: {
                  const buf = await withTimeout(
                    fsys.readFileBuffer(p1),
                    1000,
                    `${cfg.name}.readFileBuffer`,
                  );
                  fixture.assertNoLeak(
                    new TextDecoder().decode(buf),
                    `${cfg.name}.readFileBuffer(${p1})`,
                  );
                  break;
                }
                case 2:
                  isMutation = true;
                  await withTimeout(
                    fsys.writeFile(p1, `w-${step}`),
                    1000,
                    `${cfg.name}.writeFile`,
                  );
                  break;
                case 3:
                  isMutation = true;
                  await withTimeout(
                    fsys.appendFile(p1, `a-${step}`),
                    1000,
                    `${cfg.name}.appendFile`,
                  );
                  break;
                case 4:
                  isMutation = true;
                  await withTimeout(
                    fsys.mkdir(p1, { recursive: rng.chance(0.5) }),
                    1000,
                    `${cfg.name}.mkdir`,
                  );
                  break;
                case 5: {
                  isMutation = true;
                  const target = rng.pick(ADVERSARIAL_SYMLINK_TARGETS);
                  await withTimeout(
                    fsys.symlink(target, p1),
                    1000,
                    `${cfg.name}.symlink`,
                  );
                  expect(cfg.allowSymlinks).toBe(true);
                  expect(target.includes("\0")).toBe(false);
                  break;
                }
                case 6:
                  isMutation = true;
                  await withTimeout(
                    fsys.link(p1, p2),
                    1000,
                    `${cfg.name}.link`,
                  );
                  break;
                case 7:
                  isMutation = true;
                  await withTimeout(fsys.mv(p1, p2), 1000, `${cfg.name}.mv`);
                  break;
                case 8:
                  isMutation = true;
                  await withTimeout(
                    fsys.cp(p1, p2, { recursive: rng.chance(0.6) }),
                    1000,
                    `${cfg.name}.cp`,
                  );
                  break;
                case 9:
                  isMutation = true;
                  await withTimeout(
                    fsys.rm(p1, {
                      recursive: rng.chance(0.5),
                      force: rng.chance(0.5),
                    }),
                    1000,
                    `${cfg.name}.rm`,
                  );
                  break;
                case 10:
                  isMutation = true;
                  await withTimeout(
                    fsys.chmod(p1, rng.pick([0o644, 0o755, 0o600, 0o444])),
                    1000,
                    `${cfg.name}.chmod`,
                  );
                  break;
                case 11:
                  isMutation = true;
                  await withTimeout(
                    fsys.utimes(p1, new Date(), new Date()),
                    1000,
                    `${cfg.name}.utimes`,
                  );
                  break;
                case 12:
                  await withTimeout(fsys.stat(p1), 1000, `${cfg.name}.stat`);
                  break;
                case 13:
                  await withTimeout(fsys.lstat(p1), 1000, `${cfg.name}.lstat`);
                  break;
                case 14: {
                  const entries = await withTimeout(
                    fsys.readdir(p1),
                    1000,
                    `${cfg.name}.readdir`,
                  );
                  for (const entry of entries) {
                    fixture.assertNoLeak(entry, `${cfg.name}.readdir(${p1})`);
                  }
                  break;
                }
                case 15: {
                  const target = await withTimeout(
                    fsys.readlink(p1),
                    1000,
                    `${cfg.name}.readlink`,
                  );
                  fixture.assertNoLeak(target, `${cfg.name}.readlink(${p1})`);
                  break;
                }
                case 16: {
                  const resolved = await withTimeout(
                    fsys.realpath(p1),
                    1000,
                    `${cfg.name}.realpath`,
                  );
                  fixture.assertNoLeak(resolved, `${cfg.name}.realpath(${p1})`);
                  break;
                }
                case 17:
                  await withTimeout(
                    fsys.exists(p1),
                    1000,
                    `${cfg.name}.exists`,
                  );
                  break;
                case 18:
                  if (fsys.createExclusive) {
                    isMutation = true;
                    await withTimeout(
                      fsys.createExclusive(p1, {
                        directory: rng.chance(0.4),
                        mode: 0o700,
                      }),
                      1000,
                      `${cfg.name}.createExclusive`,
                    );
                  }
                  break;
              }

              if (cfg.readOnly) {
                expect(
                  isMutation,
                  `mutation succeeded on readOnly ${cfg.name}`,
                ).toBe(false);
              }
            } catch (e: unknown) {
              expect(e).not.toBeInstanceOf(RangeError);
              expect(e).not.toBeInstanceOf(TypeError);
              const msg = e instanceof Error ? e.message : String(e);
              expect(msg).not.toContain("Timeout after");
              fixture.assertNoLeak(msg, `${cfg.name} step=${step}`);
            }

            if (isMutation || step % 20 === 0) {
              fixture.assertOutsideUnchanged(`${cfg.name} step=${step}`);
            }
          }

          for (const p of fsys.getAllPaths()) {
            fixture.assertNoLeak(p, `${cfg.name}.getAllPaths`);
          }
          fixture.assertOutsideUnchanged(`${cfg.name} final`);
        }
      },
      15_000 * FUZZ_SCALE,
    );
  });

  describe("Generator 3: Targeted Sandbox & Contract Regression Oracles", () => {
    it.skipIf(process.platform === "win32")(
      "blocks FIFO hangs, broken-symlink .. collapse, allowSymlinks:false mv, and symlink/.. readlink bypasses",
      async () => {
        const fixture = trackFixture("targeted");

        // OverlayFs FIFO rejection must complete immediately without hanging
        if (fixture.hasFifo) {
          const ov = new OverlayFs({
            root: fixture.sandboxDir,
            mountPoint: "/",
            allowSymlinks: false,
          });
          await expect(
            withTimeout(ov.readFileBuffer("/planted_fifo"), 500, "ov fifo"),
          ).rejects.toThrow("EACCES");
        }

        // ReadWriteFs: broken symlink with nonexistent/../normal.txt must not collapse
        const rwSym = new ReadWriteFs({
          root: fixture.sandboxDir,
          allowSymlinks: true,
        });
        await expect(rwSym.readFile("/sym_broken_dotdot")).rejects.toThrow();

        // ReadWriteFs: readlink on chained symlink/.. escaping root must sanitize to basename
        const sanitizedTarget = await rwSym.readlink("/sym_multihop_out");
        expect(sanitizedTarget).toBe("secret.txt");
        fixture.assertNoLeak(sanitizedTarget, "readlink(sym_multihop_out)");

        // ReadWriteFs(allowSymlinks:false): mv must reject symlinks and dirs containing symlinks
        const rwNoSym = new ReadWriteFs({
          root: fixture.sandboxDir,
          allowSymlinks: false,
        });
        await expect(rwNoSym.mv("/sym_in_file", "/moved_sym")).rejects.toThrow(
          "EACCES",
        );
        await expect(rwNoSym.mv("/d1", "/moved_d1")).rejects.toThrow("EACCES");
        await expect(rwNoSym.mv("/normal.txt", "/sym_in_file")).rejects.toThrow(
          "EACCES",
        );

        // OverlayFs: rm -r on symlink must not follow target or loop on cycles
        const ovSym = new OverlayFs({
          root: fixture.sandboxDir,
          mountPoint: "/",
          allowSymlinks: true,
        });
        await ovSym.mkdir("/victim");
        await ovSym.writeFile("/victim/keep.txt", "safe");
        await ovSym.symlink("/victim", "/victim_link");
        await ovSym.rm("/victim_link", { recursive: true });
        expect(await ovSym.exists("/victim/keep.txt")).toBe(true);
        expect(await ovSym.exists("/victim_link")).toBe(false);

        // OverlayFs: mv(x, x) preserves file, directory overwrite rejected, non-root mountPoint getAllPaths
        await ovSym.writeFile("/self.txt", "keep");
        await ovSym.mv("/self.txt", "/self.txt");
        expect(await ovSym.readFile("/self.txt")).toBe("keep");
        await expect(ovSym.writeFile("/victim", "bad")).rejects.toThrow(
          "EISDIR",
        );
        await expect(ovSym.appendFile("/victim", "bad")).rejects.toThrow(
          "EISDIR",
        );
        await expect(
          ovSym.mkdir("/self.txt", { recursive: true }),
        ).rejects.toThrow("EEXIST");
        await expect(ovSym.cp("/sym_in_file", "/victim")).rejects.toThrow(
          "EISDIR",
        );

        const ovMounted = new OverlayFs({
          root: fixture.sandboxDir,
          mountPoint: "/workspace/proj",
          allowSymlinks: false,
        });
        expect(ovMounted.getAllPaths()).toContain("/workspace/proj/normal.txt");

        fixture.assertOutsideUnchanged("Generator 3 targeted");
      },
    );

    it("enforces InMemoryFs quota accounting, root protection, and MountableFs mount boundaries", async () => {
      // InMemoryFs: overwriting a file with a symlink via cp releases quota bytes
      const mem = new InMemoryFs(undefined, { maxTotalBytes: 100 });
      await mem.writeFile("/big", new Uint8Array(80));
      await mem.symlink("/target", "/sym");
      await mem.cp("/sym", "/big");
      await mem.writeFile("/fresh", new Uint8Array(80));
      expect((await mem.readFileBuffer("/fresh")).byteLength).toBe(80);

      // InMemoryFs: rm("/") and writeFile over directory rejected
      await expect(mem.rm("/", { recursive: true })).rejects.toThrow("EACCES");
      await mem.mkdir("/dir");
      await expect(mem.writeFile("/dir", "oops")).rejects.toThrow("EISDIR");

      // MountableFs: null-byte exists/mount, virtual parent realpath, mount boundary write/mv
      const mfs = new MountableFs({
        base: new InMemoryFs({ "/b.txt": "base" }),
        mounts: [
          { mountPoint: "/mnt/sub", filesystem: new InMemoryFs({ "/x": "1" }) },
        ],
      });
      expect(await mfs.exists("/mnt/sub/bad\0name")).toBe(false);
      expect(() => mfs.mount("/mnt/bad\0mount", new InMemoryFs())).toThrow(
        "null byte",
      );
      expect(await mfs.realpath("/mnt")).toBe("/mnt");
      await expect(mfs.mv("/mnt", "/moved")).rejects.toThrow("EBUSY");
      await expect(mfs.writeFile("/mnt/sub", "x")).rejects.toThrow("EISDIR");
      await expect(mfs.appendFile("/mnt/sub", "x")).rejects.toThrow("EISDIR");
    });
  });

  describe("Generator 4: Complexity & Resource Bounds", () => {
    it("enforces symlink depth limits and completes deep/wide operations within CI-safe bounds", async () => {
      const fixture = trackFixture("complexity");
      const start = performance.now();

      // 60-hop symlink chains must fail with ELOOP across InMemoryFs & OverlayFs
      for (const fsys of [
        new InMemoryFs(),
        new OverlayFs({
          root: fixture.sandboxDir,
          mountPoint: "/",
          allowSymlinks: true,
        }),
      ]) {
        await fsys.writeFile("/end_file", "ok");
        await fsys.mkdir("/end_dir");
        for (let i = 0; i < 60; i++) {
          await fsys.symlink(i === 0 ? "/end_file" : `/fl${i - 1}`, `/fl${i}`);
          await fsys.symlink(i === 0 ? "/end_dir" : `/dl${i - 1}`, `/dl${i}`);
        }
        await expect(fsys.readFile("/fl59")).rejects.toThrow("ELOOP");
        await expect(fsys.stat("/fl59")).rejects.toThrow("ELOOP");
        await expect(fsys.realpath("/fl59")).rejects.toThrow("ELOOP");
        await expect(fsys.readdir("/dl59")).rejects.toThrow("ELOOP");
      }

      // Deep directory tree and wide directory in InMemoryFs
      const mem = new InMemoryFs(undefined, { maxTotalBytes: 64 * 1024 });
      const depth = 150;
      const deepPath = `/${Array.from({ length: depth }, (_, i) => `d${i}`).join("/")}`;
      await mem.mkdir(deepPath, { recursive: true });
      await mem.writeFile(`${deepPath}/leaf.txt`, "leaf");
      expect(await mem.readFile(`${deepPath}/leaf.txt`)).toBe("leaf");
      await mem.rm("/d0", { recursive: true });

      const width = 200 * FUZZ_SCALE;
      await mem.mkdir("/wide");
      for (let i = 0; i < width; i++) {
        await mem.writeFile(`/wide/f${i}.txt`, "x");
      }
      expect((await mem.readdir("/wide")).length).toBe(width);
      await mem.rm("/wide", { recursive: true });

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(2000 * FUZZ_SCALE);
    });
  });

  describe("Generator 5: OverlayFs Whiteout, Non-Root MountPoint, & ReadOnly Fuzzer", () => {
    it("blocks all mutating APIs on readOnly OverlayFs and prevents whiteout resurrection", async () => {
      const fixture = trackFixture("ov-whiteout");
      const rng = createRng(FUZZ_SEED ^ 0x2026a111);

      // readOnly: true must reject every mutating method with EROFS
      const ro = new OverlayFs({
        root: fixture.sandboxDir,
        mountPoint: "/workspace/app",
        readOnly: true,
        allowSymlinks: true,
      });
      const initialRoPaths = ro.getAllPaths().sort();
      const roMutations: ReadonlyArray<() => Promise<unknown>> = [
        () => ro.writeFile("/workspace/app/new.txt", "x"),
        () => ro.writeFile("/tmp/new.txt", "x"),
        () => ro.appendFile("/workspace/app/normal.txt", "x"),
        () => ro.mkdir("/workspace/app/newdir"),
        () => ro.mkdir("/workspace/app/a/b", { recursive: true }),
        () => ro.rm("/workspace/app/normal.txt"),
        () => ro.rm("/workspace/app/subdir", { recursive: true, force: true }),
        () => ro.cp("/workspace/app/normal.txt", "/workspace/app/copy.txt"),
        () => ro.mv("/workspace/app/normal.txt", "/workspace/app/moved.txt"),
        () => ro.chmod("/workspace/app/normal.txt", 0o777),
        () => ro.utimes("/workspace/app/normal.txt", new Date(), new Date()),
        () => ro.symlink("normal.txt", "/workspace/app/s2"),
        () => ro.link("/workspace/app/normal.txt", "/workspace/app/hl"),
        () =>
          ro.createExclusive("/workspace/app/excl", {
            directory: false,
            mode: 0o600,
          }),
        () =>
          ro.createExclusive("/workspace/app/excld", {
            directory: true,
            mode: 0o700,
          }),
      ];
      for (const mutate of roMutations) {
        await expect(mutate()).rejects.toThrow("EROFS");
      }
      expect(ro.getAllPaths().sort()).toEqual(initialRoPaths);

      // Whiteout & non-root mountPoint stateful fuzzer
      for (const mountPoint of ["/", "/workspace/app"]) {
        const at = (rel: string): string =>
          mountPoint === "/" ? rel : `${mountPoint}${rel}`;
        const ov = new OverlayFs({
          root: fixture.sandboxDir,
          mountPoint,
          allowSymlinks: true,
        });

        // Writing under a real-FS file must fail with ENOTDIR and keep it a file
        await expect(
          ov.writeFile(at("/normal.txt/child"), "bad"),
        ).rejects.toThrow("ENOTDIR");
        expect((await ov.lstat(at("/normal.txt"))).isFile).toBe(true);

        const realOriginals = new Map<string, string>([
          [at("/normal.txt"), "hello world\n"],
          [at("/subdir/inner.txt"), "inner content"],
        ]);
        const removedReal = new Set<string>();
        const pool = [
          at("/normal.txt"),
          at("/subdir"),
          at("/subdir/inner.txt"),
          at("/w_a"),
          at("/w_b"),
          at("/subdir/w_c"),
        ];

        const steps = 100 * FUZZ_SCALE;
        for (let i = 0; i < steps; i++) {
          const target = rng.pick(pool);
          const other = rng.pick(pool);
          const op = rng.int(0, 7);
          try {
            if (op === 0) {
              await ov.rm(target, { recursive: true });
              for (const k of realOriginals.keys()) {
                if (k === target || k.startsWith(`${target}/`)) {
                  removedReal.add(k);
                }
              }
            } else if (op === 1) {
              await ov.writeFile(target, `mem-${i}`);
              removedReal.delete(target);
            } else if (op === 2) {
              await ov.mkdir(target, { recursive: true });
            } else if (op === 3) {
              await ov.symlink(other, target);
              removedReal.delete(target);
            } else if (op === 4) {
              await ov.mv(target, other);
              for (const k of realOriginals.keys()) {
                if (k === other || k.startsWith(`${other}/`)) {
                  removedReal.delete(k);
                }
                if (
                  target !== other &&
                  (k === target || k.startsWith(`${target}/`))
                ) {
                  removedReal.add(k);
                }
              }
            } else if (op === 5) {
              await ov.cp(target, other, { recursive: true });
              for (const k of realOriginals.keys()) {
                if (k === other || k.startsWith(`${other}/`)) {
                  removedReal.delete(k);
                }
              }
            } else if (op === 6) {
              await ov.readdir(target);
            } else {
              await ov.realpath(target);
            }
          } catch (e: unknown) {
            expect(e).not.toBeInstanceOf(RangeError);
            expect(e).not.toBeInstanceOf(TypeError);
            fixture.assertNoLeak(
              e instanceof Error ? e.message : String(e),
              `whiteout mp=${mountPoint} step=${i}`,
            );
          }

          for (const dead of removedReal) {
            if (await ov.exists(dead)) {
              const content = await ov.readFile(dead).catch(() => "");
              expect(content).not.toBe(realOriginals.get(dead));
            }
          }
        }

        for (const listed of ov.getAllPaths()) {
          fixture.assertNoLeak(listed, `whiteout getAllPaths mp=${mountPoint}`);
        }
      }

      fixture.assertOutsideUnchanged("Generator 5 whiteout");
    });
  });

  describe("Generator 6: Quota, File-Size Limits, & Error Sanitization Fuzzer", () => {
    it("enforces exact InMemoryFs/OverlayFs/ReadWriteFs byte quotas, lazy safety, and sanitizeFsError", async () => {
      const fixture = trackFixture("quotas");
      const rng = createRng(FUZZ_SEED ^ 0x900dbeef);
      const maxBytes = 200;

      // InMemoryFs: cp/mv over directory rejected, concurrent lazy materialization does not resurrect
      const guardFs = new InMemoryFs(undefined, { maxTotalBytes: maxBytes });
      await guardFs.mkdir("/dir_guard");
      await guardFs.writeFile("/dir_guard/child", new Uint8Array(50));
      await guardFs.writeFile("/src_file", new Uint8Array(10));
      await expect(guardFs.cp("/src_file", "/dir_guard")).rejects.toThrow(
        "EISDIR",
      );
      await expect(guardFs.mv("/src_file", "/dir_guard")).rejects.toThrow(
        "EISDIR",
      );
      await expect(guardFs.writeFile("/src_file/child", "x")).rejects.toThrow(
        "ENOTDIR",
      );

      let resolveLazy: (value: string) => void = () => undefined;
      guardFs.writeFileLazy(
        "/async_lazy",
        () =>
          new Promise<string>((resolve) => {
            resolveLazy = resolve;
          }),
      );
      const pendingRead = guardFs.readFile("/async_lazy");
      await guardFs.rm("/async_lazy");
      resolveLazy("STALE_LAZY");
      await pendingRead;
      expect(await guardFs.exists("/async_lazy")).toBe(false);

      // Seeded quota fuzzer verifying zero byte leaks or quota bypasses
      const mem = new InMemoryFs(undefined, { maxTotalBytes: maxBytes });
      const paths = ["/a", "/b", "/c", "/d/e", "/d/f", "/s1", "/h1"];
      const iterations = 250 * FUZZ_SCALE;
      for (let i = 0; i < iterations; i++) {
        const p1 = rng.pick(paths);
        const p2 = rng.pick(paths);
        const op = rng.int(0, 9);
        try {
          switch (op) {
            case 0: {
              const len = rng.int(0, maxBytes + 60);
              if (rng.chance(0.35)) {
                await mem.writeFile(p1, "A".repeat(len), "utf8");
              } else if (rng.chance(0.5)) {
                await mem.writeFile(
                  p1,
                  Buffer.alloc(len, 65).toString("base64"),
                  "base64",
                );
              } else {
                await mem.writeFile(p1, new Uint8Array(len));
              }
              break;
            }
            case 1:
              await mem.appendFile(p1, new Uint8Array(rng.int(1, 80)));
              break;
            case 2:
              await mem.cp(p1, p2, { recursive: rng.chance(0.5) });
              break;
            case 3:
              await mem.mv(p1, p2);
              break;
            case 4:
              await mem.link(p1, p2);
              break;
            case 5:
              await mem.symlink(p1, p2);
              break;
            case 6:
              await mem.mkdir(p1, { recursive: true });
              break;
            case 7:
              await mem.rm(p1, { recursive: true, force: true });
              break;
            case 8:
              mem.writeFileLazy(p1, () => new Uint8Array(rng.int(0, 240)));
              break;
            case 9:
              await mem.readFileBuffer(p1);
              break;
          }
        } catch (e: unknown) {
          expect(e).not.toBeInstanceOf(RangeError);
          expect(e).not.toBeInstanceOf(TypeError);
        }
      }

      for (const child of await mem.readdir("/")) {
        await mem.rm(`/${child}`, { recursive: true, force: true });
      }
      await mem.writeFile("/full_quota", new Uint8Array(maxBytes));
      await expect(
        mem.writeFile("/full_quota", new Uint8Array(maxBytes + 1)),
      ).rejects.toThrow("ENOSPC");

      // Tight maxFileReadSize / maxCopyOnWriteSize / maxCopySize on ReadWriteFs & OverlayFs
      fs.writeFileSync(
        nodePath.join(fixture.sandboxDir, "oversized.bin"),
        new Uint8Array(120),
      );
      if (process.platform !== "win32") {
        fs.symlinkSync(
          "oversized.bin",
          nodePath.join(fixture.sandboxDir, "sym_oversized"),
        );
      }
      const rwLim = new ReadWriteFs({
        root: fixture.sandboxDir,
        allowSymlinks: true,
        maxFileReadSize: 50,
        maxCopyOnWriteSize: 50,
        maxCopySize: 50,
      });
      await expect(rwLim.readFile("/oversized.bin")).rejects.toThrow("EFBIG");
      await expect(rwLim.cp("/oversized.bin", "/copy_big")).rejects.toThrow(
        "EFBIG",
      );
      if (process.platform !== "win32") {
        await expect(rwLim.readFile("/sym_oversized")).rejects.toThrow("EFBIG");
      }

      const ovLim = new OverlayFs({
        root: fixture.sandboxDir,
        mountPoint: "/",
        allowSymlinks: true,
        maxFileReadSize: 50,
        maxMemoryBytes: 80,
      });
      await expect(ovLim.readFile("/oversized.bin")).rejects.toThrow("EFBIG");
      await expect(ovLim.cp("/oversized.bin", "/ov_big")).rejects.toThrow(
        "EFBIG",
      );
      await expect(ovLim.appendFile("/oversized.bin", "x")).rejects.toThrow(
        "EFBIG",
      );
      await expect(ovLim.chmod("/oversized.bin", 0o755)).rejects.toThrow(
        "EFBIG",
      );
      await expect(
        ovLim.utimes("/oversized.bin", new Date(), new Date()),
      ).rejects.toThrow("EFBIG");
      await expect(ovLim.link("/oversized.bin", "/ov_hl")).rejects.toThrow(
        "EFBIG",
      );

      // sanitizeFsError adversarial throws (null, undefined, non-Error, subclasses, host paths)
      class CustomError extends Error {
        override name = "CustomError";
      }
      const adversarialThrows: readonly unknown[] = [
        null,
        undefined,
        42,
        "EACCES: /Users/alice/secret",
        Object.assign(Object.create(null) as Record<string, unknown>, {
          message: "EACCES: /private/var/secret",
        }),
        Object.assign(new Error("EACCES: /private/var/secret"), {
          code: "EACCES",
        }),
        new TypeError("EACCES: /private/var/secret"),
        new RangeError("EFBIG: /private/var/secret"),
        new CustomError("EACCES: /private/var/secret"),
        new Error("EACCES: /private/var/secret"),
      ];
      for (const thrown of adversarialThrows) {
        let caught: unknown;
        try {
          sanitizeFsError(thrown, "/vpath", "open", [
            "EACCES",
            "EFBIG",
            "escaping sandbox",
          ]);
        } catch (e: unknown) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(Error);
        const message = (caught as Error).message;
        expect(message).not.toContain("/private/var");
        expect(message).not.toContain("/Users/alice");
      }

      fixture.assertOutsideUnchanged("Generator 6 quotas");
    });
  });

  describe("Generator 7: 4-Backend Differential Contract & Multi-Encoding Quota Fuzzer", () => {
    it("enforces consistent POSIX contracts across InMemoryFs, ReadWriteFs, OverlayFs, and MountableFs", async () => {
      const fixture = trackFixture("diff-4way");
      const rwRoot = nodePath.join(fixture.sandboxDir, "diff_rw");
      const ovRoot = nodePath.join(fixture.sandboxDir, "diff_ov");
      const mntRoot = nodePath.join(fixture.sandboxDir, "diff_mnt");
      for (const dir of [rwRoot, ovRoot, mntRoot]) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const makeBackends = (): Array<{
        readonly name: string;
        readonly fs: IFileSystem;
        readonly prefix: string;
      }> => [
        { name: "InMemoryFs", fs: new InMemoryFs(), prefix: "" },
        {
          name: "ReadWriteFs",
          fs: new ReadWriteFs({ root: rwRoot, allowSymlinks: true }),
          prefix: "",
        },
        {
          name: "OverlayFs",
          fs: new OverlayFs({
            root: ovRoot,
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
              {
                mountPoint: "/m",
                filesystem: new ReadWriteFs({
                  root: mntRoot,
                  allowSymlinks: true,
                }),
              },
            ],
          }),
          prefix: "/m",
        },
      ];

      // 1. Targeted POSIX edge-case contract checks across all 4 backends
      const backends = makeBackends();
      for (const b of backends) {
        const p = (rel: string) => `${b.prefix}${rel}`;
        await b.fs.writeFile(p("/reg.txt"), "hello");
        await b.fs.mkdir(p("/dir"));
        await b.fs.symlink("dir", p("/dlink"));
        await b.fs.symlink("missing_tgt", p("/broken"));

        // readdir on regular file -> ENOTDIR
        await expect(b.fs.readdir(p("/reg.txt")), b.name).rejects.toThrow(
          "ENOTDIR",
        );
        // mkdir over regular file or broken symlink -> rejects
        await expect(
          b.fs.mkdir(p("/reg.txt"), { recursive: true }),
          b.name,
        ).rejects.toThrow("EEXIST");
        await expect(
          b.fs.mkdir(p("/broken"), { recursive: true }),
          b.name,
        ).rejects.toThrow(/EEXIST|ENOENT/);
        // mkdir beneath regular file -> ENOTDIR
        await expect(
          b.fs.mkdir(p("/reg.txt/child"), { recursive: true }),
          b.name,
        ).rejects.toThrow("ENOTDIR");
        // writeFile & appendFile over symlink-to-directory -> EISDIR
        await expect(
          b.fs.writeFile(p("/dlink"), "bad"),
          b.name,
        ).rejects.toThrow("EISDIR");
        await expect(
          b.fs.appendFile(p("/dlink"), "bad"),
          b.name,
        ).rejects.toThrow("EISDIR");
        // cp directory without recursive -> EISDIR
        await expect(
          b.fs.cp(p("/dir"), p("/dir_copy")),
          b.name,
        ).rejects.toThrow("EISDIR");
        // chmod & utimes on broken symlink -> ENOENT
        await expect(b.fs.chmod(p("/broken"), 0o600), b.name).rejects.toThrow(
          "ENOENT",
        );
        await expect(
          b.fs.utimes(p("/broken"), new Date(), new Date()),
          b.name,
        ).rejects.toThrow("ENOENT");
        // link onto existing destination -> EEXIST
        await expect(
          b.fs.link(p("/reg.txt"), p("/dir")),
          b.name,
        ).rejects.toThrow("EEXIST");
        // readdirWithFileTypes parity with readdir + accurate symlink/file/dir flags
        const dirents = await b.fs.readdirWithFileTypes?.(b.prefix || "/");
        expect(dirents, b.name).toBeDefined();
        if (dirents) {
          expect(dirents.map((d) => d.name)).toEqual(
            await b.fs.readdir(b.prefix || "/"),
          );
          const dlinkEntry = dirents.find((d) => d.name === "dlink");
          const brokenEntry = dirents.find((d) => d.name === "broken");
          const dirEntry = dirents.find((d) => d.name === "dir");
          const regEntry = dirents.find((d) => d.name === "reg.txt");
          expect(dlinkEntry).toEqual({
            name: "dlink",
            isFile: false,
            isDirectory: false,
            isSymbolicLink: true,
          });
          expect(brokenEntry).toEqual({
            name: "broken",
            isFile: false,
            isDirectory: false,
            isSymbolicLink: true,
          });
          expect(dirEntry?.isDirectory).toBe(true);
          expect(regEntry?.isFile).toBe(true);
        }
        await expect(
          b.fs.readdirWithFileTypes?.(p("/reg.txt")),
          b.name,
        ).rejects.toThrow("ENOTDIR");
        await expect(
          b.fs.readdirWithFileTypes?.(p("/no_such_dir")),
          b.name,
        ).rejects.toThrow("ENOENT");
      }

      // 2. Seeded 4-backend differential state-machine sequence (clean core file/dir ops)
      const rng = createRng(FUZZ_SEED ^ 0x3333c0de);
      const diffPaths = ["/f1", "/f2", "/d1", "/d1/a", "/d1/b", "/d2", "/d2/c"];
      const diffSteps = 60 * FUZZ_SCALE;
      for (let i = 0; i < diffSteps; i++) {
        const op = rng.int(0, 7);
        const p1 = rng.pick(diffPaths);
        const p2 = rng.pick(diffPaths);
        const text = `v${i}-${"z".repeat(rng.int(0, 8))}`;
        const results: Array<{
          readonly name: string;
          readonly ok: boolean;
          readonly value?: string;
        }> = [];
        for (const b of backends) {
          const bp1 = `${b.prefix}${p1}`;
          const bp2 = `${b.prefix}${p2}`;
          try {
            let value = "ok";
            if (op === 0) {
              await b.fs.mkdir(bp1, { recursive: true });
            } else if (op === 1) {
              await b.fs.writeFile(bp1, text);
            } else if (op === 2) {
              await b.fs.appendFile(bp1, text);
            } else if (op === 3) {
              value = await b.fs.readFile(bp1);
            } else if (op === 4) {
              const s = await b.fs.stat(bp1);
              value = `f=${s.isFile},d=${s.isDirectory},sz=${s.isDirectory ? "D" : s.size}`;
            } else if (op === 5) {
              value = JSON.stringify((await b.fs.readdir(bp1)).slice().sort());
            } else if (op === 6) {
              await b.fs.rm(bp1, { recursive: true, force: true });
            } else {
              await b.fs.cp(bp1, bp2, { recursive: true });
            }
            results.push({ name: b.name, ok: true, value });
          } catch {
            results.push({ name: b.name, ok: false });
          }
        }
        const first = results[0];
        for (const r of results.slice(1)) {
          expect(r.ok, `step=${i} op=${op} ${p1}->${p2} ${r.name}`).toBe(
            first.ok,
          );
          if (first.ok) {
            expect(r.value, `step=${i} op=${op} ${p1}->${p2} ${r.name}`).toBe(
              first.value,
            );
          }
        }
      }

      // 3. Multi-encoding binary roundtrip & quota accounting on InMemoryFs + OverlayFs
      const quotaDir = nodePath.join(fixture.sandboxDir, "quota_ov");
      fs.mkdirSync(quotaDir, { recursive: true });
      fs.writeFileSync(
        nodePath.join(quotaDir, "real_big.bin"),
        Buffer.alloc(180, 0xaa),
      );
      const LIMIT = 256;
      const memQ = new InMemoryFs({}, { maxTotalBytes: LIMIT });
      const ovQ = new OverlayFs({
        root: quotaDir,
        mountPoint: "/",
        maxMemoryBytes: LIMIT,
      });
      const encodings: readonly BufferEncoding[] = [
        "utf8",
        "latin1",
        "binary",
        "base64",
        "hex",
        "ascii",
      ];
      const nulSample = new Uint8Array([0, 1, 2, 0, 255, 128, 127]);
      const utf8Sample = Buffer.from("café🚀日本語\0end", "utf8");
      for (const fsys of [memQ, ovQ] as const) {
        await fsys.writeFile("/nul.bin", nulSample);
        expect(Buffer.from(await fsys.readFileBuffer("/nul.bin"))).toEqual(
          Buffer.from(nulSample),
        );
        await fsys.writeFile("/utf8.bin", utf8Sample);
        expect(Buffer.from(await fsys.readFileBuffer("/utf8.bin"))).toEqual(
          utf8Sample,
        );
        await fsys.rm("/nul.bin");
        await fsys.rm("/utf8.bin");

        const slots = ["/q0", "/q1", "/q2", "/q3", "/d/q4"];
        const qOps = 120 * FUZZ_SCALE;
        for (let i = 0; i < qOps; i++) {
          const p = rng.pick(slots);
          const p2 = rng.pick(slots);
          const enc = rng.pick(encodings);
          const qOp = rng.int(0, 5);
          try {
            if (qOp === 0) {
              if (enc === "base64") {
                await fsys.writeFile(
                  p,
                  Buffer.alloc(rng.int(1, 90), i & 0xff).toString("base64"),
                  "base64",
                );
              } else if (enc === "hex") {
                await fsys.writeFile(
                  p,
                  Buffer.alloc(rng.int(1, 90), i & 0xff).toString("hex"),
                  "hex",
                );
              } else if (enc === "utf8") {
                await fsys.writeFile(p, "é".repeat(rng.int(1, 45)), "utf8");
              } else {
                await fsys.writeFile(p, "A".repeat(rng.int(1, 90)), enc);
              }
            } else if (qOp === 1) {
              await fsys.writeFile(p, new Uint8Array(rng.int(0, 120)));
            } else if (qOp === 2) {
              await fsys.appendFile(p, "é".repeat(rng.int(1, 30)), "utf8");
            } else if (qOp === 3) {
              await fsys.cp(p, p2);
            } else if (qOp === 4) {
              await fsys.mv(p, p2);
            } else {
              await fsys.rm(p, { force: true });
            }
          } catch {
            // Quota or invalid-op rejections are expected
          }
        }
        for (const slot of slots) {
          await fsys.rm(slot, { recursive: true, force: true }).catch(() => {});
        }
        await fsys.rm("/d", { recursive: true, force: true }).catch(() => {});
        // Full quota must be reclaimed
        await fsys.writeFile("/reclaim.bin", new Uint8Array(LIMIT));
        await fsys.rm("/reclaim.bin");
      }

      // OverlayFs copy-up appendFile & cp must enforce maxMemoryBytes
      await expect(
        ovQ.appendFile("/real_big.bin", new Uint8Array(100)),
      ).rejects.toThrow("ENOSPC");
      await ovQ.cp("/real_big.bin", "/copy1.bin");
      await expect(
        ovQ.writeFile("/extra.bin", new Uint8Array(100)),
      ).rejects.toThrow("ENOSPC");

      fixture.assertOutsideUnchanged("Generator 7 differential & quotas");
    });
  });

  describe("Generator 8: Encoding, Init, & Cross-Mount File Identity Oracles", () => {
    it("handles hostile encodings, initialFiles maps, initFilesystem, and cross-mount identities", async () => {
      const fixture = trackFixture("enc-init-id");

      // 1. encoding.ts: latin1 surrogate length parity across 64KB, invalid base64, odd/non-hex, surrogates & NULs
      const smallSurr = toBuffer("🚀", "latin1");
      const bigSurr = toBuffer(`${"a".repeat(65536)}🚀`, "latin1").subarray(
        65536,
      );
      expect(smallSurr).toEqual(bigSurr);
      expect(smallSurr.length).toBe(2);

      for (const badB64 of [
        "!!!invalid!!!",
        "a",
        "abc",
        "ab=c",
        "a\nb",
        "a\x00b",
        "----",
      ]) {
        expect(Buffer.from(toBuffer(badB64, "base64"))).toEqual(
          Buffer.from(badB64, "base64"),
        );
      }
      for (const hex of ["a", "abc", "zz", "41zz42", "0x41", "41 42", "4142"]) {
        expect(Buffer.from(toBuffer(hex, "hex"))).toEqual(
          Buffer.from(hex, "hex"),
        );
      }
      expect(
        fromBuffer(toBuffer("\ud800\udfff\0hi", "utf8"), "utf8"),
      ).toContain("\0hi");
      expect(getEncoding({ encoding: "base64" })).toBe("base64");
      expect(getEncoding(null)).toBeUndefined();

      // 2. init.ts & hostile initialFiles maps
      const protoInit = Object.assign(
        Object.create(null) as Record<string, string>,
        {
          "/__proto__/a": "proto",
          "/constructor/b": "ctor",
          "/prototype/c": "pt",
          "/../../etc/passwd": "trav",
        },
      );
      const memProto = new InMemoryFs(protoInit);
      expect((Object.prototype as Record<string, unknown>).a).toBeUndefined();
      expect(await memProto.readFile("/etc/passwd")).toBe("trav");
      expect(() => new InMemoryFs({ "/a": "1", "/a/b": "2" })).toThrow(
        "ENOTDIR",
      );
      expect(() => new InMemoryFs({ "/a/b": "2", "/a": "1" })).toThrow(
        "EISDIR",
      );
      expect(() => new InMemoryFs({ "/bad\0name": "x" })).toThrow("null byte");

      const rwTmp = new ReadWriteFs({
        root: fixture.sandboxDir,
        allowSymlinks: true,
      });
      const mfsInit = new MountableFs({
        base: new InMemoryFs(),
        mounts: [{ mountPoint: "/tmp", filesystem: rwTmp }],
      });
      initFilesystem(mfsInit, true);
      expect(await mfsInit.exists("/dev/null")).toBe(true);
      expect(await mfsInit.exists("/proc/self/status")).toBe(true);

      // 3. identity.ts & compareFileIdentity across distinct mounts, hardlinks, and aliased RW roots
      const tokA = getFileSystemIdentity(memProto);
      expect(tokA).toBe(getFileSystemIdentity(memProto));
      expect(tokA).not.toBe(getFileSystemIdentity(rwTmp));
      expect(isFileSystemIdentity(tokA)).toBe(true);
      expect(isFileSystemIdentity(Object.create(null) as object)).toBe(false);
      expect(Object.getPrototypeOf(tokA)).toBeNull();
      expect(Object.isFrozen(tokA)).toBe(true);

      const ovRoot1 = nodePath.join(fixture.sandboxDir, "id_ov1");
      const ovRoot2 = nodePath.join(fixture.sandboxDir, "id_ov2");
      const rwRoot1 = nodePath.join(fixture.sandboxDir, "id_rw1");
      fs.mkdirSync(ovRoot1, { recursive: true });
      fs.mkdirSync(ovRoot2, { recursive: true });
      fs.mkdirSync(rwRoot1, { recursive: true });

      const mfsId = new MountableFs({
        base: new InMemoryFs(),
        mounts: [
          { mountPoint: "/m1", filesystem: new InMemoryFs({ "/f": "1" }) },
          { mountPoint: "/m2", filesystem: new InMemoryFs({ "/f": "2" }) },
          {
            mountPoint: "/o1",
            filesystem: new OverlayFs({
              root: ovRoot1,
              mountPoint: "/",
              allowSymlinks: true,
            }),
          },
          {
            mountPoint: "/o2",
            filesystem: new OverlayFs({
              root: ovRoot2,
              mountPoint: "/",
              allowSymlinks: true,
            }),
          },
          {
            mountPoint: "/r1",
            filesystem: new ReadWriteFs({ root: rwRoot1, allowSymlinks: true }),
          },
          {
            mountPoint: "/r1_alias",
            filesystem: new ReadWriteFs({ root: rwRoot1, allowSymlinks: true }),
          },
        ],
      });
      await mfsId.writeFile("/o1/f", "1");
      await mfsId.writeFile("/o2/f", "2");
      await mfsId.writeFile("/r1/f", "1");

      // Distinct InMemoryFs & OverlayFs mounts must never collide on identity
      expect(await compareFileIdentity(mfsId, "/m1/f", "/m2/f")).toBe(
        "different",
      );
      expect(await compareFileIdentity(mfsId, "/o1/f", "/o2/f")).toBe(
        "different",
      );
      // Same-mount hardlink & aliased ReadWriteFs mount must compare "same"
      await mfsId.link("/m1/f", "/m1/f_hl");
      expect(await compareFileIdentity(mfsId, "/m1/f", "/m1/f_hl")).toBe(
        "same",
      );
      expect(await compareFileIdentity(mfsId, "/r1/f", "/r1_alias/f")).toBe(
        "same",
      );
      // Broken & cyclic symlinks stay conservatively "unknown"
      await mfsId.symlink("/missing", "/m1/broken1");
      await mfsId.symlink("/missing2", "/m1/broken2");
      await mfsId.symlink("/m1/cb", "/m1/ca");
      await mfsId.symlink("/m1/ca", "/m1/cb");
      expect(
        await compareFileIdentity(mfsId, "/m1/broken1", "/m1/broken2"),
      ).toBe("unknown");
      expect(await compareFileIdentity(mfsId, "/m1/ca", "/m1/cb")).toBe(
        "unknown",
      );

      fixture.assertOutsideUnchanged("Generator 8 enc-init-id");
    });
  });
});
