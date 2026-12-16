import type { FsStat, IFileSystem } from "./interface.js";

interface EntryPathOperations {
  statForRead?(path: string): Promise<FsStat>;
  lstat?(path: string): Promise<FsStat>;
  realpath?(path: string): Promise<string>;
  replaceRegularFile?(path: string, content: Uint8Array, mode: number): boolean;
  writeFileAt?(
    path: string,
    content: Uint8Array,
    position: number,
  ): Promise<void>;
}

const entryPathOperations = Symbol("entryPathOperations");
type FileSystemWithEntryOperations = IFileSystem & {
  [entryPathOperations]?: EntryPathOperations;
};

export function registerEntryPathOperations(
  fs: IFileSystem,
  ops: EntryPathOperations,
): void {
  // @banned-pattern-ignore: the key is a module-local symbol, independent of user input.
  Object.defineProperty(fs, entryPathOperations, {
    configurable: true,
    value: ops,
  });
}

/** Check read access before a size query can invoke a lazy provider. */
export function statForRead(fs: IFileSystem, path: string): Promise<FsStat> {
  return (
    (fs as FileSystemWithEntryOperations)[entryPathOperations]?.statForRead?.(
      path,
    ) ?? fs.stat(path)
  );
}

/** Inspect an entry without loading a lazy file just to determine its type. */
export function lstatEntry(fs: IFileSystem, path: string): Promise<FsStat> {
  return (
    (fs as FileSystemWithEntryOperations)[entryPathOperations]?.lstat?.(path) ??
    fs.lstat(path)
  );
}

/** Resolve a path that will be used for a mutation on the original mount. */
export function realpathOnMount(
  fs: IFileSystem,
  path: string,
): Promise<string> {
  return (
    (fs as FileSystemWithEntryOperations)[entryPathOperations]?.realpath?.(
      path,
    ) ?? fs.realpath(path)
  );
}

export function replaceRegularFile(
  fs: IFileSystem,
  path: string,
  content: Uint8Array,
  mode: number,
): boolean {
  return (
    (fs as FileSystemWithEntryOperations)[
      entryPathOperations
    ]?.replaceRegularFile?.(path, content, mode) ?? false
  );
}

export function mergeFileWrite(
  current: Uint8Array,
  content: Uint8Array,
  position: number,
): Uint8Array {
  const result = new Uint8Array(
    Math.max(current.length, position + content.length),
  );
  result.set(current);
  result.set(content, position);
  return result;
}

export async function writeFileAt(
  fs: IFileSystem,
  path: string,
  content: Uint8Array,
  position: number,
): Promise<void> {
  const ops = (fs as FileSystemWithEntryOperations)[entryPathOperations];
  if (ops?.writeFileAt) return ops.writeFileAt(path, content, position);
  if (position === 0 && content.length >= (await fs.stat(path)).size) {
    return fs.writeFile(path, content);
  }
  const current = await fs.readFileBuffer(path);
  await fs.writeFile(path, mergeFileWrite(current, content, position));
}
