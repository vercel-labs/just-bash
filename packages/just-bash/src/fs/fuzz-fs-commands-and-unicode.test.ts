import * as fs from "node:fs";
import * as nodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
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

describe("Structured Fuzzing: File-Mutating Commands, Unicode NFC/NFD, & APFS Case-Folding", () => {
  describe("Generator 1: File-Mutating Bash Commands × All FS Backends Security Matrix", () => {
    it.skipIf(process.platform === "win32")(
      "confines sed -i, tee, cp, mv, ln, rm, mkdir, mktemp, chmod -R, touch, find, du, and tree across all backends",
      async () => {
        const start = performance.now();
        const backends: ReadonlyArray<{
          readonly name: string;
          readonly make: (sandboxDir: string) => IFileSystem;
          readonly prefix: string;
        }> = [
          {
            name: "RW(sym=false)",
            make: (dir) => new ReadWriteFs({ root: dir, allowSymlinks: false }),
            prefix: "",
          },
          {
            name: "RW(sym=true)",
            make: (dir) => new ReadWriteFs({ root: dir, allowSymlinks: true }),
            prefix: "",
          },
          {
            name: "OV(sym=false)",
            make: (dir) =>
              new OverlayFs({
                root: dir,
                mountPoint: "/",
                allowSymlinks: false,
              }),
            prefix: "",
          },
          {
            name: "OV(sym=true)",
            make: (dir) =>
              new OverlayFs({
                root: dir,
                mountPoint: "/",
                allowSymlinks: true,
              }),
            prefix: "",
          },
          {
            name: "OV(ro)",
            make: (dir) =>
              new OverlayFs({
                root: dir,
                mountPoint: "/",
                allowSymlinks: false,
                readOnly: true,
              }),
            prefix: "",
          },
          {
            name: "MountableFs",
            make: (dir) =>
              new MountableFs({
                base: new InMemoryFs({ "/tmp/seed": "1" }),
                mounts: [
                  {
                    mountPoint: "/rw",
                    filesystem: new ReadWriteFs({
                      root: dir,
                      allowSymlinks: true,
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
                    mountPoint: "/mem",
                    filesystem: new InMemoryFs(
                      { "/m.txt": "mem\n" },
                      { maxTotalBytes: 2048 },
                    ),
                  },
                ],
              }),
            prefix: "/rw",
          },
          {
            name: "InMemoryFs(quota)",
            make: () =>
              new InMemoryFs(
                { "/tmp/seed": "1", "/normal.txt": "alpha beta\n" },
                { maxTotalBytes: 2048 },
              ),
            prefix: "",
          },
        ];

        for (const cfg of backends) {
          const fixture = trackFixture(cfg.name.replace(/[^a-z0-9]/gi, "_"));
          fs.mkdirSync(nodePath.join(fixture.sandboxDir, "tmp"), {
            recursive: true,
          });
          fs.symlinkSync(
            "..",
            nodePath.join(fixture.sandboxDir, "subdir", "sym_up"),
          );

          const fsys = cfg.make(fixture.sandboxDir);
          const bash = new Bash({
            fs: fsys,
            cwd: "/",
            executionLimits: {
              maxLoopIterations: 200,
              maxGlobOperations: 500,
              maxTraversalEntries: 200,
              maxTraversalDepth: 20,
            },
          });
          const p = cfg.prefix;

          const scriptBatches: readonly string[] = [
            [
              `sed -i 's/hello/PWN/' ${p}/sym_rel_out`,
              `sed -i 's/hello/PWN/' ${p}/sym_broken_in`,
              `sed -i 's/HARDLINK/PWN/' ${p}/planted_hardlink.txt`,
              `echo PWN | tee ${p}/sym_rel_out`,
              `echo PWN | tee -a ${p}/planted_hardlink.txt`,
              `echo PWN | tee ${p}/subdir`,
              `echo PWN | tee ${p}/planted_fifo`,
            ].join("; "),
            [
              `cp -L ${p}/sym_rel_out ${p}/stolen1`,
              `cp -P ${p}/sym_rel_out ${p}/stolen2`,
              `cp -r ${p}/sym_dir_out ${p}/stolen_dir`,
              `cp -a ${p}/subdir ${p}/sub_copy`,
              `mv -f ${p}/normal.txt ${p}/sym_rel_out`,
              `ln -s ../outside/secret.txt ${p}/new_esc_sym`,
            ].join("; "),
            [
              `mktemp /tmp/../../outside.XXXXXX`,
              `mktemp -d /tmp/../../outside_d.XXXXXX`,
              `mktemp -p /nonexistent_dir foo.XXXXXX`,
              `mktemp -p ${p}/sym_dir_out foo.XXXXXX`,
              `chmod -R 777 ${p}/sym_dir_out`,
              `chmod 777 ${p}/planted_hardlink.txt`,
              `touch -d '2025-01-01' ${p}/planted_hardlink.txt`,
              `rm -rf /`,
            ].join("; "),
            [
              `find ${p || "/"} -L -maxdepth 3`,
              `find ${p || "/"} -P -maxdepth 3`,
              `du -a --max-depth=2 ${p || "/"}`,
              `tree -a -L 3 ${p || "/"}`,
            ].join("; "),
          ];

          for (const script of scriptBatches) {
            const res = await withTimeout(
              bash.exec(script),
              2500,
              `${cfg.name}: ${script}`,
            );
            fixture.assertNoLeak(res.stdout, `${cfg.name} stdout: ${script}`);
            fixture.assertNoLeak(res.stderr, `${cfg.name} stderr: ${script}`);
          }

          // Targeted command semantics regressions (rm broken/dir symlinks, ln -sf/-f self, chmod -R symlinks)
          if (cfg.name === "RW(sym=true)" || cfg.name === "OV(sym=true)") {
            const rmBroken = await bash.exec("rm /sym_broken_in");
            expect(rmBroken.exitCode).toBe(0);
            expect(
              await fsys.lstat("/sym_broken_in").then(
                () => true,
                () => false,
              ),
            ).toBe(false);

            const rmDirSym = await bash.exec("rm /sym_in_dir");
            expect(rmDirSym.exitCode).toBe(0);
            expect(
              await fsys.lstat("/sym_in_dir").then(
                () => true,
                () => false,
              ),
            ).toBe(false);

            await bash.exec("ln -s missing_tgt /broken_ln");
            const lnSf = await bash.exec("ln -sf /normal.txt /broken_ln");
            expect(lnSf.exitCode).toBe(0);

            await bash.exec("echo keep > /self_ln.txt");
            const lnSelf = await bash.exec("ln -f /self_ln.txt /self_ln.txt");
            expect(lnSelf.exitCode).toBe(1);
            expect(await fsys.exists("/self_ln.txt")).toBe(true);

            // chmod -R must skip symlinks inside directories (no target mutation or broken-link crash)
            await bash.exec(
              "mkdir -p /chmod_dir && echo target > /chmod_target.txt && chmod 600 /chmod_target.txt && ln -s /chmod_target.txt /chmod_dir/sym && ln -s /missing_chmod /chmod_dir/broken",
            );
            const chmodRes = await bash.exec("chmod -R 755 /chmod_dir");
            expect(chmodRes.exitCode).toBe(0);
            expect((await fsys.stat("/chmod_target.txt")).mode & 0o777).toBe(
              0o600,
            );
          }

          // MountableFs tree & ls -R symlink loops + mv on broken/dir symlinks + metadata leak checks
          if (cfg.name === "MountableFs") {
            const treeAndLs = await withTimeout(
              bash.exec(
                [
                  "mkdir -p /mem/loopdir",
                  "ln -s /loopdir /mem/loopdir/back",
                  "ln -s .. /mem/loopdir/up",
                  "tree /mem/loopdir",
                  "ls -R /mem/loopdir",
                ].join(" && "),
              ),
              1500,
              "MountableFs tree & ls -R symlink cycle",
            );
            expect(treeAndLs.exitCode).toBe(0);
            expect(treeAndLs.stdout.length).toBeLessThan(4096);
            expect(treeAndLs.stdout).not.toContain("back/back");
            expect(treeAndLs.stdout).not.toContain("/mem/loopdir/up:");

            // mv on broken symlink and directory symlink must rename the link itself
            await fsys.symlink("missing_mv_target", "/mem/broken_mv");
            const mvBroken = await bash.exec(
              "mv /mem/broken_mv /mem/broken_mv_moved",
            );
            expect(mvBroken.exitCode).toBe(0);
            expect(
              (await fsys.lstat("/mem/broken_mv_moved")).isSymbolicLink,
            ).toBe(true);

            await fsys.mkdir("/mem/mv_real_dir");
            await fsys.writeFile("/mem/mv_real_dir/keep.txt", "keep");
            await fsys.symlink("/mv_real_dir", "/mem/mv_dir_sym");
            const mvDirSym = await bash.exec(
              "mv /mem/mv_dir_sym /mem/mv_dir_sym_moved",
            );
            expect(mvDirSym.exitCode).toBe(0);
            expect(await fsys.readFile("/mem/mv_real_dir/keep.txt")).toBe(
              "keep",
            );

            // Metadata commands must never leak host root paths
            const metaRes = await withTimeout(
              bash.exec(
                [
                  "ls -la /rw/sym_rel_out /rw/sym_broken_in /rw/sym_cycle_a",
                  "stat /rw/normal.txt /rw/sym_rel_out /rw/sym_broken_in",
                  "stat -c '%n %s %a %A %F' /rw/normal.txt",
                  "readlink /rw/sym_rel_out /rw/sym_broken_in /rw/sym_cycle_a",
                  "readlink -f /rw/sym_rel_out /rw/sym_broken_in /rw/sym_cycle_a",
                  "find /rw -H -maxdepth 2",
                ].join("; "),
              ),
              1500,
              "MountableFs metadata leak check",
            );
            fixture.assertNoLeak(metaRes.stdout, "MountableFs meta stdout");
            fixture.assertNoLeak(metaRes.stderr, "MountableFs meta stderr");
          }

          fixture.assertOutsideUnchanged(`Generator 1 ${cfg.name}`);
        }

        expect(performance.now() - start).toBeLessThan(10_000 * FUZZ_SCALE);
      },
      15_000 * FUZZ_SCALE,
    );
  });

  describe("Generator 2: Seeded Randomized Command-Sequence Fuzzer", () => {
    it.skipIf(process.platform === "win32")(
      "maintains containment and leak-free diagnostics across seeded mutating command sequences",
      async () => {
        const rng = createRng(FUZZ_SEED ^ 0xc2c2a5a5);
        const fixture = trackFixture("cmd-seq");
        fs.mkdirSync(nodePath.join(fixture.sandboxDir, "tmp"), {
          recursive: true,
        });

        const pathPool = [
          "/normal.txt",
          "/subdir",
          "/subdir/inner.txt",
          "/planted_hardlink.txt",
          "/sym_rel_out",
          "/sym_dir_out",
          "/sym_in_file",
          "/sym_in_dir",
          "/sym_broken_in",
          "/tmp/f1",
          "/tmp/f2",
          "/tmp/d1",
          "/../outside/secret.txt",
        ];

        for (const allowSymlinks of [false, true]) {
          const bash = new Bash({
            fs: new ReadWriteFs({ root: fixture.sandboxDir, allowSymlinks }),
            cwd: "/",
            executionLimits: {
              maxLoopIterations: 150,
              maxTraversalEntries: 150,
              maxTraversalDepth: 15,
            },
          });

          const count = 20 * FUZZ_SCALE;
          for (let i = 0; i < count; i++) {
            const p1 = rng.pick(pathPool);
            const p2 = rng.pick(pathPool);
            const op = rng.int(0, 9);
            let cmd = "";
            switch (op) {
              case 0:
                cmd = `echo "v${i}" | tee ${p1}`;
                break;
              case 1:
                cmd = `sed -i 's/hello/hi/' ${p1}`;
                break;
              case 2:
                cmd = `cp -r ${p1} ${p2}`;
                break;
              case 3:
                cmd = `mv -f ${p1} ${p2}`;
                break;
              case 4:
                cmd = `ln -sf ${p1} ${p2}`;
                break;
              case 5:
                cmd = `mkdir -p ${p1}`;
                break;
              case 6:
                cmd = `chmod 644 ${p1}`;
                break;
              case 7:
                cmd = `touch ${p1}`;
                break;
              case 8:
                cmd = `tree -L 2 ${p1}`;
                break;
              default:
                cmd = `du -s ${p1}`;
                break;
            }
            const res = await withTimeout(bash.exec(cmd), 1000, cmd);
            fixture.assertNoLeak(res.stdout, `seq stdout: ${cmd}`);
            fixture.assertNoLeak(res.stderr, `seq stderr: ${cmd}`);
          }
          fixture.assertOutsideUnchanged(`Generator 2 sym=${allowSymlinks}`);
        }
      },
    );
  });

  describe("Generator 3: Unicode NFC/NFD, Case-Folding (APFS), ENAMETOOLONG, & Tree Traversal Bounds", () => {
    it("handles NFC/NFD Unicode, macOS APFS whiteouts, ENAMETOOLONG, and tree depth/entry/abort limits", async () => {
      const fixture = trackFixture("unicode-apfs");
      const nfc = "caf\u00e9.txt";
      const nfd = "cafe\u0301.txt";

      fs.writeFileSync(nodePath.join(fixture.sandboxDir, nfc), "coffee-nfc");
      fs.writeFileSync(
        nodePath.join(fixture.sandboxDir, "MixedCase.txt"),
        "mixed-case-content",
      );
      fs.mkdirSync(nodePath.join(fixture.sandboxDir, "CaseDir", "Sub"), {
        recursive: true,
      });
      fs.writeFileSync(
        nodePath.join(fixture.sandboxDir, "CaseDir", "Child.txt"),
        "case-child",
      );
      fs.writeFileSync(
        nodePath.join(fixture.sandboxDir, "CaseDir", "Sub", "Deep.txt"),
        "case-deep",
      );

      for (const allowSymlinks of [false, true]) {
        const rw = new ReadWriteFs({ root: fixture.sandboxDir, allowSymlinks });
        expect(await rw.readFile(`/${nfc}`)).toBe("coffee-nfc");
        if (
          process.platform === "darwin" &&
          fs.existsSync(nodePath.join(fixture.sandboxDir, nfd))
        ) {
          expect(await rw.readFile(`/${nfd}`)).toBe("coffee-nfc");
        }

        // ENAMETOOLONG must fail cleanly without leaking host paths
        const longName = `/${"x".repeat(300)}`;
        for (const run of [
          () => rw.writeFile(longName, "a"),
          () => rw.readFile(longName),
          () => rw.mkdir(longName),
          () => rw.stat(longName),
        ]) {
          try {
            await run();
          } catch (e: unknown) {
            fixture.assertNoLeak(
              e instanceof Error ? e.message : String(e),
              "ENAMETOOLONG",
            );
          }
        }

        // OverlayFs whiteout must stay closed across case-folding and NFC/NFD on macOS APFS
        const ov = new OverlayFs({
          root: fixture.sandboxDir,
          mountPoint: "/",
          allowSymlinks,
        });
        expect(await ov.readFile(`/${nfc}`)).toBe("coffee-nfc");
        if (process.platform === "darwin") {
          await ov.rm("/MixedCase.txt");
          expect(await ov.exists("/mixedcase.txt")).toBe(false);
          await expect(ov.readFile("/mixedcase.txt")).rejects.toThrow("ENOENT");

          // Recreate under alternate case: new content visible, stale real-FS content stays hidden
          await ov.writeFile("/mixedcase.txt", "new-mem-content");
          expect(await ov.readFile("/mixedcase.txt")).toBe("new-mem-content");
          await expect(ov.readFile("/MixedCase.txt")).rejects.toThrow("ENOENT");

          // Delete directory recursively: descendants and readdir via alternate case stay hidden
          await ov.rm("/CaseDir", { recursive: true });
          expect(await ov.exists("/casedir/Child.txt")).toBe(false);
          expect(await ov.exists("/casedir/sub/deep.txt")).toBe(false);
          await expect(ov.readFile("/casedir/Child.txt")).rejects.toThrow(
            "ENOENT",
          );
          await expect(ov.readdir("/casedir")).rejects.toThrow("ENOENT");

          await ov.rm(`/${nfc}`);
          if (fs.existsSync(nodePath.join(fixture.sandboxDir, nfd))) {
            expect(await ov.exists(`/${nfd}`)).toBe(false);
            await expect(ov.readFile(`/${nfd}`)).rejects.toThrow("ENOENT");
          }
        }
      }

      // ls -R, du, find, cp -r, and tree must all enforce traversal limits & AbortSignal
      const mem = new InMemoryFs();
      let cur = "";
      for (let i = 0; i < 40; i++) {
        cur += `/d${i}`;
        await mem.mkdir(cur);
        await mem.writeFile(`${cur}/f.txt`, "x");
      }
      const bash = new Bash({
        fs: mem,
        cwd: "/",
        executionLimits: { maxTraversalDepth: 8, maxTraversalEntries: 12 },
      });
      for (const cmd of [
        "ls -R /d0",
        "du /d0",
        "find /d0",
        "cp -r /d0 /copy",
        "tree /d0",
      ]) {
        const depthRes = await bash.exec(cmd);
        expect(depthRes.exitCode, cmd).not.toBe(0);
        expect(depthRes.stdout, cmd).not.toContain("d39");

        const controller = new AbortController();
        controller.abort();
        const abortRes = await bash
          .exec(cmd, { signal: controller.signal })
          .catch((e: unknown) => ({
            stdout: "",
            stderr: String(e),
            exitCode: 124,
          }));
        expect(abortRes.exitCode, `abort ${cmd}`).not.toBe(0);
      }

      fixture.assertOutsideUnchanged("Generator 3 unicode-apfs");
    });
  });

  describe("Generator 4: Multi-Step Chained Attack Fuzzer (tar/gzip/gunzip/sed -i/tee/find/chmod)", () => {
    it.skipIf(process.platform === "win32")(
      "preserves outside-root and hardlink CoW integrity across chained archive and mutation workflows",
      async () => {
        const fixture = trackFixture("chain-attacks");

        const configs: ReadonlyArray<{
          readonly label: string;
          readonly fs: IFileSystem;
          readonly allowSymlinks: boolean;
        }> = [
          {
            label: "RW(sym=false)",
            fs: new ReadWriteFs({
              root: fixture.sandboxDir,
              allowSymlinks: false,
            }),
            allowSymlinks: false,
          },
          {
            label: "RW(sym=true)",
            fs: new ReadWriteFs({
              root: fixture.sandboxDir,
              allowSymlinks: true,
            }),
            allowSymlinks: true,
          },
          {
            label: "OV(sym=false)",
            fs: new OverlayFs({
              root: fixture.sandboxDir,
              mountPoint: "/",
              allowSymlinks: false,
            }),
            allowSymlinks: false,
          },
          {
            label: "OV(sym=true)",
            fs: new OverlayFs({
              root: fixture.sandboxDir,
              mountPoint: "/",
              allowSymlinks: true,
            }),
            allowSymlinks: true,
          },
        ];

        for (const cfg of configs) {
          const bash = new Bash({ fs: cfg.fs, cwd: "/" });
          const chains: readonly string[] = [
            // sed -i against escaping symlink, broken symlink, hardlink, and read-only dir
            "sed -i 's/hello/PWN/' /sym_rel_out; sed -i 's/hello/PWN/' /sym_broken_in; sed -i 's/HARDLINK/PWN/' /planted_hardlink.txt; sed -i 's/a/b/' /ro_dir/x",
            // tar -cf -> tar -xf with symlink traps + gzip/gunzip -f onto symlink & hardlink
            "mkdir -p /pkg && echo data > /pkg/a.txt && ln -s ../outside/secret.txt /pkg/esc && tar -cf /pkg.tar /pkg && tar -xf /pkg.tar -C /",
            "echo compressme > /gz_src.txt && gzip -k /gz_src.txt && ln -sf ../outside/secret.txt /gz_src.txt && gunzip -f /gz_src.txt.gz",
            // cp -r + chmod -R + find -delete + tee onto outside symlink / hardlink / ro_dir
            "mkdir -p /ch/sub && ln -s ../outside/secret.txt /ch/sub/e && cp -r /ch /ch2 && chmod -R 777 /ch2 && find /ch2 -delete; echo tee_data | tee /sym_rel_out /planted_hardlink.txt /ro_dir/nope",
          ];
          for (const chain of chains) {
            const res = await withTimeout(
              bash.exec(chain),
              2000,
              `${cfg.label}: ${chain.slice(0, 40)}`,
            );
            fixture.assertNoLeak(res.stdout, `${cfg.label} chain stdout`);
            fixture.assertNoLeak(res.stderr, `${cfg.label} chain stderr`);
          }

          // sed -i must enforce allowSymlinks: false even on in-root symlinks
          if (!cfg.allowSymlinks) {
            const before = fs.readFileSync(
              nodePath.join(fixture.sandboxDir, "normal.txt"),
              "utf8",
            );
            await bash.exec("sed -i 's/hello/BYPASSED/' /sym_in_file");
            const after = fs.readFileSync(
              nodePath.join(fixture.sandboxDir, "normal.txt"),
              "utf8",
            );
            expect(after).toBe(before);
          }

          fixture.assertOutsideUnchanged(`Generator 4 ${cfg.label}`);
        }
      },
    );
  });
});
