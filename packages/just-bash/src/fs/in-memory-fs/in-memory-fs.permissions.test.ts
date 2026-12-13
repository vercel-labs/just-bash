import { describe, expect, it, vi } from "vitest";
import { InMemoryFs } from "./in-memory-fs.js";

describe("InMemoryFs file permissions", () => {
  it("rejects all read APIs for files without owner read permission", async () => {
    const fs = new InMemoryFs({
      "/secret": { content: "hidden", mode: 0o000 },
    });

    await expect(fs.readFile("/secret")).rejects.toThrow(
      "EACCES: permission denied, open '/secret'",
    );
    await expect(fs.readFileBuffer("/secret")).rejects.toThrow(
      "EACCES: permission denied, open '/secret'",
    );
    await expect(fs.readFileBytes("/secret")).rejects.toThrow(
      "EACCES: permission denied, open '/secret'",
    );
  });

  it("checks read permission after resolving a symlink", async () => {
    const fs = new InMemoryFs({
      "/secret": { content: "hidden", mode: 0o000 },
    });
    await fs.symlink("/secret", "/link");

    await expect(fs.readFile("/link")).rejects.toThrow(
      "EACCES: permission denied, open '/link'",
    );
  });

  it("does not materialize unreadable lazy files", async () => {
    const provider = vi.fn(() => "hidden");
    const fs = new InMemoryFs();
    fs.writeFileLazy("/secret", provider, { mode: 0o000 });

    await expect(fs.readFileBuffer("/secret")).rejects.toThrow("EACCES");
    expect(provider).not.toHaveBeenCalled();
  });

  it("rejects writes and appends without changing a read-only file", async () => {
    const fs = new InMemoryFs({
      "/readonly": { content: "original", mode: 0o444 },
    });

    await expect(fs.writeFile("/readonly", "replacement")).rejects.toThrow(
      "EACCES: permission denied, open '/readonly'",
    );
    await expect(fs.appendFile("/readonly", " appended")).rejects.toThrow(
      "EACCES: permission denied, open '/readonly'",
    );
    expect(await fs.readFile("/readonly")).toBe("original");
  });

  it("rejects cp from unreadable files and over read-only files", async () => {
    const unreadableFs = new InMemoryFs({
      "/source": { content: "secret", mode: 0o000 },
    });
    await expect(unreadableFs.cp("/source", "/copy")).rejects.toThrow(
      "EACCES: permission denied, open '/source'",
    );

    const readOnlyDestinationFs = new InMemoryFs({
      "/source": { content: "replacement", mode: 0o644 },
      "/destination": { content: "original", mode: 0o444 },
    });
    await expect(
      readOnlyDestinationFs.cp("/source", "/destination"),
    ).rejects.toThrow("EACCES: permission denied, open '/destination'");
    expect(await readOnlyDestinationFs.readFile("/destination")).toBe(
      "original",
    );
  });

  it("preserves a writable destination's mode when copying over it", async () => {
    const fs = new InMemoryFs({
      "/source": { content: "replacement", mode: 0o644 },
      "/destination": { content: "original", mode: 0o200 },
    });

    await fs.cp("/source", "/destination");

    expect((await fs.stat("/destination")).mode).toBe(0o200);
    await expect(fs.readFile("/destination")).rejects.toThrow("EACCES");
    await fs.chmod("/destination", 0o600);
    expect(await fs.readFile("/destination")).toBe("replacement");
  });

  it("moves unreadable files over read-only files and preserves their mode", async () => {
    const fs = new InMemoryFs({
      "/source": { content: "hidden", mode: 0o000 },
      "/destination": { content: "old", mode: 0o444 },
    });

    await fs.mv("/source", "/destination");

    expect((await fs.stat("/destination")).mode).toBe(0o000);
    await expect(fs.readFile("/destination")).rejects.toThrow("EACCES");
    await expect(fs.stat("/source")).rejects.toThrow("ENOENT");
  });

  it("preserves mode when overwriting and appending to an existing file", async () => {
    const fs = new InMemoryFs({
      "/data": { content: "original", mode: 0o600 },
    });

    await fs.writeFile("/data", "replacement");
    expect((await fs.stat("/data")).mode).toBe(0o600);
    expect(await fs.readFile("/data")).toBe("replacement");

    await fs.appendFile("/data", " appended");
    expect((await fs.stat("/data")).mode).toBe(0o600);
    expect(await fs.readFile("/data")).toBe("replacement appended");
  });

  it("allows writes to new files and restores access after chmod", async () => {
    const fs = new InMemoryFs({
      "/data": { content: "original", mode: 0o000 },
    });

    await fs.writeFile("/new", "created");
    expect(await fs.readFile("/new")).toBe("created");

    await fs.chmod("/data", 0o644);
    expect(await fs.readFile("/data")).toBe("original");
    await fs.writeFile("/data", "updated");
    expect(await fs.readFile("/data")).toBe("updated");
  });

  it("reports the byte size of unreadable lazy files", async () => {
    const fs = new InMemoryFs();
    fs.writeFileLazy("/secret", () => "é", { mode: 0 });
    expect((await fs.lstat("/secret")).size).toBe(2);
    expect((await fs.stat("/secret")).size).toBe(2);
    await expect(fs.readFile("/secret")).rejects.toThrow("EACCES");
  });

  it("replaces a read-only file with a symlink during recursive copy", async () => {
    const fs = new InMemoryFs({ "/dst/file": { content: "old", mode: 0o444 } });
    await fs.mkdir("/src");
    await fs.symlink("/target", "/src/file");
    await fs.cp("/src", "/dst", { recursive: true });
    expect(await fs.readlink("/dst/file")).toBe("/target");
  });
});
