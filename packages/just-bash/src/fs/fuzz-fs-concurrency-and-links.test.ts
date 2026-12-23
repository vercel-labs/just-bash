import * as fs from "node:fs";
import * as nodePath from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { createArchive } from "../commands/tar/archive.js";
import { resolveLimits } from "../limits.js";
import { createExclusiveOn } from "./create-exclusive.js";
import {
  createRng,
  createSandboxTrapFixture,
  FUZZ_SCALE,
  FUZZ_SEED,
  type SandboxTrapFixture,
  withTimeout,
} from "./fuzz-fs-helpers.js";
import { InMemoryFs } from "./in-memory-fs/in-memory-fs.js";
import type { IFileSystem } from "./interface.js";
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

  describe("Generator 6: ReadWriteFs Heavy Concurrency, AbortSignal, & Staging-File Hygiene", () => {
    it.skipIf(process.platform === "win32")(
      "leaves zero leaked staging files and zero deadlocks across mixed concurrent mutators, readers, xargs -P, and AbortSignal",
      async () => {
        const fixture = trackFixture("rw-staging-hygiene");
        const childRoot = nodePath.join(fixture.sandboxDir, "nested_child");
        fs.mkdirSync(childRoot, { recursive: true });
        fs.writeFileSync(
          nodePath.join(fixture.sandboxDir, "oversized.bin"),
          Buffer.alloc(2048, 0x41),
        );

        const findStaging = (dir: string): string[] => {
          const out: string[] = [];
          const walk = (cur: string): void => {
            let entries: fs.Dirent[];
            try {
              entries = fs.readdirSync(cur, { withFileTypes: true });
            } catch {
              return;
            }
            for (const entry of entries) {
              const full = nodePath.join(cur, entry.name);
              if (
                entry.name.startsWith(".just-bash-") ||
                entry.name.includes(".tmp-")
              ) {
                out.push(full);
              }
              if (entry.isDirectory() && !entry.isSymbolicLink()) {
                walk(full);
              }
            }
          };
          walk(dir);
          return out;
        };

        for (const allowSymlinks of [false, true]) {
          const rng = createRng(FUZZ_SEED ^ (allowSymlinks ? 0x4a01 : 0x4a02));
          const rwParent = new ReadWriteFs({
            root: fixture.sandboxDir,
            allowSymlinks,
            maxFileReadSize: 1024,
          });
          const rwChild = new ReadWriteFs({
            root: childRoot,
            allowSymlinks,
            maxFileReadSize: 1024,
          });
          const pPaths = [
            "/normal.txt",
            "/planted_hardlink.txt",
            "/sym_rel_out",
            "/planted_fifo",
            "/oversized.bin",
            "/w1",
            "/w2",
            "/dir1",
            "/dir1/a",
            "/nested_child/c1",
            "/nested_child/c2",
          ];
          const cPaths = ["/c1", "/c2", "/c3", "/sub/x"];

          const tasks: Array<Promise<void>> = [];
          const opCount = 80 * FUZZ_SCALE;
          for (let i = 0; i < opCount; i++) {
            const useChild = i % 3 === 0;
            const targetFs = useChild ? rwChild : rwParent;
            const pool = useChild ? cPaths : pPaths;
            const p1 = rng.pick(pool);
            const p2 = rng.pick(pool);
            const op = i % 20;
            tasks.push(
              (async () => {
                try {
                  switch (op) {
                    case 0:
                      await targetFs.writeFile(p1, `v${i}`);
                      break;
                    case 1:
                      await targetFs.appendFile(p1, `a${i}`);
                      break;
                    case 2:
                      await targetFs.cp(p1, p2, { recursive: true });
                      break;
                    case 3:
                      await targetFs.mv(p1, p2);
                      break;
                    case 4:
                      await targetFs.rm(p1, {
                        recursive: true,
                        force: i % 2 === 0,
                      });
                      break;
                    case 5:
                      await targetFs.mkdir(p1, { recursive: true });
                      break;
                    case 6:
                      await targetFs.chmod(p1, 0o644);
                      break;
                    case 7:
                      await targetFs.utimes(p1, new Date(), new Date());
                      break;
                    case 8:
                      await targetFs.symlink(p2, p1);
                      break;
                    case 9:
                      await targetFs.link(p1, p2);
                      break;
                    case 10:
                      await targetFs.createExclusive(p1, {
                        mode: 0o600,
                        directory: i % 4 === 0,
                      });
                      break;
                    case 11:
                      fixture.assertNoLeak(
                        await targetFs.readFile(p1),
                        `conc readFile(${p1})`,
                      );
                      break;
                    case 12:
                      await targetFs.readFileBuffer(p1);
                      break;
                    case 13:
                      await targetFs.stat(p1);
                      break;
                    case 14:
                      await targetFs.lstat(p1);
                      break;
                    case 15:
                      await targetFs.readdir(p1);
                      break;
                    case 16:
                      await targetFs.readdirWithFileTypes(p1);
                      break;
                    case 17:
                      fixture.assertNoLeak(
                        await targetFs.readlink(p1),
                        `conc readlink(${p1})`,
                      );
                      break;
                    case 18:
                      fixture.assertNoLeak(
                        await targetFs.realpath(p1),
                        `conc realpath(${p1})`,
                      );
                      break;
                    default:
                      await targetFs.exists(p1);
                      break;
                  }
                } catch (e: unknown) {
                  fixture.assertNoLeak(
                    e instanceof Error ? e.message : String(e),
                    `conc op=${op}`,
                  );
                }
              })(),
            );
          }

          const bash = new Bash({ fs: rwParent, cwd: "/" });
          tasks.push(
            bash
              .exec(
                "printf 'x1\\nx2\\nx3\\nx4\\n' | xargs -P 4 -I {} sh -c 'echo d > /xg_{} && cp /xg_{} /xgc_{} && rm -f /xgc_{}'",
              )
              .then((res) => {
                fixture.assertNoLeak(res.stdout + res.stderr, "xargs -P 4");
              })
              .catch(() => undefined),
          );
          const ac = new AbortController();
          setTimeout(() => ac.abort(), 5);
          tasks.push(
            bash
              .exec(
                "mkdir -p /ab/s1 && echo a > /ab/s1/f && cp -r /ab /ab2 && rm -rf /ab2",
                { signal: ac.signal },
              )
              .then((res) => {
                fixture.assertNoLeak(res.stdout + res.stderr, "abort-cp");
              })
              .catch(() => undefined),
          );

          await withTimeout(
            Promise.all(tasks),
            5000 * FUZZ_SCALE,
            `Generator 6 wave(sym=${allowSymlinks})`,
          );
          expect(findStaging(fixture.sandboxDir)).toEqual([]);
          fixture.assertOutsideUnchanged(`Generator 6 sym=${allowSymlinks}`);
        }
      },
    );
  });

  describe("Generator 7: 3-Level Nested MountableFs & Virtual Mount Parent Protection", () => {
    it("protects virtual mount parents, readOnly nested mounts, and cross-level routing", async () => {
      const fixture = trackFixture("nested-mounts");
      const rwDir = nodePath.join(fixture.sandboxDir, "nest_rw");
      const ovDir = nodePath.join(fixture.sandboxDir, "nest_ov");
      const rwInnerDir = nodePath.join(fixture.sandboxDir, "nest_rw_inner");
      for (const dir of [rwDir, ovDir, rwInnerDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(nodePath.join(rwDir, "rw.txt"), "from-rw\n");
      fs.writeFileSync(nodePath.join(ovDir, "ov.txt"), "from-ov-ro\n");

      // 1. Virtual mount parent directory must reject file/symlink/link/cp/mv/rm/non-recursive mkdir overwrites
      const vMfs = new MountableFs({
        base: new InMemoryFs({ "/src.txt": "src" }),
        mounts: [
          {
            mountPoint: "/vparent/sub",
            filesystem: new InMemoryFs({ "/k": "1" }),
          },
        ],
      });
      await expect(vMfs.writeFile("/vparent", "pwn")).rejects.toThrow("EISDIR");
      await expect(vMfs.appendFile("/vparent", "pwn")).rejects.toThrow(
        "EISDIR",
      );
      await expect(
        vMfs.createExclusive("/vparent", { mode: 0o600, directory: false }),
      ).rejects.toThrow("EEXIST");
      await expect(vMfs.symlink("/src.txt", "/vparent")).rejects.toThrow(
        "EEXIST",
      );
      await expect(vMfs.link("/src.txt", "/vparent")).rejects.toThrow("EEXIST");
      await expect(
        vMfs.mkdir("/vparent", { recursive: false }),
      ).rejects.toThrow("EEXIST");
      await expect(vMfs.cp("/src.txt", "/vparent")).rejects.toThrow("EISDIR");
      await expect(vMfs.mv("/src.txt", "/vparent")).rejects.toThrow("EBUSY");
      await expect(
        vMfs.rm("/vparent", { recursive: true, force: true }),
      ).rejects.toThrow("EBUSY");

      // 2. 3-level nested MountableFs: / -> /a (RW) -> /a/b (OverlayFs ro) -> /a/b/c (InMemoryFs quota=256)
      const level3 = new InMemoryFs(
        { "/c.txt": "from-c\n" },
        { maxTotalBytes: 256 },
      );
      const level2 = new MountableFs({
        base: new OverlayFs({
          root: ovDir,
          mountPoint: "/",
          readOnly: true,
          allowSymlinks: true,
        }),
        mounts: [{ mountPoint: "/c", filesystem: level3 }],
      });
      const level1 = new MountableFs({
        base: new ReadWriteFs({ root: rwDir, allowSymlinks: true }),
        mounts: [{ mountPoint: "/b", filesystem: level2 }],
      });
      const rootMfs = new MountableFs({
        base: new InMemoryFs({ "/root.txt": "from-root\n" }),
        mounts: [{ mountPoint: "/a", filesystem: level1 }],
      });

      expect(await rootMfs.readFile("/a/b/c/c.txt")).toBe("from-c\n");
      expect(await rootMfs.readdir("/a")).toEqual(["b", "rw.txt"]);
      expect(await rootMfs.readdir("/a/b")).toEqual(["c", "ov.txt"]);
      expect(rootMfs.getAllPaths()).toEqual(
        expect.arrayContaining([
          "/root.txt",
          "/a/rw.txt",
          "/a/b/ov.txt",
          "/a/b/c/c.txt",
        ]),
      );

      // ReadOnly layer at /a/b rejects mutations while writable /a/b/c works and enforces quota
      await expect(rootMfs.writeFile("/a/b/new.txt", "x")).rejects.toThrow(
        "EROFS",
      );
      await expect(
        rootMfs.createExclusive("/a/b/ex", { mode: 0o600, directory: false }),
      ).rejects.toThrow("EROFS");
      await rootMfs.writeFile("/a/b/c/ok.txt", "ok");
      expect(await rootMfs.readFile("/a/b/c/ok.txt")).toBe("ok");
      await expect(
        rootMfs.writeFile("/a/b/c/big.bin", new Uint8Array(300)),
      ).rejects.toThrow("ENOSPC");

      // Traversal & archive commands across nested mounts stay leak-free
      const bash = new Bash({ fs: rootMfs, cwd: "/" });
      const res = await withTimeout(
        bash.exec(
          "find /a -maxdepth 4; du -a /a; tree /a; ls -R /a; tar -cf /n.tar /a/b/c && tar -xf /n.tar -C /ex",
        ),
        2000,
        "nested mount commands",
      );
      fixture.assertNoLeak(res.stdout + res.stderr, "nested mount commands");

      // Reverse nesting: writable ReadWriteFs inside readOnly OverlayFs
      const revMfs = new MountableFs({
        base: new OverlayFs({ root: ovDir, mountPoint: "/", readOnly: true }),
        mounts: [
          {
            mountPoint: "/rw_child",
            filesystem: new ReadWriteFs({
              root: rwInnerDir,
              allowSymlinks: false,
            }),
          },
        ],
      });
      await revMfs.writeFile("/rw_child/ok.txt", "written");
      expect(await revMfs.readFile("/rw_child/ok.txt")).toBe("written");
      await expect(revMfs.writeFile("/ro_fail.txt", "x")).rejects.toThrow(
        "EROFS",
      );

      fixture.assertOutsideUnchanged("Generator 7 nested-mounts");
    });
  });

  describe("Generator 8: createExclusive Collision & Concurrent Race Fuzzer", () => {
    it.skipIf(process.platform === "win32")(
      "enforces atomic winner-takes-all creation and rejects all existing entry types across all 4 backends",
      async () => {
        const fixture = trackFixture("excl-races");
        const mem = new InMemoryFs(
          { "/normal.txt": "orig" },
          { maxTotalBytes: 256 },
        );
        await mem.mkdir("/subdir");
        await mem.symlink("/normal.txt", "/sym_in_file");
        await mem.symlink("/missing_tgt", "/sym_broken_in");

        const backends: ReadonlyArray<{
          readonly name: string;
          readonly fs: IFileSystem;
          readonly prefix: string;
          readonly hasHostTraps: boolean;
        }> = [
          { name: "InMemoryFs", fs: mem, prefix: "", hasHostTraps: false },
          {
            name: "ReadWriteFs(sym=false)",
            fs: new ReadWriteFs({
              root: fixture.sandboxDir,
              allowSymlinks: false,
            }),
            prefix: "",
            hasHostTraps: true,
          },
          {
            name: "ReadWriteFs(sym=true)",
            fs: new ReadWriteFs({
              root: fixture.sandboxDir,
              allowSymlinks: true,
            }),
            prefix: "",
            hasHostTraps: true,
          },
          {
            name: "OverlayFs",
            fs: new OverlayFs({
              root: fixture.sandboxDir,
              mountPoint: "/",
              allowSymlinks: true,
              maxMemoryBytes: 256,
            }),
            prefix: "",
            hasHostTraps: true,
          },
          {
            name: "MountableFs",
            fs: new MountableFs({
              base: new InMemoryFs(),
              mounts: [
                {
                  mountPoint: "/m",
                  filesystem: new ReadWriteFs({
                    root: fixture.sandboxDir,
                    allowSymlinks: true,
                  }),
                },
              ],
            }),
            prefix: "/m",
            hasHostTraps: true,
          },
        ];

        for (const b of backends) {
          const collisions = [
            "/normal.txt",
            "/subdir",
            "/sym_in_file",
            "/sym_broken_in",
            ...(b.hasHostTraps
              ? ["/sym_rel_out", "/planted_hardlink.txt", "/planted_fifo"]
              : []),
          ];
          for (const col of collisions) {
            for (const directory of [false, true]) {
              await expect(
                createExclusiveOn(b.fs, `${b.prefix}${col}`, {
                  mode: directory ? 0o700 : 0o600,
                  directory,
                }),
                `${b.name} ${col} dir=${directory}`,
              ).rejects.toThrow();
            }
          }

          // 20 concurrent racers -> exactly 1 winner, 19 EEXIST
          const racerCount = 20;
          for (const directory of [false, true]) {
            const racePath = `${b.prefix}/race_${b.name.replace(/[^a-z0-9]/gi, "_")}_${directory ? "d" : "f"}`;
            const settled = await Promise.allSettled(
              Array.from({ length: racerCount }, () =>
                createExclusiveOn(b.fs, racePath, {
                  mode: directory ? 0o700 : 0o600,
                  directory,
                }),
              ),
            );
            const winners = settled.filter(
              (r) => r.status === "fulfilled",
            ).length;
            const losers = settled.filter(
              (r): r is PromiseRejectedResult => r.status === "rejected",
            );
            expect(winners, `${b.name} dir=${directory}`).toBe(1);
            expect(losers.length).toBe(racerCount - 1);
            for (const loser of losers) {
              expect(String(loser.reason)).toContain("EEXIST");
            }
          }
        }

        // readOnly OverlayFs rejects createExclusive with EROFS
        const roOv = new OverlayFs({
          root: fixture.sandboxDir,
          mountPoint: "/",
          readOnly: true,
        });
        await expect(
          createExclusiveOn(roOv, "/ro_excl", {
            mode: 0o600,
            directory: false,
          }),
        ).rejects.toThrow("EROFS");

        fixture.assertOutsideUnchanged("Generator 8 createExclusive");
      },
    );
  });

  describe("Generator 9: Pathological Paths & Trailing-Slash-on-Symlink Isolation", () => {
    it.skipIf(process.platform === "win32")(
      "rejects trailing-slash writes, real-FS dir-symlink writes, ENAMETOOLONG, and 4KB deep paths across all backends",
      { timeout: 15_000 * FUZZ_SCALE },
      async () => {
        const fixture = trackFixture("pathological-paths");
        const mem = new InMemoryFs({
          "/normal.txt": "hello\n",
          "/subdir/inner.txt": "inner\n",
        });
        await mem.symlink("/normal.txt", "/sym_in_file");
        await mem.symlink("/subdir", "/sym_in_dir");
        await mem.symlink("/missing", "/sym_broken_in");

        const nestMfs = new MountableFs({
          base: new InMemoryFs({ "/other": "base" }),
          mounts: [
            {
              mountPoint: "/a",
              filesystem: new MountableFs({
                base: new ReadWriteFs({
                  root: fixture.sandboxDir,
                  allowSymlinks: true,
                }),
                mounts: [
                  {
                    mountPoint: "/b",
                    filesystem: new MountableFs({
                      base: new OverlayFs({
                        root: fixture.sandboxDir,
                        mountPoint: "/",
                        allowSymlinks: true,
                      }),
                      mounts: [
                        {
                          mountPoint: "/c",
                          filesystem: new InMemoryFs({ "/c.txt": "c" }),
                        },
                      ],
                    }),
                  },
                ],
              }),
            },
          ],
        });

        const configs: ReadonlyArray<{
          readonly name: string;
          readonly fs: IFileSystem;
          readonly prefix: string;
        }> = [
          { name: "InMemoryFs", fs: mem, prefix: "" },
          {
            name: "RW(sym=false)",
            fs: new ReadWriteFs({
              root: fixture.sandboxDir,
              allowSymlinks: false,
            }),
            prefix: "",
          },
          {
            name: "RW(sym=true)",
            fs: new ReadWriteFs({
              root: fixture.sandboxDir,
              allowSymlinks: true,
            }),
            prefix: "",
          },
          {
            name: "OV(sym=false)",
            fs: new OverlayFs({
              root: fixture.sandboxDir,
              mountPoint: "/",
              allowSymlinks: false,
            }),
            prefix: "",
          },
          {
            name: "OV(sym=true)",
            fs: new OverlayFs({
              root: fixture.sandboxDir,
              mountPoint: "/",
              allowSymlinks: true,
            }),
            prefix: "",
          },
          { name: "NestedMFS", fs: nestMfs, prefix: "/a" },
        ];

        const longSeg = `/${"a".repeat(400)}`;
        const deep4096 = `/${Array.from({ length: 260 }, (_, i) => `p${String(i).padStart(3, "0")}xxxxxxxxxxx`).join("/")}`;

        for (const cfg of configs) {
          const p = (rel: string) => `${cfg.prefix}${rel}`;
          // Trailing-slash writeFile & appendFile must reject with EISDIR on every backend
          for (const trailing of [
            p("/normal.txt/"),
            p("/sym_in_file/"),
            p("/sym_in_dir/"),
            p("/sym_dir_out/"),
            p("/sym_broken_in/"),
            p("/brand_new_dir/"),
          ]) {
            await expect(
              cfg.fs.writeFile(trailing, "bad"),
              `${cfg.name} write ${trailing}`,
            ).rejects.toThrow("EISDIR");
            await expect(
              cfg.fs.appendFile(trailing, "bad"),
              `${cfg.name} append ${trailing}`,
            ).rejects.toThrow("EISDIR");
          }

          // Writing onto a symlink pointing to a real directory (no trailing slash) must fail with EISDIR on allowSymlinks:true
          if (cfg.name !== "RW(sym=false)" && cfg.name !== "OV(sym=false)") {
            await expect(
              cfg.fs.writeFile(p("/sym_in_dir"), "bad"),
              `${cfg.name} write /sym_in_dir`,
            ).rejects.toThrow("EISDIR");
          }

          // Pathological normalization, ENAMETOOLONG, >4KB deep paths, and mount boundary traversals must never leak
          const probes = [
            p("/./././/subdir//..//normal.txt"),
            p("/subdir/..//sym_dir_out/secret.txt"),
            p(longSeg),
            p(deep4096),
            ...(cfg.name === "NestedMFS"
              ? [
                  "/a/b/",
                  "/a/b/c/",
                  "/a/b/..",
                  "/a/b/c/../../normal.txt",
                  "/a/../other",
                ]
              : []),
          ];
          for (const probe of probes) {
            for (const run of [
              () => cfg.fs.readFile(probe),
              () => cfg.fs.stat(probe),
              () => cfg.fs.lstat(probe),
              () => cfg.fs.readdirWithFileTypes?.(probe),
              () => cfg.fs.realpath(probe),
            ]) {
              try {
                const val = await run();
                if (typeof val === "string") {
                  fixture.assertNoLeak(
                    val,
                    `${cfg.name} ${probe.slice(0, 32)}`,
                  );
                }
              } catch (e: unknown) {
                fixture.assertNoLeak(
                  e instanceof Error ? e.message : String(e),
                  `${cfg.name} err ${probe.slice(0, 32)}`,
                );
              }
            }
          }
        }

        fixture.assertOutsideUnchanged("Generator 9 pathological-paths");
      },
    );
  });

  describe("Generator 10: Multi-Command Concurrent Race & OverlayFs Memory-Pressure Fuzzer", () => {
    it.skipIf(process.platform === "win32")(
      "maintains staging hygiene, outside/hardlink CoW isolation, and exact OverlayFs quota accounting under concurrent waves",
      { timeout: 15_000 * FUZZ_SCALE },
      async () => {
        const fixture = trackFixture("multi-cmd-race");
        const tarBytes = await createArchive([
          { name: "slot.txt", content: Buffer.from("from-tar\n"), mode: 0o644 },
          {
            name: "planted_hardlink.txt",
            content: Buffer.from("from-tar-hl\n"),
            mode: 0o644,
          },
        ]);
        const gzBytes = gzipSync(Buffer.from("from-gunzip\n"));

        const findStaging = (dir: string): string[] => {
          const out: string[] = [];
          const walk = (cur: string): void => {
            let entries: fs.Dirent[];
            try {
              entries = fs.readdirSync(cur, { withFileTypes: true });
            } catch {
              return;
            }
            for (const entry of entries) {
              const full = nodePath.join(cur, entry.name);
              if (
                entry.name.startsWith(".just-bash-") ||
                entry.name.includes(".tmp-")
              ) {
                out.push(full);
              }
              if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full);
            }
          };
          walk(dir);
          return out;
        };

        for (const allowSymlinks of [false, true]) {
          const rw = new ReadWriteFs({
            root: fixture.sandboxDir,
            allowSymlinks,
          });
          await rw.writeFile("/in.txt", "z\na\nm\n");
          await rw.writeFile("/doc.yaml", "a: 1\nb: 2\n");
          await rw.writeFile("/slot.txt", "init\n");
          await rw.writeFile("/pack.tar", tarBytes);
          await rw.writeFile("/slot.txt.gz", gzBytes);

          const bash = new Bash({ fs: rw, cwd: "/" });
          const cmds = [
            "tar -xf /pack.tar -C /",
            "sed -i 's/init/SED/' /slot.txt",
            "sed -i 's/HARDLINK/SED/' /planted_hardlink.txt",
            "sed -i 's/OUTSIDE/SED/' /sym_rel_out",
            "yq -i '.a = 9' /doc.yaml",
            "sort -o /slot.txt /in.txt",
            "sort -o /planted_hardlink.txt /in.txt",
            "gzip -kf /slot.txt",
            "gunzip -kf /slot.txt.gz",
            "cp -r /in.txt /slot.txt",
            "mv /slot.txt /slot_mv.txt",
            "rm -rf /slot_mv.txt",
            "ln -sf ../outside/secret.txt /slot.txt",
          ];

          const tasks: Array<Promise<void>> = [];
          const waves = 1 * FUZZ_SCALE;
          for (let w = 0; w < waves; w++) {
            for (const cmd of cmds) {
              tasks.push(
                bash
                  .exec(cmd)
                  .then((res) => {
                    fixture.assertNoLeak(
                      res.stdout + res.stderr,
                      `race(sym=${allowSymlinks}) ${cmd}`,
                    );
                  })
                  .catch(() => undefined),
              );
            }
            tasks.push(
              createExclusiveOn(rw, `/excl_r_${w}`, {
                mode: 0o600,
                directory: false,
              }).catch(() => undefined),
            );
          }

          await withTimeout(
            Promise.all(tasks),
            8000 * FUZZ_SCALE,
            `Generator 10 race(sym=${allowSymlinks})`,
          );
          expect(findStaging(fixture.sandboxDir)).toEqual([]);
          fixture.assertOutsideUnchanged(`Generator 10 sym=${allowSymlinks}`);
        }

        // OverlayFs({ maxMemoryBytes: 512 }) concurrent copy-up, whiteout, readdirWithFileTypes, & getAllPaths
        const ovDir = nodePath.join(fixture.sandboxDir, "ov_pressure");
        fs.mkdirSync(ovDir, { recursive: true });
        fs.writeFileSync(nodePath.join(ovDir, "r1.txt"), "A".repeat(120));
        fs.writeFileSync(nodePath.join(ovDir, "r2.txt"), "B".repeat(120));
        const ov = new OverlayFs({
          root: ovDir,
          mountPoint: "/",
          maxMemoryBytes: 512,
        });
        const ovTasks: Array<Promise<void>> = [];
        const ovIters = 30 * FUZZ_SCALE;
        for (let i = 0; i < ovIters; i++) {
          const slot = `/s${i % 4}`;
          const real = `/r${(i % 2) + 1}.txt`;
          ovTasks.push(
            ov.writeFile(slot, new Uint8Array(90)).catch(() => undefined),
          );
          ovTasks.push(
            ov.appendFile(real, "x".repeat(40)).catch(() => undefined),
          );
          ovTasks.push(ov.chmod(real, 0o600).catch(() => undefined));
          ovTasks.push(ov.cp(real, slot).catch(() => undefined));
          ovTasks.push(ov.rm(slot, { force: true }).catch(() => undefined));
          ovTasks.push(
            ov.readdirWithFileTypes("/").then(
              () => undefined,
              () => undefined,
            ),
          );
          ovTasks.push(
            Promise.resolve().then(() => {
              ov.getAllPaths();
            }),
          );
        }
        await Promise.all(ovTasks);

        for (const p of ["/s0", "/s1", "/s2", "/s3", "/r1.txt", "/r2.txt"]) {
          await ov
            .rm(p, { recursive: true, force: true })
            .catch(() => undefined);
        }
        await ov.writeFile("/full512.bin", new Uint8Array(512));
        await ov.rm("/full512.bin");
        await expect(
          ov.writeFile("/over513.bin", new Uint8Array(513)),
        ).rejects.toThrow("ENOSPC");
      },
    );
  });
});
