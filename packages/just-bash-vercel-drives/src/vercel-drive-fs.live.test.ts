/**
 * Opt-in live integration test against a real Vercel Drive via `@vercel/drives`.
 *
 * Skipped by default so CI remains hermetic. To run against a live Vercel Drive:
 *   VERCEL_DRIVES_LIVE_TEST=1 VERCEL_DRIVE_NAME=just-bash-live-test \
 *     pnpm --filter @just-bash/vercel-drives test:run src/vercel-drive-fs.live.test.ts
 */

import { Bash } from "just-bash";
import { describe, expect, it } from "vitest";
import type { DriveLike } from "./types.js";
import { VercelDriveFs } from "./vercel-drive-fs.js";

const LIVE_ENABLED = process.env.VERCEL_DRIVES_LIVE_TEST === "1";

describe.skipIf(!LIVE_ENABLED)(
  "VercelDriveFs live @vercel/drives integration",
  () => {
    it("reads, writes, moves, chmods, preloads, and flushes against a real Vercel Drive", async () => {
      const pkgName = "@vercel/drives";
      const mod = (await import(pkgName)) as {
        Drive: {
          getOrCreate(params: { name: string }): Promise<DriveLike>;
        };
      };
      const driveName =
        process.env.VERCEL_DRIVE_NAME ?? "just-bash-vercel-drives-live-test";
      const runRoot = `/live-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const drive = await mod.Drive.getOrCreate({ name: driveName });

      const fs = new VercelDriveFs({ drive, root: runRoot });
      try {
        const bash = new Bash({ fs, cwd: "/", defenseInDepth: true });
        const execRes = await bash.exec(
          [
            "mkdir -p notes/sub",
            'echo "hello live" > notes/hello.txt',
            'echo "line2" >> notes/hello.txt',
            "chmod 755 notes/hello.txt",
            "mv notes/hello.txt notes/sub/moved.txt",
            "cat notes/sub/moved.txt",
          ].join(" && "),
        );
        expect(execRes.exitCode).toBe(0);
        expect(execRes.stdout).toBe("hello live\nline2\n");

        const flushed = await fs.flush();
        expect(flushed.opsApplied).toBeGreaterThanOrEqual(1);
        expect(fs.hasPendingChanges()).toBe(false);

        // Fresh adapter instance verifies persistence on the real drive
        const reader = new VercelDriveFs({ drive, root: runRoot });
        await reader.preload();
        expect(await reader.readFile("/notes/sub/moved.txt")).toBe(
          "hello live\nline2\n",
        );
        expect((await reader.stat("/notes/sub/moved.txt")).mode).toBe(0o755);
      } finally {
        const cleanupFs = new VercelDriveFs({ drive, root: "/" });
        await cleanupFs.rm(runRoot, { recursive: true, force: true });
        await cleanupFs.flush();
      }
    }, 60_000);
  },
);
