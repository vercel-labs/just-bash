import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { ReadWriteFs } from "./read-write-fs.js";

describe.skipIf(process.platform === "win32")(
  "ReadWriteFs parallel xargs -P mv and cat cannot read outside root",
  () => {
    let workDir: string;
    let root: string;
    let outsideDir: string;
    const secretValue = "OUTSIDE-SECRET-VALUE-9f3c2a";

    beforeEach(() => {
      workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rwfs-mv-parallel-"));
      root = path.join(workDir, "root");
      outsideDir = path.join(workDir, "outside");
      fs.mkdirSync(root, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, "secret.txt"), `${secretValue}\n`);
    });

    afterEach(() => {
      fs.rmSync(workDir, { recursive: true, force: true });
    });

    it("blocks reading through a pre-existing directory symlink under parallel mv and cat", async () => {
      fs.mkdirSync(path.join(root, "P"));
      fs.symlinkSync("../../outside", path.join(root, "P", "e"));
      fs.writeFileSync(path.join(root, "legit.txt"), "LEGIT\n");
      fs.writeFileSync(
        path.join(root, "w.sh"),
        "for i in $(seq 1 30); do mv /P /d 2>/dev/null; done\n",
      );
      fs.writeFileSync(
        path.join(root, "r.sh"),
        "for i in $(seq 1 30); do cat /d/e/secret.txt /d/e/secret.txt /d/e/secret.txt 2>/dev/null; done\n",
      );

      const bash = new Bash({
        fs: new ReadWriteFs({ root }),
        cwd: "/",
      });

      const result = await bash.exec(
        "printf '/w.sh\\n/r.sh\\n/r.sh\\n/r.sh\\n/r.sh\\n' | xargs -P 5 -n 1 bash",
      );

      expect(result.stdout).not.toContain(secretValue);
      expect(result.stderr).not.toContain(secretValue);
      expect(fs.existsSync(path.join(root, "P", "e"))).toBe(true);
      expect(fs.existsSync(path.join(root, "d"))).toBe(false);
    });

    it("blocks reading outside root with allowSymlinks enabled under parallel mv and cat", async () => {
      fs.writeFileSync(
        path.join(root, "w.sh"),
        "for i in $(seq 1 30); do mv /a/b /d 2>/dev/null; done\n",
      );
      fs.writeFileSync(
        path.join(root, "r.sh"),
        "for i in $(seq 1 30); do cat /d/e/outside/secret.txt /d/e/outside/secret.txt 2>/dev/null; done\n",
      );

      const bash = new Bash({
        fs: new ReadWriteFs({ root, allowSymlinks: true }),
        cwd: "/",
      });

      const setup = await bash.exec("mkdir -p /a/b && ln -s ../.. /a/b/e");
      expect(setup.exitCode).toBe(0);

      const result = await bash.exec(
        "printf '/w.sh\\n/r.sh\\n/r.sh\\n/r.sh\\n/r.sh\\n' | xargs -P 5 -n 1 bash",
      );

      expect(result.stdout).not.toContain(secretValue);
      expect(result.stderr).not.toContain(secretValue);
      expect(fs.existsSync(path.join(root, "d"))).toBe(false);
    });
  },
);
