import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OverlayFs } from "./overlay-fs.js";

describe("OverlayFs moves", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), "just-bash-overlay-move-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("moves a directory without double-counting memory or resetting its mode", async () => {
    await fs.mkdir(join(root, "source"));
    await fs.writeFile(join(root, "source/b"), "real");
    const overlay = new OverlayFs({ root, mountPoint: "/", maxMemoryBytes: 6 });
    await overlay.writeFile("/source/a", "ab");
    await overlay.chmod("/source", 0o700);

    await overlay.mv("/source", "/destination");

    expect((await overlay.stat("/destination")).mode & 0o777).toBe(0o700);
    expect(await overlay.readFile("/destination/a")).toBe("ab");
    expect(await overlay.readFile("/destination/b")).toBe("real");
    expect(await overlay.exists("/source/a")).toBe(false);
    expect(await overlay.exists("/source/b")).toBe(false);
    expect(await fs.readFile(join(root, "source/b"), "utf8")).toBe("real");
  });

  it.each([
    { mode: 0o000, limits: {}, error: "EACCES" },
    { mode: 0o600, limits: { maxFileReadSize: 2 }, error: "EFBIG" },
    { mode: 0o600, limits: { maxMemoryBytes: 2 }, error: "ENOSPC" },
  ])("leaves both paths intact when snapshotting fails with $error", async ({
    mode,
    limits,
    error,
  }) => {
    await fs.writeFile(join(root, "source"), "data", { mode });
    await fs.writeFile(join(root, "destination"), "ok");
    const overlay = new OverlayFs({ root, mountPoint: "/", ...limits });
    await expect(overlay.mv("/source", "/destination")).rejects.toThrow(error);
    expect(await overlay.exists("/source")).toBe(true);
    expect(await overlay.readFile("/destination")).toBe("ok");
  });

  it("keeps a moved file independent of host edits and replacement", async () => {
    const original = join(root, "source");
    await fs.writeFile(original, "data");
    const overlay = new OverlayFs({ root, mountPoint: "/" });

    await overlay.mv("/source", "/destination");
    await fs.writeFile(original, "edit");
    expect(await overlay.readFile("/destination")).toBe("data");
    await fs.rm(original);
    await fs.writeFile(original, "new inode");
    expect(await overlay.readFile("/destination")).toBe("data");
  });
});
