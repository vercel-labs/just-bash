import { Bash } from "just-bash";
import { expect, it, vi } from "vitest";
import { bytes, fixture } from "./lagging-drive.test-utils.js";
import { VercelDriveFs } from "./vercel-drive-fs.js";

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
