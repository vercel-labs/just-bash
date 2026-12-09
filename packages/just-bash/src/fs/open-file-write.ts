import type { ExecutionScope, ResourceLease } from "../execution-scope.js";
import { toBuffer } from "./encoding.js";
import type { BufferEncoding, IFileSystem } from "./interface.js";

const openIdentity = Symbol("openIdentity");

export type FileWriteHandle = (
  content: string,
  encoding: BufferEncoding,
  append: boolean,
) => Promise<void>;

export interface FileWriteOpenOptions {
  scope: ExecutionScope;
  append: boolean;
  prepare?: () => Promise<void>;
}

type OpenFileWrite = (
  path: string,
  options: FileWriteOpenOptions,
) => Promise<FileWriteHandle | undefined>;
const openers = new WeakMap<IFileSystem, OpenFileWrite>();
const disposables = new WeakMap<
  FileWriteHandle,
  { owners: number; close: () => Promise<void> }
>();
const scopeFiles = new WeakMap<ExecutionScope, Set<() => Promise<void>>>();

export function registerFileWriteOpener(
  fs: IFileSystem,
  open: OpenFileWrite,
): void {
  openers.set(fs, open);
}

export async function getFileWriteHandle(
  fs: IFileSystem,
  path: string,
  options: FileWriteOpenOptions,
): Promise<FileWriteHandle | undefined> {
  const open = openers.get(fs);
  if (open) return open(path, options);
  await options.prepare?.();
}

/** The opener is the first owner. FDs, saved state and prepared routes may share it. */
export function manageFileWrite(
  write: FileWriteHandle,
  close: () => Promise<void>,
  scope: ExecutionScope,
  lease?: ResourceLease,
): FileWriteHandle {
  scope.consumeWork(0, "file redirection");
  let files = scopeFiles.get(scope);
  if (!files) {
    files = new Set();
    const active = files;
    scope.registerCleanup(async () => {
      const results = await Promise.allSettled(
        [...active].map((dispose) => dispose()),
      );
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length)
        throw new AggregateError(errors, "closing file descriptors failed");
    });
    scopeFiles.set(scope, files);
  }
  const active = files;
  let closing: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    if (!closing) {
      lease?.release();
      closing = close().finally(() => active.delete(dispose));
    }
    return closing;
  };
  active.add(dispose);
  disposables.set(write, { owners: 1, close: dispose });
  return write;
}

export function retainFileWrite(write: FileWriteHandle | undefined): void {
  const resource = write && disposables.get(write);
  if (resource) resource.owners++;
}

export function releaseFileWrite(write: FileWriteHandle | undefined): void {
  const resource = write && disposables.get(write);
  if (resource && --resource.owners === 0) {
    void resource.close().catch(() => {});
  }
}

type DetachedFile = {
  chunks: Uint8Array[];
  size: number;
  resize: (added: number, released: number) => void;
};

type VirtualWriteBinding = {
  target: { path: string } | { file: DetachedFile };
  owners: number;
};

export class VirtualFileWrites {
  private readonly bindings = new Map<string, VirtualWriteBinding>();

  open(
    fs: IFileSystem,
    path: string,
    identity: string,
    scope: ExecutionScope,
  ): FileWriteHandle {
    const binding: VirtualWriteBinding = this.bindings.get(path) ?? {
      target: { path },
      owners: 0,
    };
    const write: FileWriteHandle = async (content, encoding, append) => {
      const { target } = binding;
      if ("file" in target) {
        const { file } = target;
        const buffer = toBuffer(content, encoding);
        file.resize(buffer.length, append ? 0 : file.size);
        if (!append) {
          file.chunks = [];
          file.size = 0;
        }
        if (buffer.length) file.chunks.push(buffer);
        file.size += buffer.length;
        return;
      }
      const options = { encoding, [openIdentity]: identity };
      if (append) await fs.appendFile(target.path, content, options);
      else await fs.writeFile(target.path, content, options);
    };
    const handle = manageFileWrite(
      write,
      async () => {
        if (--binding.owners !== 0) return;
        const { target } = binding;
        if ("path" in target) this.bindings.delete(target.path);
        else {
          target.file.resize(0, target.file.size);
          target.file.chunks = [];
        }
      },
      scope,
    );
    binding.owners++;
    this.bindings.set(path, binding);
    return handle;
  }

  has(path: string): boolean {
    return this.bindings.has(path);
  }

  unlink(path: string, file: DetachedFile): void {
    const binding = this.bindings.get(path);
    if (!binding) return;
    binding.target = { file };
    this.bindings.delete(path);
  }

  rename(source: string, destination: string): void {
    const active = this.bindings.get(source);
    if (!active) return;
    active.target = { path: destination };
    this.bindings.delete(source);
    this.bindings.set(destination, active);
  }
}

export function isOpenFileWrite(
  options: unknown,
  identity: string | undefined,
  path: string,
): boolean {
  if (options && typeof options === "object" && openIdentity in options) {
    if (options[openIdentity] !== identity) {
      throw new Error(`EBADF: opened file changed, write '${path}'`);
    }
    return true;
  }
  return false;
}
