import { Bash } from "just-bash";
import { expect, it, vi } from "vitest";
import { bytes, fixture } from "./lagging-drive.test-utils.js";
import { VercelDriveFs } from "./vercel-drive-fs.js";

it.each([
  true,
  false,
])("keeps applied bytes until the commit succeeds (batch: %s)", async (batch) => {
  const { drive, remote } = fixture({ "/": null, "/x": bytes("old") });
  if (!batch) drive.batch = undefined;
  const write = vi.spyOn(drive, "writeFile");
  vi.spyOn(drive, "flush").mockRejectedValueOnce({ appliedOps: 1 });
  const fs = new VercelDriveFs({ drive, cacheTtlMs: 0, maxMemoryBytes: 4 });
  await fs.writeFile("/x", "new");
  await expect(fs.flush()).rejects.toMatchObject({ appliedOps: 1 });
  fs.invalidateCache();
  expect(await fs.readFile("/x")).toBe("new");
  await expect(fs.writeFile("/tmp", "ab")).rejects.toThrow("ENOSPC");
  await fs.appendFile("/x", "!");
  await fs.flush();
  expect(remote.get("/x")).toEqual(bytes("new!"));
  expect(write).toHaveBeenCalledTimes(2);
  expect(fs.hasPendingChanges()).toBe(false);
  await fs.writeFile("/tmp", "abcd");
});

it.each([
  null,
  "saved",
])("retries only an unconfirmed batch commit (revision: %s)", async (revision) => {
  const { drive } = fixture();
  const flush = vi
    .spyOn(drive, "flush")
    .mockRejectedValueOnce({ appliedOps: 1, revision });
  const fs = new VercelDriveFs({ drive });
  await fs.writeFile("/x", "new");
  await expect(fs.flush()).rejects.toMatchObject({ appliedOps: 1, revision });
  expect(fs.hasPendingChanges()).toBe(revision === null);
  expect(await fs.flush()).toEqual({
    revision: revision === null ? "committed" : null,
    opsApplied: 0,
    importedFiles: 0,
  });
  expect(flush).toHaveBeenCalledTimes(revision === null ? 2 : 1);
  expect(fs.hasPendingChanges()).toBe(false);
});

it("keeps applied deletes and implied parents visible through commit recovery", async () => {
  const { drive, remote } = fixture({ "/": null, "/old": bytes("old") });
  const fs = new VercelDriveFs({ drive, cacheTtlMs: 0 });
  await fs.rm("/old");
  await fs.writeFile("/dir/file", "new");
  vi.spyOn(drive, "flush").mockRejectedValueOnce({ appliedOps: 2 });
  await expect(fs.flush()).rejects.toMatchObject({ appliedOps: 2 });
  fs.invalidateCache();
  expect(await fs.readdir("/")).toEqual(["dir"]);
  expect(await fs.readdir("/dir")).toEqual(["file"]);
  await expect(fs.chmod("/dir", 0o700)).rejects.toThrow("ENOTSUP");
  await fs.rm("/dir/file");
  expect(fs.getPendingChanges().deletes).toEqual(["/dir/file"]);
  expect((await fs.flush()).opsApplied).toBe(1);
  expect(remote.has("/dir/file")).toBe(false);
});

it("preserves a pending write when rm cannot check the remote path", async () => {
  const { drive, remote } = fixture();
  const fs = new VercelDriveFs({ drive });
  await fs.writeFile("/x", "pending");
  vi.spyOn(drive, "stat").mockRejectedValueOnce(new Error("offline"));
  await expect(fs.rm("/x")).rejects.toThrow("offline");
  expect(fs.getPendingChanges().writes).toEqual(["/x"]);
  expect(await fs.readFile("/x")).toBe("pending");
  await fs.flush();
  expect(remote.get("/x")).toEqual(bytes("pending"));
});

it.each([
  "direct",
  "command",
])("rejects a nonempty move destination (%s)", async (via) => {
  const { drive } = fixture({
    "/": null,
    "/a": null,
    "/a/file": bytes("source"),
    "/out": null,
    "/out/a": null,
    "/out/a/file": bytes("target"),
    "/out/a/other": bytes("other"),
  });
  const fs = new VercelDriveFs({ drive });
  if (via === "direct") {
    await expect(fs.mv("/a", "/out/a")).rejects.toThrow("ENOTEMPTY");
  } else {
    const bash = new Bash({ fs, cwd: "/" });
    const result = await bash.exec("mv /a /out");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "mv: cannot move '/a': ENOTEMPTY: directory not empty, mv '/out/a'\n",
    );
  }
  expect(await fs.readFile("/a/file")).toBe("source");
  expect(await fs.readFile("/out/a/file")).toBe("target");
  expect(await fs.readFile("/out/a/other")).toBe("other");
  expect(fs.hasPendingChanges()).toBe(false);
});
