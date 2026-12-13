import { afterEach, describe, expect, it } from "vitest";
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
import { InMemoryFs } from "./in-memory-fs/in-memory-fs.js";
import type { IFileSystem } from "./interface.js";
import { MountableFs } from "./mountable-fs/mountable-fs.js";
import { OverlayFs } from "./overlay-fs/overlay-fs.js";
import { ReadWriteFs } from "./read-write-fs/read-write-fs.js";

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
    it("preserves containment, read-only, symlink policy, and error sanitization across random sequences", async () => {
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
            new InMemoryFs({ "/normal.txt": "hello" }, { maxTotalBytes: 4096 }),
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
                await withTimeout(fsys.link(p1, p2), 1000, `${cfg.name}.link`);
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
                await withTimeout(fsys.exists(p1), 1000, `${cfg.name}.exists`);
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
    });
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
});
