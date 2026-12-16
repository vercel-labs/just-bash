import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { OverlayFs } from "../../fs/overlay-fs/overlay-fs.js";
import { ReadWriteFs } from "../../fs/read-write-fs/read-write-fs.js";

describe("binary file-test identity semantics", () => {
  it("compares symlink and hard-link aliases by filesystem identity", async () => {
    const bash = new Bash({ files: { "/target": "data" } });
    await bash.fs.symlink("/target", "/symlink");
    await bash.fs.link("/target", "/hardlink");

    const result = await bash.exec(
      "[ /target -ef /symlink ]; echo $?; [ /target -ef /hardlink ]; echo $?",
    );
    expect(result.stdout).toBe("0\n0\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("compares a symlink whose target traverses another symlink", async () => {
    // Regression test for #799: /work/lf.txt -> /work/ld/f.txt where
    // /work/ld is itself a symlink to /work/d. The intermediate symlink
    // inside the target must be resolved too, or the path looks missing.
    const bash = new Bash({ cwd: "/work" });
    const result = await bash.exec(`
      mkdir -p /work/d
      echo hi > /work/d/f.txt
      ln -s /work/d /work/ld
      ln -s /work/ld/f.txt /work/lf.txt
      [ /work/lf.txt -ef /work/d/f.txt ]; echo $?
      [[ /work/lf.txt -ef /work/d/f.txt ]]; echo $?
      [ /work/ld/f.txt -ef /work/d/f.txt ]; echo $?
      cat /work/lf.txt
    `);
    expect(result.stdout).toBe("0\n0\n0\nhi\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("returns false for different files reached through nested symlinks", async () => {
    const bash = new Bash({ cwd: "/work" });
    const result = await bash.exec(`
      mkdir -p /work/d
      echo hi > /work/d/f.txt
      echo other > /work/d/g.txt
      ln -s /work/d /work/ld
      ln -s /work/ld/f.txt /work/lf.txt
      [ /work/lf.txt -ef /work/d/g.txt ]; echo $?
      [ /work/lf.txt -ef /work/missing ]; echo $?
    `);
    expect(result.stdout).toBe("1\n1\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("resolves nested symlinks in intermediate components for lstat", async () => {
    // /work/ld -> /work/l2/d where /work/l2 -> /work/real: lstat must
    // resolve both intermediate links without following the final one.
    const bash = new Bash({ cwd: "/work" });
    const result = await bash.exec(`
      mkdir -p /work/real/d
      echo hi > /work/real/d/f.txt
      ln -s /work/real /work/l2
      ln -s /work/l2/d /work/ld
      [ -f /work/ld/f.txt ]; echo $?
      [ -L /work/ld/f.txt ]; echo $?
      [ -L /work/ld ]; echo $?
    `);
    expect(result.stdout).toBe("0\n1\n0\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("compares nested symlinks on OverlayFs", async () => {
    const tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "just-bash-file-identity-"),
    );
    try {
      const overlay = new OverlayFs({
        root: tempDir,
        allowSymlinks: true,
      });
      const bash = new Bash({ fs: overlay, cwd: "/work" });
      const result = await bash.exec(`
        mkdir -p /work/d
        echo hi > /work/d/f.txt
        ln -s /work/d /work/ld
        ln -s /work/ld/f.txt /work/lf.txt
        [ /work/lf.txt -ef /work/d/f.txt ]; echo $?
        cat /work/lf.txt
      `);
      expect(result.stdout).toBe("0\nhi\n");
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("implements one-sided missing-file semantics for -nt and -ot", async () => {
    const bash = new Bash({ files: { "/present": "data" } });
    const result = await bash.exec(`
      [ /present -nt /missing ]; echo $?
      [ /missing -ot /present ]; echo $?
      [ /missing -nt /present ]; echo $?
      [ /present -ot /missing ]; echo $?
    `);
    expect(result.stdout).toBe("0\n0\n1\n1\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("uses canonical and device/inode identity on a real filesystem", async () => {
    const tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "just-bash-file-identity-"),
    );
    try {
      const realFs = new ReadWriteFs({ root: tempDir, allowSymlinks: true });
      await realFs.writeFile("/target", "data");
      await realFs.symlink("/target", "/symlink");
      await realFs.link("/target", "/hardlink");
      const bash = new Bash({ fs: realFs, cwd: "/" });

      const result = await bash.exec(
        "[ /target -ef /symlink ]; echo $?; [ /target -ef /hardlink ]; echo $?",
      );
      expect(result.stdout).toBe("0\n0\n");
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
