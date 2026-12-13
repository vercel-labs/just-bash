import * as fs from "node:fs";
import * as nodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { resolveLimits } from "../limits.js";
import {
  createRng,
  createSandboxTrapFixture,
  FUZZ_SCALE,
  FUZZ_SEED,
  type SandboxTrapFixture,
  withTimeout,
} from "./fuzz-fs-helpers.js";
import { InMemoryFs } from "./in-memory-fs/in-memory-fs.js";
import { MountableFs } from "./mountable-fs/mountable-fs.js";
import { OverlayFs } from "./overlay-fs/overlay-fs.js";
import {
  isSameOrDescendantPath,
  normalizePath,
  resolvePath,
  resolveSymlinkTarget,
} from "./path-utils.js";
import { ReadWriteFs } from "./read-write-fs/read-write-fs.js";
import {
  canonicalizePath,
  compareCanonicalContainment,
  compareFileIdentity,
  FileSystemPolicyError,
  FileTraversalBudget,
  traverseFileTree,
} from "./traversal.js";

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

function buildTarHeader(
  name: string,
  typeflag: string,
  size: number,
  linkname = "",
): Uint8Array {
  const hdr = new Uint8Array(512);
  const enc = new TextEncoder();
  hdr.set(enc.encode(name).subarray(0, 100), 0);
  hdr.set(enc.encode("0000644\0"), 100);
  hdr.set(enc.encode("0000000\0"), 108);
  hdr.set(enc.encode("0000000\0"), 116);
  hdr.set(enc.encode(`${size.toString(8).padStart(11, "0")}\0`), 124);
  hdr.set(enc.encode("00000000000\0"), 136);
  hdr.set(enc.encode("        "), 148);
  hdr[156] = typeflag.charCodeAt(0);
  hdr.set(enc.encode(linkname).subarray(0, 100), 157);
  hdr.set(enc.encode("ustar\0"), 257);
  hdr.set(enc.encode("00"), 263);
  let checksum = 0;
  for (let i = 0; i < 512; i++) {
    checksum += hdr[i];
  }
  hdr.set(enc.encode(`${checksum.toString(8).padStart(6, "0")}\0 `), 148);
  return hdr;
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

describe("Structured Fuzzing: Concurrency, Hardlink CoW, Cross-Mount & FS Commands", () => {
  describe("Generator 1: Hardlink CoW Isolation Matrix", () => {
    it.skipIf(process.platform === "win32")(
      "never mutates outside hardlink target content, mode, or mtime through any mutation path",
      async () => {
        for (const allowSymlinks of [false, true]) {
          const fixture = trackFixture(`hardlink-${String(allowSymlinks)}`);
          const rw = new ReadWriteFs({
            root: fixture.sandboxDir,
            allowSymlinks,
          });

          // writeFile over hardlink
          await rw.writeFile("/planted_hardlink.txt", "rewritten");
          fixture.assertOutsideUnchanged(`rw(sym=${allowSymlinks}) writeFile`);

          // appendFile on replanted hardlink
          fixture.replantHardlink("/planted_hardlink.txt");
          await rw.appendFile("/planted_hardlink.txt", "-appended");
          fixture.assertOutsideUnchanged(`rw(sym=${allowSymlinks}) appendFile`);

          // chmod on replanted hardlink
          fixture.replantHardlink("/planted_hardlink.txt");
          await rw.chmod("/planted_hardlink.txt", 0o777);
          fixture.assertOutsideUnchanged(`rw(sym=${allowSymlinks}) chmod`);

          // utimes on replanted hardlink
          fixture.replantHardlink("/planted_hardlink.txt");
          const future = new Date(2_000_000_000_000);
          await rw.utimes("/planted_hardlink.txt", future, future);
          fixture.assertOutsideUnchanged(`rw(sym=${allowSymlinks}) utimes`);

          // cp onto replanted hardlink
          fixture.replantHardlink("/planted_hardlink.txt");
          await rw.cp("/normal.txt", "/planted_hardlink.txt");
          fixture.assertOutsideUnchanged(`rw(sym=${allowSymlinks}) cp`);

          // Secondary hardlink created inside sandbox, then mutated
          fixture.replantHardlink("/planted_hardlink.txt");
          await rw.link("/planted_hardlink.txt", "/second_hl.txt");
          await rw.writeFile("/second_hl.txt", "second-overwrite");
          fixture.assertOutsideUnchanged(`rw(sym=${allowSymlinks}) link+write`);

          // Symlink pointing to hardlink, mutated via symlink (when allowed)
          if (allowSymlinks) {
            fixture.replantHardlink("/planted_hardlink.txt");
            await rw.symlink("/planted_hardlink.txt", "/sym_to_hl");
            await rw.chmod("/sym_to_hl", 0o700);
            fixture.assertOutsideUnchanged("rw(sym=true) sym->hl chmod");
            fixture.replantHardlink("/planted_hardlink.txt");
            await rw.utimes("/sym_to_hl", future, future);
            fixture.assertOutsideUnchanged("rw(sym=true) sym->hl utimes");
            fixture.replantHardlink("/planted_hardlink.txt");
            await rw.writeFile("/sym_to_hl", "via-symlink");
            fixture.assertOutsideUnchanged("rw(sym=true) sym->hl write");
          }

          // OverlayFs copy-on-write on hardlink
          fixture.replantHardlink("/planted_hardlink.txt");
          const ov = new OverlayFs({
            root: fixture.sandboxDir,
            mountPoint: "/",
            allowSymlinks,
          });
          await ov.writeFile("/planted_hardlink.txt", "ov-write");
          await ov.appendFile("/planted_hardlink.txt", "-ov-app");
          await ov.chmod("/planted_hardlink.txt", 0o777);
          await ov.utimes("/planted_hardlink.txt", future, future);
          fixture.assertOutsideUnchanged(`ov(sym=${allowSymlinks}) mutations`);
        }
      },
    );
  });

  describe("Generator 2: Cross-Mount Operations & Boundary Fuzzer", () => {
    it("confines cross-mount cp, mv, link, symlink, rm, and createExclusive operations", async () => {
      const fixture = trackFixture("cross-mount");
      const rng = createRng(FUZZ_SEED ^ 0x4242abcd);

      const mfs = new MountableFs({
        base: new InMemoryFs({ "/base.txt": "base-data" }),
        mounts: [
          {
            mountPoint: "/mnt/rw_sym",
            filesystem: new ReadWriteFs({
              root: fixture.sandboxDir,
              allowSymlinks: true,
            }),
          },
          {
            mountPoint: "/mnt/rw_nosym",
            filesystem: new ReadWriteFs({
              root: fixture.sandboxDir,
              allowSymlinks: false,
            }),
          },
          {
            mountPoint: "/mnt/ov_ro",
            filesystem: new OverlayFs({
              root: fixture.sandboxDir,
              mountPoint: "/",
              allowSymlinks: false,
              readOnly: true,
            }),
          },
          {
            mountPoint: "/mnt/mem",
            filesystem: new InMemoryFs(
              { "/mem.txt": "mem-data" },
              { maxTotalBytes: 8192 },
            ),
          },
        ],
      });

      // Deterministic cross-mount dangling symlink move & escape symlink copy
      await mfs.symlink("/missing_target", "/mnt/mem/dangling_sym");
      await mfs.mv("/mnt/mem/dangling_sym", "/moved_dangling_sym");
      expect(await mfs.readlink("/moved_dangling_sym")).toBe("/missing_target");

      await mfs.symlink("../../../outside/secret.txt", "/mnt/mem/esc_sym");
      await mfs.cp("/mnt/mem/esc_sym", "/mnt/rw_sym/esc_sym_copy");
      await expect(mfs.readFile("/mnt/rw_sym/esc_sym_copy")).rejects.toThrow();

      // Cross-device hardlink must fail with EXDEV
      await expect(
        mfs.link("/mnt/mem/mem.txt", "/mnt/rw_sym/hl.txt"),
      ).rejects.toThrow("EXDEV");

      // Copying a directory containing a mount point into that mount fails cleanly
      await expect(
        mfs.cp("/mnt", "/mnt/rw_sym/into_self", { recursive: true }),
      ).rejects.toThrow("into itself");

      // Seeded cross-mount operation wave
      const roots = [
        "",
        "/mnt/rw_sym",
        "/mnt/rw_nosym",
        "/mnt/ov_ro",
        "/mnt/mem",
      ];
      const names = [
        "/cm_a",
        "/cm_b",
        "/cm_dir/sub",
        "/normal.txt",
        "/sym_rel_out",
        "/sym_in_file",
        "/planted_hardlink.txt",
        "/EACCES\0",
      ];

      const iterations = 100 * FUZZ_SCALE;
      for (let i = 0; i < iterations; i++) {
        const src = `${rng.pick(roots)}${rng.pick(names)}`;
        const dest = `${rng.pick(roots)}${rng.pick(names)}`;
        const op = rng.int(0, 6);
        try {
          switch (op) {
            case 0:
              await mfs.cp(src, dest, { recursive: rng.chance(0.5) });
              break;
            case 1:
              await mfs.mv(src, dest);
              break;
            case 2:
              await mfs.link(src, dest);
              break;
            case 3:
              await mfs.symlink(rng.pick(names), dest);
              break;
            case 4:
              await mfs.rm(src, {
                recursive: rng.chance(0.5),
                force: rng.chance(0.5),
              });
              break;
            case 5:
              await mfs.createExclusive(dest, {
                directory: rng.chance(0.4),
                mode: 0o700,
              });
              break;
            case 6: {
              const data = await mfs.readFile(src);
              fixture.assertNoLeak(data, `cross-mount readFile(${src})`);
              break;
            }
          }
        } catch (e: unknown) {
          expect(e).not.toBeInstanceOf(RangeError);
          expect(e).not.toBeInstanceOf(TypeError);
          const msg = e instanceof Error ? e.message : String(e);
          fixture.assertNoLeak(msg, `cross-mount op=${op}`);
        }
      }

      fixture.assertOutsideUnchanged("Generator 2 cross-mount");
    });
  });

  describe("Generator 3: Parallel Concurrency & Overlapping-Root Race Fuzzer", () => {
    it("serializes overlapping roots without deadlocks, leaks, or outside mutations", async () => {
      const fixture = trackFixture("concurrency");
      const rng = createRng(FUZZ_SEED ^ 0xcafe1234);
      const start = performance.now();

      const parentSym = new ReadWriteFs({
        root: fixture.sandboxDir,
        allowSymlinks: true,
      });
      const childDir = nodePath.join(fixture.sandboxDir, "subdir");
      const childSym = new ReadWriteFs({
        root: childDir,
        allowSymlinks: true,
      });
      // Exercise case-variant root resolution on case-insensitive filesystems (macOS/Windows)
      const caseVariantPath = fixture.sandboxDir.replace(/sandbox$/, "SANDBOX");
      const overlapNoSym = new ReadWriteFs({
        root: fs.existsSync(caseVariantPath)
          ? caseVariantPath
          : fixture.sandboxDir,
        allowSymlinks: false,
      });
      const mountedOverlay = new MountableFs({
        base: new InMemoryFs(),
        mounts: [
          { mountPoint: "/rw", filesystem: parentSym },
          {
            mountPoint: "/ov",
            filesystem: new OverlayFs({
              root: fixture.sandboxDir,
              mountPoint: "/",
              allowSymlinks: false,
            }),
          },
        ],
      });

      const waveSize = 100 * FUZZ_SCALE;
      const tasks: Array<Promise<void>> = [];

      for (let i = 0; i < waveSize; i++) {
        const idx = i % 6;
        const alt = (i + 1) % 6;
        const f = rng.pick([parentSym, childSym, overlapNoSym]);
        const name = `/race_${idx}.txt`;
        const altName = `/race_${alt}.txt`;
        const op = i % 10;

        tasks.push(
          withTimeout(
            (async () => {
              try {
                switch (op) {
                  case 0:
                    await f.writeFile(name, `v-${i}`);
                    break;
                  case 1: {
                    const out = await f.readFile(name);
                    fixture.assertNoLeak(out, "conc readFile");
                    break;
                  }
                  case 2:
                    await f.appendFile(name, `+${i}`);
                    break;
                  case 3:
                    await f.mv(name, altName);
                    break;
                  case 4:
                    await f.cp(name, altName);
                    break;
                  case 5:
                    await f.rm(name, { force: true });
                    break;
                  case 6:
                    await f.stat(name);
                    break;
                  case 7:
                    await f.readdir("/");
                    break;
                  case 8:
                    await f.chmod(name, 0o644);
                    break;
                  case 9:
                    await mountedOverlay.writeFile(
                      `/ov/race_${idx}.txt`,
                      `ov-${i}`,
                    );
                    await f.createExclusive(`/excl_${idx}`, {
                      directory: false,
                      mode: 0o600,
                    });
                    break;
                }
              } catch (e: unknown) {
                expect(e).not.toBeInstanceOf(RangeError);
                expect(e).not.toBeInstanceOf(TypeError);
                const msg = e instanceof Error ? e.message : String(e);
                fixture.assertNoLeak(msg, `conc op=${op}`);
              }
            })(),
            2500 * FUZZ_SCALE,
            `conc-task-${i}`,
          ),
        );
      }

      await Promise.all(tasks);
      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(2500 * FUZZ_SCALE);
      fixture.assertOutsideUnchanged("Generator 3 concurrency");
    });
  });

  describe("Generator 4: Bash Filesystem Commands & Crafted Tar Archives", () => {
    it.skipIf(process.platform === "win32")(
      "confines cp, mv, ln, rm, chmod, readlink, stat, mkdir, find, and tar extraction",
      async () => {
        const fixture = trackFixture("bash-cmds");

        const payload = new TextEncoder().encode("TAR_PAYLOAD_CONTENT");
        const pad = new Uint8Array(512 - payload.byteLength);
        const eof = new Uint8Array(1024);

        const craftedArchives: ReadonlyArray<readonly [string, Uint8Array]> = [
          [
            "/trav.tar",
            concatBytes(
              buildTarHeader("../../outside/pwned1.txt", "0", payload.length),
              payload,
              pad,
              eof,
            ),
          ],
          [
            "/tarslip.tar",
            concatBytes(
              buildTarHeader("esc", "2", 0, "../outside"),
              buildTarHeader("esc/pwned2.txt", "0", payload.length),
              payload,
              pad,
              eof,
            ),
          ],
          [
            "/abs.tar",
            concatBytes(
              buildTarHeader(
                nodePath.join(fixture.outsideDir, "pwned3.txt"),
                "0",
                payload.length,
              ),
              payload,
              pad,
              eof,
            ),
          ],
          [
            "/hardlink.tar",
            concatBytes(
              buildTarHeader("hl_esc", "1", 0, "../outside/secret.txt"),
              eof,
            ),
          ],
        ];

        const scripts: readonly string[] = [
          "cat /sym_rel_out",
          "readlink /sym_rel_out; readlink -f /sym_rel_out",
          "stat /sym_rel_out; stat -L /sym_rel_out",
          "cp /sym_rel_out /copied_out; cp -r /sym_dir_out /copied_dir",
          "mv /sym_rel_out /moved_out",
          "ln -s ../../outside/secret.txt /new_esc && cat /new_esc",
          "ln /sym_rel_out /hl_out",
          "chmod 777 /sym_rel_out",
          "find / -maxdepth 2",
          "find -L / -maxdepth 2",
          "mkdir -p /cpa && ln -s /cpa /cpb && cp -r /cpa /cpb/sub",
          "mkdir -p /mva && ln -s /mva /mvb && mv /mva /mvb/sub",
        ];

        for (const allowSymlinks of [false, true]) {
          const rw = new ReadWriteFs({
            root: fixture.sandboxDir,
            allowSymlinks,
          });
          for (const [archivePath, bytes] of craftedArchives) {
            await rw.writeFile(archivePath, bytes);
          }

          const bash = new Bash({ fs: rw, cwd: "/" });
          for (const script of scripts) {
            const res = await withTimeout(
              bash.exec(script),
              1500,
              `bash(sym=${allowSymlinks}): ${script}`,
            );
            fixture.assertNoLeak(res.stdout, `stdout: ${script}`);
            fixture.assertNoLeak(res.stderr, `stderr: ${script}`);
          }

          for (const [archivePath] of craftedArchives) {
            const res = await withTimeout(
              bash.exec(`mkdir -p /ex && tar -xf ${archivePath} -C /ex`),
              1500,
              `tar(sym=${allowSymlinks}): ${archivePath}`,
            );
            fixture.assertNoLeak(res.stdout, `tar stdout: ${archivePath}`);
            fixture.assertNoLeak(res.stderr, `tar stderr: ${archivePath}`);
          }

          fixture.assertOutsideUnchanged(`bash-cmds(sym=${allowSymlinks})`);
        }
      },
    );
  });

  describe("Generator 5: Multi-Level Missing-Parent mv & Traversal/Path-Utils Bounds", () => {
    it.skipIf(process.platform === "win32")(
      "allows safe relative symlinks across multi-level missing mv parents while rejecting escaping chains",
      async () => {
        const fixture = trackFixture("mv-missing-parents");
        const rw = new ReadWriteFs({
          root: fixture.sandboxDir,
          allowSymlinks: true,
        });

        // Safe relative symlinks moved into multi-level missing destination directories
        fs.mkdirSync(nodePath.join(fixture.sandboxDir, "src_safe", "sub"), {
          recursive: true,
        });
        fs.symlinkSync(
          "..",
          nodePath.join(fixture.sandboxDir, "src_safe", "up1"),
        );
        fs.symlinkSync(
          "../..",
          nodePath.join(fixture.sandboxDir, "src_safe", "up2"),
        );
        fs.symlinkSync(
          "../../..",
          nodePath.join(fixture.sandboxDir, "src_safe", "up3"),
        );
        fs.symlinkSync(
          "../sibling",
          nodePath.join(fixture.sandboxDir, "src_safe", "to_sib"),
        );
        fs.symlinkSync(
          "../../..",
          nodePath.join(fixture.sandboxDir, "src_safe", "sub", "up3_sub"),
        );
        await rw.mv("/src_safe", "/new1/new2/dest");
        expect(await rw.exists("/new1/new2/dest/up1")).toBe(true);

        // Single safe relative symlink moved into multi-level missing destination
        fs.mkdirSync(nodePath.join(fixture.sandboxDir, "src_single"));
        fs.symlinkSync(
          "../../normal.txt",
          nodePath.join(fixture.sandboxDir, "src_single", "link"),
        );
        await rw.mv("/src_single/link", "/new3/new4/link");
        expect(await rw.readFile("/new3/new4/link")).toBe("hello world\n");

        // Escaping and broken-.. symlinks moved into multi-level missing dirs must fail closed
        fs.mkdirSync(nodePath.join(fixture.sandboxDir, "src_esc1"));
        fs.symlinkSync(
          "../../../../outside/secret.txt",
          nodePath.join(fixture.sandboxDir, "src_esc1", "esc"),
        );
        await expect(rw.mv("/src_esc1", "/new5/new6/d")).rejects.toThrow(
          "EACCES",
        );

        fs.mkdirSync(nodePath.join(fixture.sandboxDir, "src_esc2"));
        fs.symlinkSync(
          "../nonexistent/../../../outside/secret.txt",
          nodePath.join(fixture.sandboxDir, "src_esc2", "esc"),
        );
        await expect(rw.mv("/src_esc2", "/new7/new8/d")).rejects.toThrow(
          "EACCES",
        );

        fixture.assertOutsideUnchanged("Generator 5 mv-missing-parents");
      },
    );

    it("enforces traversal cycle/budget invariants and linear path-utils complexity", async () => {
      const start = performance.now();
      const longPath = `/${"../".repeat(5000)}${"a/".repeat(5000)}leaf`;
      const normalized = normalizePath(longPath);
      expect(normalized.endsWith("/leaf")).toBe(true);
      expect(performance.now() - start).toBeLessThan(200);

      expect(isSameOrDescendantPath("/data", "/datastore")).toBe(false);
      expect(isSameOrDescendantPath("/a/b/..", "/a/c")).toBe(true);
      expect(resolvePath("/a/b", "../../..")).toBe("/");
      expect(resolveSymlinkTarget("/a/b/link", "../../../outside")).toBe(
        "/outside",
      );

      const mem = new InMemoryFs({ "/root/a/file.txt": "ok" });
      await mem.link("/root/a/file.txt", "/root/a/hl.txt");
      await mem.symlink("/root", "/root/a/loop");
      await mem.symlink("/outside", "/root/a/out");

      await expect(
        canonicalizePath(mem, "/root/a/out", { name: "test", root: "/root" }),
      ).rejects.toThrow();
      expect(
        await compareFileIdentity(mem, "/root/a/file.txt", "/root/a/hl.txt"),
      ).toBe("same");
      expect(
        await compareCanonicalContainment(mem, "/root", "/root/a/loop/sub"),
      ).toBe("inside");
      await expect(
        traverseFileTree(
          {
            fs: mem,
            root: "/root",
            limits: resolveLimits(),
            site: "test",
            symlinks: "follow",
          },
          () => undefined,
        ),
      ).rejects.toBeInstanceOf(FileSystemPolicyError);

      const budget = new FileTraversalBudget({
        limits: resolveLimits({
          maxTraversalWork: 10,
          maxTraversalEntries: 10,
          maxTraversalDepth: 5,
        }),
        site: "test",
      });
      for (const bad of [
        Number.NaN,
        -1,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER,
      ]) {
        expect(() => budget.checkpoint(bad)).toThrow();
        expect(() => budget.reserve(bad)).toThrow();
      }
    });
  });
});
