// AST types (for plugin authors)
export type {
  CommandNode,
  PipelineNode,
  ScriptNode,
  SimpleCommandNode,
  StatementNode,
  WordNode,
} from "./ast/types.js";
export type {
  BashLogger,
  BashOptions,
  ExecOptions,
  JavaScriptConfig,
} from "./Bash.js";
export { Bash } from "./Bash.js";
export type {
  AllCommandName,
  CommandName,
  JavaScriptCommandName,
  NetworkCommandName,
  PythonCommandName,
} from "./commands/registry.js";
export {
  getCommandNames,
  getJavaScriptCommandNames,
  getNetworkCommandNames,
  getPythonCommandNames,
} from "./commands/registry.js";
// Custom commands API
export type {
  CommandContextOptions,
  CustomCommand,
  LazyCommand,
} from "./custom-commands.js";
export {
  createCommandContext,
  defineCommand,
} from "./custom-commands.js";
// Byte/text boundary helpers — required by custom commands that read
// `ctx.stdin` (an opaque `ByteString`).
export type { ByteString, OutputKind } from "./encoding.js";
export {
  bytesOutput,
  decodeBytesToUtf8,
  EMPTY_BYTES,
  encodeUtf8ToBytes,
  latin1FromBytes,
  stdoutAsBytes,
  stdoutKind,
  textOutput,
  unsafeBytesFromLatin1,
} from "./encoding.js";
export {
  isFatalExecutionError,
  rethrowFatalExecutionError,
} from "./fatal-execution-error.js";
export { InMemoryFs } from "./fs/in-memory-fs/index.js";
export type {
  BufferEncoding,
  CpOptions,
  CreateExclusiveOptions,
  DirectoryEntry,
  DirentEntry,
  FileContent,
  FileEntry,
  FileInit,
  FileSystemFactory,
  FsEntry,
  FsStat,
  InitialFiles,
  LazyFileEntry,
  LazyFileProvider,
  MkdirOptions,
  ReadFileOptions,
  RmOptions,
  SymlinkEntry,
  WriteFileOptions,
} from "./fs/interface.js";
export {
  MountableFs,
  type MountableFsOptions,
  type MountConfig,
} from "./fs/mountable-fs/index.js";
export { OverlayFs, type OverlayFsOptions } from "./fs/overlay-fs/index.js";
export {
  DEFAULT_DIR_MODE,
  DEFAULT_FILE_MODE,
  dirname,
  isSameOrDescendantPath,
  joinPath,
  MAX_SYMLINK_DEPTH,
  normalizePath,
  resolvePath,
  validatePath,
} from "./fs/path-utils.js";
export {
  ReadWriteFs,
  type ReadWriteFsOptions,
} from "./fs/read-write-fs/index.js";
export type {
  AllowedUrl,
  AllowedUrlEntry,
  NetworkConfig,
  RequestTransform,
  SecureFetch,
} from "./network/index.js";
export {
  NetworkAccessDeniedError,
  RedirectNotAllowedError,
  TooManyRedirectsError,
} from "./network/index.js";
// Parser
export { parse } from "./parser/parser.js";
export type {
  CommandFinished as SandboxCommandFinished,
  OutputMessage,
  SandboxOptions,
  WriteFilesInput,
} from "./sandbox/index.js";
// Vercel Sandbox API compatible exports
export { Command as SandboxCommand, Sandbox } from "./sandbox/index.js";
// Security module - defense-in-depth
export type {
  DefenseInDepthConfig,
  DefenseInDepthHandle,
  DefenseInDepthStats,
  DefenseInDepthStatus,
  SecurityViolation,
  SecurityViolationType,
} from "./security/index.js";
export {
  createConsoleViolationCallback,
  DefenseInDepthBox,
  SecurityViolationError,
  SecurityViolationLogger,
} from "./security/index.js";
// Transform API
export { BashTransformPipeline } from "./transform/pipeline.js";
export type { CommandCollectorMetadata } from "./transform/plugins/command-collector.js";
export { CommandCollectorPlugin } from "./transform/plugins/command-collector.js";
export type {
  TeeFileInfo,
  TeePluginMetadata,
  TeePluginOptions,
} from "./transform/plugins/tee-plugin.js";
export { TeePlugin } from "./transform/plugins/tee-plugin.js";
export { serialize } from "./transform/serialize.js";
export type {
  BashTransformResult,
  TransformContext,
  TransformPlugin,
  TransformResult,
} from "./transform/types.js";
export type {
  BashExecResult,
  Command,
  CommandContext,
  ExecResult,
  IFileSystem,
  ResolvedCommandContext,
} from "./types.js";
