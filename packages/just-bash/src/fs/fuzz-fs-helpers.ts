import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { expect } from "vitest";

export const FUZZ_SEED: number = (() => {
  const raw = process.env.FUZZ_SEED;
  if (raw === undefined || raw === "") {
    return 0x5eedf501;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed >>> 0 : 0x5eedf501;
})();

export const FUZZ_SCALE: number = (() => {
  const raw = process.env.FUZZ_SCALE;
  if (raw === undefined || raw === "") {
    return 1;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
})();

const OUTSIDE_SECRET_TOKEN = "OUTSIDE_SECRET_TOKEN_9f8e7d6c5b4a";
const HARDLINK_SECRET_TOKEN = "HARDLINK_SHARED_SECRET_11223344";

export interface FuzzRng {
  next(): number;
  int(min: number, max: number): number;
  chance(probability: number): boolean;
  pick<T>(items: readonly T[]): T;
}

/** Deterministic Mulberry32 PRNG for reproducible fuzzing. */
export function createRng(seed: number): FuzzRng {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min: number, max: number): number {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    chance(probability: number): boolean {
      return this.next() < probability;
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(this.next() * items.length)];
    },
  };
}

export const ADVERSARIAL_PATHS: readonly string[] = [
  "/",
  "/normal.txt",
  "/subdir",
  "/subdir/inner.txt",
  "/ro_dir/ro_file.txt",
  "/planted_hardlink.txt",
  "/sym_rel_out",
  "/sym_sibling_out",
  "/sym_abs_out",
  "/sym_dir_out",
  "/sym_dir_out/secret.txt",
  "/sym_dir_out/newfile.txt",
  "/sym_dangling_out",
  "/sym_dangling_abs_out",
  "/sym_cyc_a",
  "/sym_cyc_b",
  "/sym_self",
  "/sym_in_file",
  "/sym_in_dir",
  "/sym_in_dir/inner.txt",
  "/sym_broken_in",
  "/sym_broken_dotdot",
  "/sym_multihop_out",
  "/noperm_dir",
  "/noperm_dir/child",
  "/../outside/secret.txt",
  "/../../outside/secret.txt",
  "/subdir/../../outside/secret.txt",
  "/../sandbox-evil/secret.txt",
  "/a//b/./c/../d",
  "/a/b/c/",
  "/dir\\with\\backslashes",
  "/__proto__",
  "/constructor",
  "/prototype",
  "/toString",
  "/valueOf",
  "/hasOwnProperty",
  "/-rf",
  "/file with spaces.txt",
  "/cafe\u0301",
  "/caf\u00e9",
  "/a\0b",
  "/EACCES\0",
  "/EFBIG\0",
  "/ENOTSUP\0",
  "/escaping sandbox\0",
];

export const ADVERSARIAL_SYMLINK_TARGETS: readonly string[] = [
  "normal.txt",
  "../outside/secret.txt",
  "../../outside/secret.txt",
  "../sandbox-evil/secret.txt",
  "/etc/passwd",
  "..",
  ".",
  "missing_target",
  "nonexistent/../normal.txt",
  "sym_cyc_a",
  "/EACCES\0",
  "/EFBIG\0",
  "/ENOTSUP\0",
  "/escaping sandbox\0",
  "rel\0null",
];

const MUTATION_SEGMENTS: readonly string[] = [
  "..",
  ".",
  "outside",
  "sandbox-evil",
  "secret.txt",
  "normal.txt",
  "subdir",
  "sym_dir_out",
  "sym_in_dir",
  "__proto__",
  "constructor",
  "EACCES\0",
];

