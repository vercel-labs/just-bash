import type { DriveFsLike, DriveFsStatLike } from "./types.js";

export const bytes = (text: string): Uint8Array =>
  new TextEncoder().encode(text);

// Reads see a fixed snapshot. Only the write side advances during flush.
export function fixture(
  initial: Record<string, Uint8Array | null> = { "/": null },
): {
  drive: DriveFsLike;
  head: Map<string, Uint8Array | null>;
  remote: Map<string, Uint8Array | null>;
} {
  const head = new Map(Object.entries(initial));
  const remote = new Map(head);
  async function stat(path: string): Promise<DriveFsStatLike> {
    const data = head.get(path);
    if (data === undefined) throw { code: "ENOENT" };
    return {
      path,
      type: data ? "file" : "dir",
      size: data?.length ?? 0,
      mode: data ? 0o644 : 0o755,
      mtime: 1000,
    };
  }
  const drive: DriveFsLike = {
    stat,
    async readdir(path = "/") {
      await stat(path);
      return {
        async *[Symbol.asyncIterator]() {
          const prefix = path === "/" ? "/" : `${path}/`;
          for (const key of head.keys()) {
            if (key !== path && key.startsWith(prefix)) yield stat(key);
          }
        },
      };
    },
    async readFile(path) {
      return head.get(path) ?? new Uint8Array();
    },
    async writeFile(path, data) {
      remote.set(path, typeof data === "string" ? bytes(data) : data);
    },
    async rm(path) {
      for (const key of remote.keys()) {
        if (key === path || key.startsWith(`${path}/`)) remote.delete(key);
      }
    },
    async mkdir(path) {
      remote.set(path, null);
    },
    async flush() {
      return { revision: "committed" };
    },
    async import() {
      return { revision: "imported" };
    },
    async batch(ops, options) {
      for (const op of ops) {
        if (op.op === "writeFile") await drive.writeFile?.(op.path, op.data);
        if (op.op === "mkdir") await drive.mkdir?.(op.path);
        if (op.op === "rm") await drive.rm?.(op.path);
      }
      if (options?.flush) return drive.flush?.();
    },
  };
  return { drive, head, remote };
}
