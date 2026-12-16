import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { InMemoryFs } from "./in-memory-fs/in-memory-fs.js";
import { MountableFs } from "./mountable-fs/mountable-fs.js";
import { OverlayFs } from "./overlay-fs/overlay-fs.js";
import { ReadWriteFs } from "./read-write-fs/read-write-fs.js";
import {
  getHostRoots,
  registerHostRootProvider,
  sanitizeErrorMessage,
  sanitizeHostErrorMessage,
  sanitizeLeakedHostDetails,
} from "./sanitize-error.js";

describe("sanitizeErrorMessage", () => {
  it("scrubs additional host paths and file URLs that previously leaked", () => {
    const input =
      "ENOENT: open '/Users/alice/project.js' then '/workspace/secret/app.js' then '/root/.ssh/id_rsa' via file:///srv/app/main.js\n    at open (node:fs:1:1)";

    expect(sanitizeHostErrorMessage(input)).toBe(
      "ENOENT: open '<path>' then '<path>' then '<path>' via <path>",
    );
  });

  it("scrubs case-insensitive file URLs, Windows drive/UNC paths, and CRLF stack traces", () => {
    const input =
      "Failed FILE:///Users/alice/a.js and file:///C:/Users/bob/b.js and c:\\Users\\bob\\c.txt and D:/secret/d.txt and \\\\fileserver\\share\\secret.txt\r\n    at Object.run (node:internal/modules/cjs/loader:1:1)";
    const sanitized = sanitizeErrorMessage(input);
    expect(sanitized).toBe(
      "Failed <path> and <path> and <path> and <path> and <path>",
    );
    expect(sanitizeHostErrorMessage(input)).toBe(sanitized);
  });

  it("sanitizeLeakedHostDetails preserves virtual bash paths while scrubbing unambiguous host leaks", () => {
    const normalVirtual =
      "cat: /tmp/foo: No such file or directory\nls: /home/user/bar: No such file or directory\ngrep: /etc/missing: No such file or directory\n";
    expect(sanitizeLeakedHostDetails(normalVirtual)).toBe(normalVirtual);

    const leaked =
      "cmd: failed reading /Users/alice/secret.txt and /home/runner/work/secret and /workspace/app/k.env and file:///private/var/folders/x/y and C:\\Users\\bob\\key.pem\r\n    at Object.run (node:internal/modules/cjs/loader:10:5)";
    expect(sanitizeLeakedHostDetails(leaked)).toBe(
      "cmd: failed reading <path> and <path> and <path> and <path> and <path>",
    );
  });

  describe("dynamic WeakMap host-root scrubbing", () => {
    const tempDirs: string[] = [];

    afterEach(() => {
      while (tempDirs.length > 0) {
        const d = tempDirs.pop();
        if (d) fs.rmSync(d, { recursive: true, force: true });
      }
    });

    it("redacts custom Linux/container and /tmp host roots while keeping virtual /tmp paths intact", () => {
      const customRoots = [
        "/srv/tenant-42/box",
        "/tmp/host-secret-123",
        "/srv/tenant-42/box/nested",
        "/",
      ];
      const msg =
        "err: '/srv/tenant-42/box/nested/data.json' and '/srv/tenant-42/box/a.txt' and /tmp/host-secret-123/key.pem vs /tmp/normal.txt";
      expect(sanitizeLeakedHostDetails(msg, customRoots)).toBe(
        "err: '<path>' and '<path>' and <path> vs /tmp/normal.txt",
      );

      // Zero-allocation fast path preserves virtual paths untouched
      const virtualMsg = "cat: /tmp/normal.txt: No such file or directory\n";
      expect(sanitizeLeakedHostDetails(virtualMsg, customRoots)).toBe(
        virtualMsg,
      );

      // Prefix-collision safety: /tmp/host-secret-123 must not match /tmp/host-secret-1234
      const siblingMsg = "open /tmp/host-secret-1234/file.txt failed";
      expect(sanitizeLeakedHostDetails(siblingMsg, customRoots)).toBe(
        siblingMsg,
      );
    });

    it("registers host roots for ReadWriteFs, OverlayFs, and nested MountableFs (and returns [] for InMemoryFs)", () => {
      expect(getHostRoots(new InMemoryFs())).toEqual([]);
      expect(getHostRoots(null)).toEqual([]);
      expect(getHostRoots(undefined)).toEqual([]);

      const dirA = fs.mkdtempSync(nodePath.join(os.tmpdir(), "host-root-a-"));
      const dirB = fs.mkdtempSync(nodePath.join(os.tmpdir(), "host-root-b-"));
      tempDirs.push(dirA, dirB);

      const rw = new ReadWriteFs({ root: dirA });
      const ov = new OverlayFs({ root: dirB, mountPoint: "/" });
      const nested = new MountableFs({
        base: new InMemoryFs(),
        mounts: [
          { mountPoint: "/rw", filesystem: rw },
          {
            mountPoint: "/sub",
            filesystem: new MountableFs({
              base: ov,
            }),
          },
        ],
      });

      const rwRoots = getHostRoots(rw);
      expect(rwRoots).toContain(fs.realpathSync.native(dirA));
      const ovRoots = getHostRoots(ov);
      expect(ovRoots).toContain(fs.realpathSync.native(dirB));

      const nestedRoots = getHostRoots(nested);
      expect(nestedRoots).toContain(fs.realpathSync.native(dirA));
      expect(nestedRoots).toContain(fs.realpathSync.native(dirB));
      // Longest-first ordering
      for (let i = 1; i < nestedRoots.length; i++) {
        expect(nestedRoots[i - 1].length).toBeGreaterThanOrEqual(
          nestedRoots[i].length,
        );
      }

      const leaked = `open '${dirA}/secret.txt' and '${fs.realpathSync.native(dirB)}/db.sqlite' vs /tmp/virtual.txt`;
      expect(sanitizeLeakedHostDetails(leaked, nestedRoots)).toBe(
        "open '<path>' and '<path>' vs /tmp/virtual.txt",
      );
    });

    it("protects against cyclic host-root provider graphs", () => {
      const a = Object.create(null) as object;
      const b = Object.create(null) as object;
      registerHostRootProvider(a, () => ["/srv/cycle-a", ...getHostRoots(b)]);
      registerHostRootProvider(b, () => ["/srv/cycle-b", ...getHostRoots(a)]);

      expect(getHostRoots(a)).toEqual(["/srv/cycle-a", "/srv/cycle-b"]);
    });

    it("handles large newline-only stderr in linear time without regex backtracking", async () => {
      const newlineBomb = "\n".repeat(120_000);
      const t0 = performance.now();
      expect(sanitizeLeakedHostDetails(newlineBomb)).toBe(newlineBomb);
      expect(sanitizeErrorMessage(newlineBomb)).toBe(newlineBomb);
      expect(performance.now() - t0).toBeLessThan(250);

      // End-to-end nested shell returning large newline-heavy stderr
      const bash = new Bash({
        executionLimits: { maxOutputSize: 128_000, maxStringLength: 128_000 },
      });
      const t1 = performance.now();
      const res = await bash.exec(`bash -c 'yes "" | head -n 20000 >&2'`);
      expect(res.exitCode).toBe(0);
      expect(res.stderr.length).toBe(20_000);
      expect(performance.now() - t1).toBeLessThan(1000);
    });
  });
});
