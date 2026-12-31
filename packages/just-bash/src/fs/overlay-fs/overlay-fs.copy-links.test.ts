import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { OverlayFs } from "./overlay-fs.js";

it.each([
  "memory",
  "disk",
])("cp follows a relative %s source link only for plain copies", async (source) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "overlay-copy-"));
  try {
    const overlay = new OverlayFs({
      root,
      mountPoint: "/",
      allowSymlinks: true,
    });
    fs.mkdirSync(path.join(root, "a"));
    fs.mkdirSync(path.join(root, "b"));
    fs.writeFileSync(path.join(root, "a/file"), "original");
    if (source === "disk") {
      fs.symlinkSync("file", path.join(root, "a/link"));
    } else {
      await overlay.symlink("file", "/a/link");
    }
    const shell = new Bash({ fs: overlay, cwd: "/" });
    const { stdout, stderr, exitCode } = await shell.exec("cp a/link b/copy");
    expect({ stdout, stderr, exitCode }).toStrictEqual({
      stdout: "",
      stderr: "",
      exitCode: 0,
    });
    expect((await overlay.lstat("/b/copy")).isFile).toBe(true);
    expect(await overlay.readFile("/b/copy")).toBe("original");
    await overlay.cp("/a", "/tree", { recursive: true });
    expect(await overlay.readlink("/tree/link")).toBe("file");
    await overlay.mv("/a/link", "/b/moved");
    expect(await overlay.readlink("/b/moved")).toBe("file");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