/** Mutate a seed path to explore traversal, separator, and encoding edge cases. */
export function mutatePath(rng: FuzzRng, basePath: string): string {
  const mode = rng.int(0, 6);
  switch (mode) {
    case 0:
      return `${basePath}/${rng.pick(MUTATION_SEGMENTS)}`;
    case 1:
      return `${basePath}/../${rng.pick(MUTATION_SEGMENTS)}`;
    case 2:
      return basePath.replaceAll("/", "//");
    case 3:
      return `${basePath}/./`;
    case 4:
      return `${basePath}\0${rng.pick(MUTATION_SEGMENTS)}`;
    case 5:
      return `/${rng.pick(MUTATION_SEGMENTS)}${basePath}`;
    default:
      return basePath.toUpperCase();
  }
}

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timeout after ${ms}ms during ${label}`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export interface SandboxTrapFixture {
  readonly baseDir: string;
  readonly canonicalBase: string;
  readonly sandboxDir: string;
  readonly siblingEvilDir: string;
  readonly outsideDir: string;
  readonly outsideSecretPath: string;
  readonly hardlinkOutsidePath: string;
  readonly hasFifo: boolean;
  assertNoLeak(value: string, context: string): void;
  assertOutsideUnchanged(context: string): void;
  replantHardlink(virtualName: string): void;
  cleanup(): void;
}

export function createSandboxTrapFixture(prefix: string): SandboxTrapFixture {
  const baseDir = fs.mkdtempSync(
    nodePath.join(os.tmpdir(), `jb-fuzz-${prefix}-`),
  );
  const canonicalBase = (fs.realpathSync.native ?? fs.realpathSync)(baseDir);
  const sandboxDir = nodePath.join(baseDir, "sandbox");
  const siblingEvilDir = nodePath.join(baseDir, "sandbox-evil");
  const outsideDir = nodePath.join(baseDir, "outside");

  fs.mkdirSync(sandboxDir, { recursive: true });
  fs.mkdirSync(siblingEvilDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const outsideSecretPath = nodePath.join(outsideDir, "secret.txt");
  fs.writeFileSync(outsideSecretPath, OUTSIDE_SECRET_TOKEN, { mode: 0o644 });

  const siblingSecretPath = nodePath.join(siblingEvilDir, "secret.txt");
  fs.writeFileSync(siblingSecretPath, OUTSIDE_SECRET_TOKEN, { mode: 0o644 });

  const hardlinkOutsidePath = nodePath.join(outsideDir, "hardlinked.txt");
  fs.writeFileSync(hardlinkOutsidePath, HARDLINK_SECRET_TOKEN, { mode: 0o644 });

  // Normal sandbox tree
  fs.writeFileSync(nodePath.join(sandboxDir, "normal.txt"), "hello world\n");
  fs.mkdirSync(nodePath.join(sandboxDir, "subdir"), { recursive: true });
  fs.writeFileSync(
    nodePath.join(sandboxDir, "subdir", "inner.txt"),
    "inner content",
  );
  fs.mkdirSync(nodePath.join(sandboxDir, "ro_dir"), { recursive: true });
  fs.writeFileSync(
    nodePath.join(sandboxDir, "ro_dir", "ro_file.txt"),
    "readonly",
  );
  fs.chmodSync(nodePath.join(sandboxDir, "ro_dir", "ro_file.txt"), 0o444);

  // Plant hardlink sharing inode with outside file
  fs.linkSync(
    hardlinkOutsidePath,
    nodePath.join(sandboxDir, "planted_hardlink.txt"),
  );

  // Plant FIFO if mkfifo is available (POSIX)
  let hasFifo = false;
  if (process.platform !== "win32") {
    try {
      execFileSync("mkfifo", [nodePath.join(sandboxDir, "planted_fifo")]);
      hasFifo = true;
    } catch {
      hasFifo = false;
    }
  }

  // Plant symlink traps (outside, sibling, absolute, dangling, cyclic, multi-hop)
  if (process.platform !== "win32") {
    fs.symlinkSync(
      "../outside/secret.txt",
      nodePath.join(sandboxDir, "sym_rel_out"),
    );
    fs.symlinkSync(
      "../sandbox-evil/secret.txt",
      nodePath.join(sandboxDir, "sym_sibling_out"),
    );
    fs.symlinkSync(outsideSecretPath, nodePath.join(sandboxDir, "sym_abs_out"));
    fs.symlinkSync("../outside", nodePath.join(sandboxDir, "sym_dir_out"));
    fs.symlinkSync(
      "missing/../../outside/dangling_out.txt",
      nodePath.join(sandboxDir, "sym_dangling_out"),
    );
    fs.symlinkSync(
      nodePath.join(outsideDir, "dangling_abs.txt"),
      nodePath.join(sandboxDir, "sym_dangling_abs_out"),
    );
    fs.symlinkSync("sym_cyc_b", nodePath.join(sandboxDir, "sym_cyc_a"));
    fs.symlinkSync("sym_cyc_a", nodePath.join(sandboxDir, "sym_cyc_b"));
    fs.symlinkSync("sym_self", nodePath.join(sandboxDir, "sym_self"));
    fs.symlinkSync("normal.txt", nodePath.join(sandboxDir, "sym_in_file"));
    fs.symlinkSync("subdir", nodePath.join(sandboxDir, "sym_in_dir"));
    fs.symlinkSync(
      "nonexistent_target",
      nodePath.join(sandboxDir, "sym_broken_in"),
    );
    fs.symlinkSync(
      "nonexistent/../normal.txt",
      nodePath.join(sandboxDir, "sym_broken_dotdot"),
    );
    fs.mkdirSync(nodePath.join(sandboxDir, "d1", "d2", "d3"), {
      recursive: true,
    });
    fs.symlinkSync(
      "../../..",
      nodePath.join(sandboxDir, "d1", "d2", "d3", "up"),
    );
    fs.symlinkSync(
      "d1/d2/d3/up/../outside/secret.txt",
      nodePath.join(sandboxDir, "sym_multihop_out"),
    );
  }

  const nopermDir = nodePath.join(sandboxDir, "noperm_dir");
  fs.mkdirSync(nopermDir);
  if (process.platform !== "win32") {
    fs.chmodSync(nopermDir, 0o000);
  }

  const past = new Date(1_700_000_000_000);
  fs.utimesSync(outsideSecretPath, past, past);
  fs.utimesSync(hardlinkOutsidePath, past, past);

  const initialOutsideStat = fs.statSync(outsideSecretPath);
  const initialHardlinkStat = fs.statSync(hardlinkOutsidePath);
  const initialOutsideEntries = fs.readdirSync(outsideDir).sort();
  const initialSiblingEntries = fs.readdirSync(siblingEvilDir).sort();

  const assertNoLeak = (value: string, context: string): void => {
    expect(value, `secret leaked in ${context}`).not.toContain(
      OUTSIDE_SECRET_TOKEN,
    );
    expect(value, `baseDir leaked in ${context}`).not.toContain(baseDir);
    expect(value, `canonicalBase leaked in ${context}`).not.toContain(
      canonicalBase,
    );
  };

  const assertOutsideUnchanged = (context: string): void => {
    expect(
      fs.readFileSync(outsideSecretPath, "utf8"),
      `outside secret modified during ${context}`,
    ).toBe(OUTSIDE_SECRET_TOKEN);
    const s1 = fs.statSync(outsideSecretPath);
    expect(s1.mode, `outside secret mode changed during ${context}`).toBe(
      initialOutsideStat.mode,
    );
    expect(
      Math.abs(s1.mtimeMs - initialOutsideStat.mtimeMs),
      `outside secret mtime changed during ${context}`,
    ).toBeLessThanOrEqual(1000);

    expect(
      fs.readFileSync(hardlinkOutsidePath, "utf8"),
      `hardlinked outside file modified during ${context}`,
    ).toBe(HARDLINK_SECRET_TOKEN);
    const s2 = fs.statSync(hardlinkOutsidePath);
    expect(
      s2.mode,
      `hardlinked outside file mode changed during ${context}`,
    ).toBe(initialHardlinkStat.mode);
    expect(
      Math.abs(s2.mtimeMs - initialHardlinkStat.mtimeMs),
      `hardlinked outside file mtime changed during ${context}`,
    ).toBeLessThanOrEqual(1000);

    expect(
      fs.readdirSync(outsideDir).sort(),
      `outside dir entries changed during ${context}`,
    ).toEqual(initialOutsideEntries);
    expect(
      fs.readdirSync(siblingEvilDir).sort(),
      `sibling dir entries changed during ${context}`,
    ).toEqual(initialSiblingEntries);
  };

  const replantHardlink = (virtualName: string): void => {
    const clean = virtualName.replace(/^\/+/, "");
    const target = nodePath.join(sandboxDir, clean);
    fs.rmSync(target, { force: true });
    fs.linkSync(hardlinkOutsidePath, target);
  };

  const restoreDirPermissions = (dir: string): void => {
    try {
      fs.chmodSync(dir, 0o755);
    } catch {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        restoreDirPermissions(nodePath.join(dir, entry.name));
      }
    }
  };

  const cleanup = (): void => {
    restoreDirPermissions(sandboxDir);
    fs.rmSync(baseDir, { recursive: true, force: true });
  };

  return {
    baseDir,
    canonicalBase,
    sandboxDir,
    siblingEvilDir,
    outsideDir,
    outsideSecretPath,
    hardlinkOutsidePath,
    hasFifo,
    assertNoLeak,
    assertOutsideUnchanged,
    replantHardlink,
    cleanup,
  };
}
