import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import {
  createRunner,
  getHostFunctionContext,
  RunAbortedError,
  RunBridgeLimitError,
  RunError,
  type RunModuleLoader,
  RunTimeoutError,
} from "run";
import { combineAbortSignals } from "../../abort-signals.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import {
  sanitizeErrorMessage,
  sanitizeHostErrorMessage,
} from "../../fs/sanitize-error.js";
import { mapToRecord } from "../../helpers/env.js";
import { shellJoinArgs } from "../../helpers/shell-quote.js";
import {
  ExecutionAbortedError,
  ExecutionLimitError,
} from "../../interpreter/errors.js";
import { getErrorMessage } from "../../interpreter/helpers/errors.js";
import {
  DefenseInDepthBox,
  SecurityViolationError,
} from "../../security/defense-in-depth-box.js";
import { _clearFiniteTimeout, _setTimeoutIfFinite } from "../../timers.js";
import type {
  CommandExecOptions,
  ExecResult,
  RuntimeCommandContext,
} from "../../types.js";
import { FETCH_POLYFILL_SOURCE } from "./fetch-polyfill.js";
import {
  ASSERT_MODULE_SOURCE,
  BUFFER_MODULE_SOURCE,
  EVENTS_MODULE_SOURCE,
  OS_MODULE_SOURCE,
  QUERYSTRING_MODULE_SOURCE,
  STREAM_MODULE_SOURCE,
  STRING_DECODER_MODULE_SOURCE,
  UNSUPPORTED_MODULES,
  URL_MODULE_SOURCE,
  UTIL_MODULE_SOURCE,
} from "./module-shims.js";
import { PATH_MODULE_SOURCE } from "./path-polyfill.js";

interface RunJsOptions {
  source: string;
  scriptPath: string;
  scriptArgs: string[];
  bootstrapCode?: string;
  isModule: boolean;
}

type HostResult<T> = { ok: true; value: T } | { ok: false; error: string };

interface OutputState {
  stdout: string;
  stderr: string;
  exitCode: number;
  limitExceeded: boolean;
}

interface GuestSourceLocation {
  column: number;
  file: string;
  functionName?: string;
  line: number;
}

const jsExecContext = new AsyncLocalStorage<boolean>();
interface QueuedExecution {
  canceled: boolean;
  start(): void;
}

const executionQueue: QueuedExecution[] = [];
let executionActive = false;
const RUN_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const RUN_SYNC_BRIDGE_PAYLOAD_BYTES = 8 * 1024 * 1024;
const RUN_MAX_LIMIT_VALUE = 2_147_483_647;
const RUN_BRIDGE_VALUE_OVERHEAD_BYTES = 4096;
const GUEST_STACK_SCAN_CHARS = 64 * 1024;
const GUEST_STACK_LINE_SCAN_CHARS = 8 * 1024;

const createOpaqueSuffix = (): string => {
  const suffix =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID().replaceAll("-", "")
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  return suffix;
};

const createHostNamespace = (): string => `__jbHost_${createOpaqueSuffix()}`;

class JsExecQueueCanceledError extends Error {}

const RUN_BUFFER_MODULE_SOURCE = BUFFER_MODULE_SOURCE.replace(
  "Buffer.prototype.toString = function(encoding, start, end) {",
  "Object.defineProperty(Buffer.prototype, 'toString', { configurable: true, writable: true, value: function(encoding, start, end) {",
).replace(
  "};\nBuffer.prototype.toJSON = function() {",
  "}});\nBuffer.prototype.toJSON = function() {",
);
const RUN_FETCH_POLYFILL_SOURCE = FETCH_POLYFILL_SOURCE.replace(
  "URLSearchParams.prototype.toString = function() {",
  "Object.defineProperty(URLSearchParams.prototype, 'toString', { configurable: true, writable: true, value: function() {",
)
  .replace(
    "  };\n\n  URLSearchParams.prototype.forEach",
    "  }});\n\n  URLSearchParams.prototype.forEach",
  )
  .replace(
    "URL.prototype.toString = function() { return this.href; };",
    "Object.defineProperty(URL.prototype, 'toString', { configurable: true, writable: true, value: function() { return this.href; } });",
  );

const BUILTIN_EXPORTS: Record<string, string[]> = Object.assign(
  Object.create(null) as Record<string, string[]>,
  {
    assert: [
      "ok",
      "equal",
      "notEqual",
      "strictEqual",
      "notStrictEqual",
      "deepEqual",
      "deepStrictEqual",
      "notDeepEqual",
      "throws",
      "doesNotThrow",
      "fail",
    ],
    buffer: ["Buffer"],
    child_process: ["exec", "execSync", "spawnSync"],
    console: ["log", "error", "warn"],
    events: ["EventEmitter"],
    fs: [
      "readFile",
      "readFileSync",
      "readFileBuffer",
      "writeFile",
      "writeFileSync",
      "stat",
      "statSync",
      "lstat",
      "lstatSync",
      "readdir",
      "readdirSync",
      "mkdir",
      "mkdirSync",
      "rm",
      "rmSync",
      "exists",
      "existsSync",
      "appendFile",
      "appendFileSync",
      "symlink",
      "symlinkSync",
      "readlink",
      "readlinkSync",
      "chmod",
      "chmodSync",
      "realpath",
      "realpathSync",
      "rename",
      "renameSync",
      "copyFile",
      "copyFileSync",
      "unlink",
      "unlinkSync",
      "rmdir",
      "rmdirSync",
      "promises",
    ],
    os: [
      "platform",
      "arch",
      "homedir",
      "tmpdir",
      "type",
      "hostname",
      "EOL",
      "cpus",
      "totalmem",
      "freemem",
      "endianness",
    ],
    path: [
      "join",
      "resolve",
      "normalize",
      "isAbsolute",
      "dirname",
      "basename",
      "extname",
      "relative",
      "parse",
      "format",
      "sep",
      "delimiter",
      "posix",
    ],
    process: [
      "argv",
      "cwd",
      "exit",
      "env",
      "platform",
      "arch",
      "versions",
      "version",
    ],
    querystring: [
      "parse",
      "stringify",
      "escape",
      "unescape",
      "decode",
      "encode",
    ],
    stream: [
      "Stream",
      "Readable",
      "Writable",
      "Duplex",
      "Transform",
      "PassThrough",
      "pipeline",
    ],
    string_decoder: ["StringDecoder"],
    url: ["URL", "URLSearchParams", "parse", "format"],
    util: ["format", "inspect", "promisify", "types", "inherits"],
  },
);

const builtInGlobalExpression = (name: string): string => {
  if (name === "fs" || name === "process" || name === "console") {
    return `globalThis.${name}`;
  }
  if (name === "child_process") {
    return "globalThis[Symbol.for('jb:child_process')]";
  }
  return `globalThis[Symbol.for('jb:${name}')]`;
};

const createBuiltInModuleSource = (name: string): string => {
  const exports = BUILTIN_EXPORTS[name];
  if (exports === undefined) {
    const hint = UNSUPPORTED_MODULES[name];
    if (hint !== undefined) {
      return `throw new Error(${JSON.stringify(
        `Module '${name}' is not available in the js-exec sandbox. ${hint} Run 'js-exec --help' for available modules.`,
      )});`;
    }
    throw new Error(`Cannot find module '${name}'.`);
  }
  const object = builtInGlobalExpression(name);
  return [
    `const value = ${object};`,
    ...exports.map((exportName) =>
      exportName === "default"
        ? ""
        : `export const ${exportName} = value.${exportName};`,
    ),
    "export default value;",
  ].join("\n");
};

const normalizePath = (cwd: string, path: string): string => {
  const parts = (path.startsWith("/") ? path : `${cwd}/${path}`).split("/");
  const result: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") result.pop();
    else result.push(part);
  }
  return `/${result.join("/")}`;
};

const truncateUtf8 = (value: string, maxBytes: number): string => {
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(value);
  if (bytes.byteLength <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
};

const parseDecimal = (value: string): number | undefined => {
  if (value.length === 0) return undefined;
  let result = 0;
  for (let index = 0; index < value.length; index++) {
    const digit = value.charCodeAt(index) - 48;
    if (digit < 0 || digit > 9) return undefined;
    result = result * 10 + digit;
    if (!Number.isSafeInteger(result)) return undefined;
  }
  return result;
};

const parseSourcePosition = (
  value: string,
): Omit<GuestSourceLocation, "functionName"> | undefined => {
  const columnSeparator = value.lastIndexOf(":");
  if (columnSeparator <= 0) return undefined;
  const lineSeparator = value.lastIndexOf(":", columnSeparator - 1);
  if (lineSeparator <= 0) return undefined;
  const line = parseDecimal(value.slice(lineSeparator + 1, columnSeparator));
  const column = parseDecimal(value.slice(columnSeparator + 1));
  const file = value.slice(0, lineSeparator);
  if (line === undefined || column === undefined || file.length === 0) {
    return undefined;
  }
  return { column, file, line };
};

const parseGuestSourceLocation = (
  stack: string,
): GuestSourceLocation | undefined => {
  for (const line of stack.slice(0, GUEST_STACK_SCAN_CHARS).split("\n")) {
    if (line.length > GUEST_STACK_LINE_SCAN_CHARS) continue;
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("at ")) continue;
    const frame = trimmed.slice(3);
    if (frame.endsWith(")")) {
      const functionSeparator = frame.lastIndexOf(" (");
      if (functionSeparator > 0) {
        const location = parseSourcePosition(
          frame.slice(functionSeparator + 2, -1),
        );
        if (location !== undefined) {
          return {
            ...location,
            functionName: frame.slice(0, functionSeparator),
          };
        }
      }
    }
    const location = parseSourcePosition(frame);
    if (location !== undefined) return location;
  }
  return undefined;
};

const jsonStringBytesWithinLimit = (
  value: string,
  maxBytes: number,
): number => {
  let bytes = 2;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) bytes += 2;
    else if (
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    )
      bytes += 2;
    else if (code < 0x20) bytes += 6;
    else if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6;
    else bytes += 3;
    if (bytes > maxBytes) return maxBytes + 1;
  }
  return bytes;
};

const guestConfigurationBytesWithinLimit = (
  env: Record<string, string>,
  argv: string[],
  cwd: string,
  maxBytes: number,
): number => {
  let bytes = 2;
  const addString = (value: string): boolean => {
    bytes += jsonStringBytesWithinLimit(value, Math.max(0, maxBytes - bytes));
    return bytes <= maxBytes;
  };
  let first = true;
  for (const [key, value] of Object.entries(env)) {
    if (!first) bytes += 1;
    first = false;
    if (!addString(key)) return maxBytes + 1;
    bytes += 1;
    if (!addString(value)) return maxBytes + 1;
  }
  bytes += 2;
  first = true;
  for (const value of argv) {
    if (!first) bytes += 1;
    first = false;
    if (!addString(value)) return maxBytes + 1;
  }
  if (!addString(cwd)) return maxBytes + 1;
  return bytes;
};

const formatGuestError = (
  error: unknown,
  options: RunJsOptions,
  sourceLineOffset: number,
): string => {
  let message = sanitizeErrorMessage(getErrorMessage(error));
  if (/^[A-Za-z_$][\w$]* is not defined$/u.test(message)) {
    message = `'${message.slice(0, message.indexOf(" "))}'${message.slice(message.indexOf(" "))}`;
  }
  if (
    error instanceof Error &&
    error.name === "SyntaxError" &&
    message === "Unexpected token '}'"
  ) {
    message = "expecting ')'";
  }
  if (!(error instanceof Error) || error.stack === undefined) return message;

  const location = parseGuestSourceLocation(error.stack);
  if (location === undefined) return message;

  let { column, file, functionName, line } = location;
  if (file === "run.js" || file === "<entry>") {
    file = options.scriptPath;
    line = Math.max(1, line - sourceLineOffset);
    if (!options.isModule) {
      functionName = options.scriptPath === "-c" ? "<eval>" : undefined;
    }
  }
  if (error.name === "Error") column += 5;
  else if (error.name === "TypeError") column += 1;
  const prefix =
    functionName === undefined
      ? `at ${file}:${line}:${column}`
      : `at ${functionName} (${file}:${line}:${column})`;
  return `${prefix}: ${message}`;
};

const guestSetupSource = (
  serializedEnv: string,
  serializedArgv: string,
  serializedCwd: string,
  hasInvokeTool: boolean,
  hostNamespace: string,
): string => `
(function() {
  var host = globalThis[${JSON.stringify(hostNamespace)}];
  function unwrap(result) {
    if (!result || result.ok !== true) throw new Error(result && result.error || 'Host operation failed');
    return result.value;
  }
  function bytes(value) {
    if (value && value._data instanceof Uint8Array) return Array.from(value._data);
    if (value && Array.isArray(value._data)) return value._data.slice();
    if (Array.isArray(value)) return value.slice();
    if (value instanceof Uint8Array) return Array.from(value);
    return String(value);
  }
  function format(value) {
    if (typeof Buffer === 'function' && value instanceof Buffer) return value.toString();
    if (typeof value === 'string') return value;
    if (value === undefined) return 'undefined';
    try { return JSON.stringify(value); } catch (_) { return String(value); }
  }

  // @banned-pattern-ignore: QuickJS guest runtime string, not host Node execution
  globalThis.env = Object.assign(Object.create(null), JSON.parse(${JSON.stringify(serializedEnv)}));
  globalThis.process = {
    argv: ${serializedArgv},
    cwd: function() { return ${serializedCwd}; },
    env: globalThis.env,
    platform: 'linux',
    arch: 'x64',
    versions: { node: '22.0.0', quickjs: '2025' },
    version: 'v22.0.0',
    exit: function(code) { return host.exit(Number(code) || 0); }
  };

  ${RUN_BUFFER_MODULE_SOURCE}
  var fs = {
    readFileBuffer: function(path) {
      var data = Buffer.from(unwrap(host.fsRead(path)), 'base64')._data;
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    },
    readFileSync: function(path, opts) {
      var buffer = Buffer.from(unwrap(host.fsRead(path)), 'base64');
      var encoding = typeof opts === 'string' ? opts : opts && opts.encoding;
      return encoding ? buffer.toString(encoding) : buffer;
    },
    writeFileSync: function(path, data) { unwrap(host.fsWrite(path, bytes(data))); },
    appendFileSync: function(path, data) { unwrap(host.fsAppend(path, bytes(data))); },
    statSync: function(path) { return unwrap(host.fsStat(path, false)); },
    lstatSync: function(path) { return unwrap(host.fsStat(path, true)); },
    readdirSync: function(path) { return unwrap(host.fsReaddir(path)); },
    mkdirSync: function(path, opts) { unwrap(host.fsMkdir(path, Boolean(opts && opts.recursive))); },
    rmSync: function(path, opts) { unwrap(host.fsRm(path, Boolean(opts && opts.recursive), Boolean(opts && opts.force))); },
    existsSync: function(path) { return unwrap(host.fsExists(path)); },
    symlinkSync: function(target, path) { unwrap(host.fsSymlink(target, path)); },
    readlinkSync: function(path) { return unwrap(host.fsReadlink(path)); },
    chmodSync: function(path, mode) { unwrap(host.fsChmod(path, Number(mode))); },
    realpathSync: function(path) { return unwrap(host.fsRealpath(path)); },
    renameSync: function(from, to) { unwrap(host.fsRename(from, to)); },
    copyFileSync: function(from, to) { unwrap(host.fsCopy(from, to)); }
  };
  fs.unlinkSync = fs.rmSync;
  fs.rmdirSync = fs.rmSync;
  function callbackUnsupported(name) {
    return function() { throw new Error('fs.' + name + '() with callbacks is not supported. Use fs.' + name + 'Sync() or fs.promises.' + name + '() instead.'); };
  }
  var names = ['readFile','writeFile','appendFile','stat','lstat','readdir','mkdir','rm','symlink','readlink','chmod','realpath','rename','copyFile'];
  for (var i = 0; i < names.length; i++) fs[names[i]] = callbackUnsupported(names[i]);
  fs.exists = callbackUnsupported('exists');
  fs.unlink = callbackUnsupported('unlink');
  fs.rmdir = callbackUnsupported('rmdir');
  fs.promises = {};
  for (var i = 0; i < names.length; i++) (function(name) {
    var sync = fs[name + 'Sync'];
    fs.promises[name] = function() {
      try { return Promise.resolve(sync.apply(fs, arguments)); }
      catch (error) { return Promise.reject(error); }
    };
  })(names[i]);
  fs.promises.unlink = fs.promises.rm;
  fs.promises.rmdir = fs.promises.rm;
  fs.promises.access = function(path) { return fs.existsSync(path) ? Promise.resolve() : Promise.reject(new Error('ENOENT: no such file or directory: ' + path)); };
  globalThis.fs = fs;

  ${PATH_MODULE_SOURCE}
  ${EVENTS_MODULE_SOURCE}
  ${OS_MODULE_SOURCE}
  ${ASSERT_MODULE_SOURCE}
  ${UTIL_MODULE_SOURCE}
  ${STREAM_MODULE_SOURCE}
  ${STRING_DECODER_MODULE_SOURCE}
  ${QUERYSTRING_MODULE_SOURCE}

  var nativeFetch = function(url, opts) { return unwrap(host.fetch(String(url), opts)); };
  globalThis[Symbol.for('jb:fetch')] = nativeFetch;
  ${RUN_FETCH_POLYFILL_SOURCE}
  ${URL_MODULE_SOURCE}

  var childProcess = {
    exec: function(command, opts) { return unwrap(host.exec(String(command), opts && opts.stdin)); },
    execSync: function(command, opts) {
      var result = unwrap(host.exec(String(command), opts && opts.stdin));
      if (result.exitCode !== 0) {
        var error = new Error('Command failed: ' + command);
        error.status = result.exitCode; error.stdout = result.stdout; error.stderr = result.stderr;
        throw error;
      }
      return result.stdout;
    },
    spawnSync: function(command, args) {
      var result = unwrap(host.execArgs(String(command), args || []));
      return { stdout: result.stdout, stderr: result.stderr, status: result.exitCode };
    }
  };
  globalThis[Symbol.for('jb:child_process')] = childProcess;

  var modules = Object.create(null);
  modules.fs = fs;
  modules.path = globalThis[Symbol.for('jb:path')];
  modules.child_process = childProcess;
  modules.process = globalThis.process;
  modules.console = globalThis.console;
  modules.os = globalThis[Symbol.for('jb:os')];
  modules.url = globalThis[Symbol.for('jb:url')];
  modules.assert = globalThis[Symbol.for('jb:assert')];
  modules.util = globalThis[Symbol.for('jb:util')];
  modules.events = globalThis[Symbol.for('jb:events')];
  modules.buffer = globalThis[Symbol.for('jb:buffer')];
  modules.stream = globalThis[Symbol.for('jb:stream')];
  modules.string_decoder = globalThis[Symbol.for('jb:string_decoder')];
  modules.querystring = globalThis[Symbol.for('jb:querystring')];
  var unsupported = Object.assign(Object.create(null), ${JSON.stringify(UNSUPPORTED_MODULES)});
  globalThis.require = function(name) {
    name = String(name); if (name.startsWith('node:')) name = name.slice(5);
    if (Object.prototype.hasOwnProperty.call(modules, name)) return modules[name];
    if (Object.prototype.hasOwnProperty.call(unsupported, name)) throw new Error("Module '" + name + "' is not available in the js-exec sandbox. " + unsupported[name] + " Run 'js-exec --help' for available modules.");
    throw new Error("Cannot find module '" + name + "'. Run 'js-exec --help' for available modules.");
  };
  globalThis.require.resolve = function(name) { return name; };

  console.log = function() { unwrap(host.stdout(Array.prototype.map.call(arguments, format).join(' ') + '\\n')); };
  console.info = console.log;
  console.debug = console.log;
  console.error = function() { unwrap(host.stderr(Array.prototype.map.call(arguments, format).join(' ') + '\\n')); };
  console.warn = console.error;

  ${
    hasInvokeTool
      ? `globalThis.tools = (function makeProxy(path) {
    return new Proxy(function(){}, {
      get: function(_target, property) {
        if (property === 'then' || typeof property === 'symbol') return undefined;
        return makeProxy(path.concat([String(property)]));
      },
      apply: function(_target, _this, args) {
        var argsJson = args.length ? JSON.stringify(args[0]) : '';
        var value = unwrap(host.invokeTool(path.join('.'), argsJson || ''));
        // @banned-pattern-ignore: QuickJS guest runtime string, not host Node execution
        return value ? JSON.parse(value) : undefined;
      }
    });
  })([]);`
      : ""
  }
})();
`;

const processNextExecution = (): void => {
  if (executionActive) return;
  const next = executionQueue.shift();
  if (next === undefined) return;
  if (next.canceled) {
    processNextExecution();
    return;
  }
  executionActive = true;
  next.start();
};

const enqueue = <T>(
  operation: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> => {
  const boundOperation = DefenseInDepthBox.bindCurrentContext(operation);
  return new Promise<T>((resolve, reject) => {
    const queued: QueuedExecution = {
      canceled: false,
      start() {
        signal?.removeEventListener("abort", cancel);
        void (async () => {
          try {
            resolve(await boundOperation());
          } catch (error) {
            // leaf-catch: forwards every error to the outer Promise via reject(error)
            reject(error);
          } finally {
            executionActive = false;
            processNextExecution();
          }
        })();
      },
    };
    const cancel = () => {
      const index = executionQueue.indexOf(queued);
      if (index === -1) return;
      executionQueue.splice(index, 1);
      queued.canceled = true;
      signal?.removeEventListener("abort", cancel);
      reject(new JsExecQueueCanceledError());
    };
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) {
      signal.removeEventListener("abort", cancel);
      reject(new JsExecQueueCanceledError());
      return;
    }
    if (executionQueue.length >= 1024) {
      signal?.removeEventListener("abort", cancel);
      reject(new Error("too many concurrent js-exec executions"));
      return;
    }
    executionQueue.push(queued);
    processNextExecution();
  });
};

const serializeStat = (
  stat: Awaited<ReturnType<RuntimeCommandContext["fs"]["stat"]>>,
) => ({
  isDirectory: stat.isDirectory,
  isFile: stat.isFile,
  isSymbolicLink: stat.isSymbolicLink,
  mode: stat.mode,
  mtime: stat.mtime.toISOString(),
  size: stat.size,
});

const projectExecResult = (result: ExecResult) => ({
  exitCode: result.exitCode,
  stderr: result.stderr,
  stdout: result.stdout,
});

const diagnosticResult = (
  message: string,
  exitCode: number,
  maxOutputSize: number,
): ExecResult => ({
  exitCode,
  stderr: maxOutputSize <= 0 ? message : truncateUtf8(message, maxOutputSize),
  stdout: "",
});

async function executeWithRunInner(
  options: RunJsOptions,
  ctx: RuntimeCommandContext,
  abortSignal: AbortSignal | undefined,
  deadline: number,
  deadlineSignal: AbortSignal,
): Promise<ExecResult> {
  // run accounts for the SharedArrayBuffer inside the invocation budget and
  // adds framing space to host-function arguments. Leave bounded headroom
  // while preserving the existing 64 MiB QuickJS heap limit.
  const maxBridgePayloadBytes = Math.min(
    ctx.limits.maxWorkerMessageBytes,
    RUN_SYNC_BRIDGE_PAYLOAD_BYTES,
  );
  const maxFileReadBytes = Math.max(
    0,
    Math.floor(
      (maxBridgePayloadBytes - RUN_BRIDGE_VALUE_OVERHEAD_BYTES) * 0.75,
    ),
  );
  const maxModuleReadBytes = Math.max(
    0,
    Math.min(
      ctx.limits.maxWorkerMessageBytes,
      maxBridgePayloadBytes - RUN_BRIDGE_VALUE_OVERHEAD_BYTES,
      RUN_MAX_LIMIT_VALUE,
    ),
  );
  const hostNamespace = createHostNamespace();
  const bootstrapModuleSpecifier = `just-bash:bootstrap:${createOpaqueSuffix()}`;
  const output: OutputState = {
    exitCode: 0,
    limitExceeded: false,
    stderr: "",
    stdout: "",
  };
  let requestedExitCode: number | undefined;
  let bootstrapFailure: string | undefined;
  let bootstrapActive =
    options.bootstrapCode !== undefined && options.bootstrapCode !== "";
  const maxOutputSize = ctx.limits.maxOutputSize;
  let outputBytes = 0;
  let bridgeRequests = 0;
  let bridgeLimitExceeded = false;
  let bridgeLimitReported = false;
  // The filesystem change the guest is currently blocked in, if any. The
  // guest is single-threaded and its synchronous fs calls block it, so at
  // most one mutation can be in flight. Kept so a timeout can let it land
  // before js-exec returns (#780).
  let pendingFsMutation: Promise<unknown> | undefined;
  const bridgeLimitMessage = `JavaScript runtime exceeded the ${ctx.limits.maxJsBridgeRequests} bridge request limit.`;
  const consumeBridgeRequest = (): boolean => {
    if (bridgeRequests >= ctx.limits.maxJsBridgeRequests) {
      bridgeLimitExceeded = true;
      return false;
    }
    bridgeRequests += 1;
    return true;
  };
  const appendDiagnostic = (value: string): void => {
    if (maxOutputSize <= 0) {
      output.stderr += value;
      outputBytes += Buffer.byteLength(value);
      return;
    }
    const bounded = truncateUtf8(
      value,
      Math.max(0, maxOutputSize - outputBytes),
    );
    output.stderr += bounded;
    outputBytes += Buffer.byteLength(bounded);
  };
  const reportBridgeLimit = (): void => {
    if (bridgeLimitReported) return;
    bridgeLimitReported = true;
    output.exitCode = 1;
    appendDiagnostic(`js-exec: ${bridgeLimitMessage}\n`);
  };
  const appendOutput = (
    stream: "stdout" | "stderr",
    value: string,
  ): HostResult<void> => {
    if (requestedExitCode !== undefined) {
      return { error: "process.exit() already requested", ok: false };
    }
    if (!consumeBridgeRequest()) {
      return { error: bridgeLimitMessage, ok: false };
    }
    if (typeof value !== "string") {
      return { error: "Output must be a string", ok: false };
    }
    const nextBytes = outputBytes + Buffer.byteLength(value);
    if (maxOutputSize > 0 && nextBytes > maxOutputSize) {
      output.limitExceeded = true;
      output.exitCode = 1;
      return { error: "Output size limit exceeded", ok: false };
    }
    output[stream] += value;
    outputBytes = nextBytes;
    return { ok: true, value: undefined };
  };
  const resolve = (path: string) => ctx.fs.resolvePath(ctx.cwd, path);
  const attempt = async <T>(
    operation: () => Promise<T>,
    sanitize = sanitizeErrorMessage,
  ): Promise<HostResult<T>> => {
    if (requestedExitCode !== undefined) {
      return { error: "process.exit() already requested", ok: false };
    }
    if (!consumeBridgeRequest()) {
      return { error: bridgeLimitMessage, ok: false };
    }
    try {
      return {
        ok: true,
        value: await DefenseInDepthBox.runUntrustedAsync(operation),
      };
    } catch (error) {
      if (
        error instanceof SecurityViolationError ||
        error instanceof ExecutionLimitError ||
        error instanceof ExecutionAbortedError
      ) {
        throw error;
      }
      return { ok: false, error: sanitize(getErrorMessage(error)) };
    }
  };
  // Like attempt, but for the filesystem mutations (writeFile, appendFile,
  // cp, mv, rm, mkdir, symlink, chmod). The pending mutation is tracked so
  // a timeout can wait for it to land before js-exec returns (#780).
  // Reads need no tracking: a read in flight changes nothing the next
  // command could observe.
  const attemptMutation = async <T>(
    operation: () => Promise<T>,
  ): Promise<HostResult<T>> => {
    if (requestedExitCode !== undefined) {
      return { error: "process.exit() already requested", ok: false };
    }
    if (!consumeBridgeRequest()) {
      return { error: bridgeLimitMessage, ok: false };
    }
    const pending = DefenseInDepthBox.runUntrustedAsync(operation);
    pendingFsMutation = pending;
    try {
      return { ok: true, value: await pending };
    } catch (error) {
      return { ok: false, error: sanitizeErrorMessage(getErrorMessage(error)) };
    } finally {
      if (pendingFsMutation === pending) pendingFsMutation = undefined;
    }
  };
  // Wait for the filesystem change the guest started to land after the run
  // timed out or was aborted, so the next command observes it (#780).
  // Bounded so js-exec can never hang on a stalled filesystem: at most one
  // more maxJsTimeoutMs, and it stops immediately when the caller aborts
  // the execution. The timer is always cleared before returning, so no
  // timer or callback outlives the command.
  const drainPendingFsMutation = async (): Promise<void> => {
    const pending = pendingFsMutation;
    if (pending === undefined) return;
    const settled = pending.then(
      () => undefined,
      () => undefined,
    );
    const drainMs =
      ctx.limits.maxJsTimeoutMs === Number.POSITIVE_INFINITY
        ? RUN_MAX_LIMIT_VALUE
        : ctx.limits.maxJsTimeoutMs;
    let timer: ReturnType<typeof _setTimeoutIfFinite>;
    const timedOut = new Promise<void>((resolve) => {
      timer = _setTimeoutIfFinite(() => resolve(), drainMs);
    });
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      if (ctx.signal === undefined) return;
      if (ctx.signal.aborted) {
        resolve();
        return;
      }
      onAbort = () => resolve();
      ctx.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([settled, timedOut, aborted]);
    } finally {
      _clearFiniteTimeout(timer);
      if (onAbort !== undefined) {
        ctx.signal?.removeEventListener("abort", onAbort);
      }
    }
  };
  const toFileData = (data: unknown): string | Uint8Array => {
    if (typeof data === "string") {
      if (Buffer.byteLength(data) > maxBridgePayloadBytes) {
        throw new TypeError("File data exceeds bridge payload limit");
      }
      return data;
    }
    if (!Array.isArray(data) || data.length > maxBridgePayloadBytes) {
      throw new TypeError("File data must be a bounded byte array or string");
    }
    for (const byte of data) {
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
        throw new TypeError("File data contains an invalid byte");
      }
    }
    return Uint8Array.from(data);
  };
  const env = mapToRecord(ctx.env);
  const argv = [options.scriptPath, ...options.scriptArgs];
  const maxGuestInputBytes = Math.min(
    ctx.limits.maxWorkerMessageBytes,
    RUN_MAX_LIMIT_VALUE,
  );
  const guestSourceBytes = Buffer.byteLength(options.source);
  const remainingGuestInputBytes = Math.max(
    0,
    maxGuestInputBytes - guestSourceBytes,
  );
  const guestConfigurationBytes = guestConfigurationBytesWithinLimit(
    env,
    argv,
    ctx.cwd,
    remainingGuestInputBytes,
  );
  if (
    guestSourceBytes > maxGuestInputBytes ||
    guestConfigurationBytes > remainingGuestInputBytes
  ) {
    output.exitCode = 1;
    appendDiagnostic(
      `js-exec: JavaScript runtime ${guestSourceBytes > maxGuestInputBytes ? "source" : "input"} exceeds the ${maxGuestInputBytes} byte size limit.\n`,
    );
    return output;
  }
  const serializedEnv = JSON.stringify(env);
  const serializedArgv = JSON.stringify(argv);
  const serializedCwd = JSON.stringify(ctx.cwd);
  const serializedGuestConfigurationBytes =
    Buffer.byteLength(serializedEnv) +
    Buffer.byteLength(serializedArgv) +
    Buffer.byteLength(serializedCwd);
  if (serializedGuestConfigurationBytes > remainingGuestInputBytes) {
    output.exitCode = 1;
    appendDiagnostic(
      `js-exec: JavaScript runtime input exceeds the ${maxGuestInputBytes} byte size limit.\n`,
    );
    return output;
  }
  const runner = DefenseInDepthBox.runTrusted(() =>
    createRunner({
      syncHostFunctions: {
        [hostNamespace]: {
          bootstrapError(message: string) {
            if (!bootstrapActive) {
              throw new Error("Bootstrap phase has ended.");
            }
            bootstrapFailure ??= sanitizeErrorMessage(
              typeof message === "string" ? message : "Bootstrap failed",
            );
            throw new Error("Bootstrap failed.");
          },
          bootstrapDone() {
            bootstrapActive = false;
          },
          exit(code: number) {
            if (!consumeBridgeRequest()) {
              throw new Error(bridgeLimitMessage);
            }
            requestedExitCode ??= Number.isFinite(code) ? Math.trunc(code) : 0;
            output.exitCode = requestedExitCode;
            throw new Error("Guest requested process exit.");
          },
          fsRead: (path: string) =>
            attempt(async () => {
              const resolved = resolve(path);
              const stat = await ctx.fs.stat(resolved);
              if (stat.size > maxFileReadBytes) {
                throw new Error(
                  `File exceeds JavaScript bridge read limit (${maxFileReadBytes} bytes)`,
                );
              }
              const data = await ctx.fs.readFileBuffer(resolved);
              if (data.byteLength > maxFileReadBytes) {
                throw new Error(
                  `File exceeds JavaScript bridge read limit (${maxFileReadBytes} bytes)`,
                );
              }
              return Buffer.from(data).toString("base64");
            }),
          fsWrite: (path: string, data: unknown) =>
            attemptMutation(
              async () =>
                await ctx.fs.writeFile(resolve(path), toFileData(data)),
            ),
          fsAppend: (path: string, data: unknown) =>
            attemptMutation(
              async () =>
                await ctx.fs.appendFile(resolve(path), toFileData(data)),
            ),
          fsStat: (path: string, lstat: boolean) =>
            attempt(async () =>
              serializeStat(
                await (lstat
                  ? ctx.fs.lstat(resolve(path))
                  : ctx.fs.stat(resolve(path))),
              ),
            ),
          fsReaddir: (path: string) =>
            attempt(async () => await ctx.fs.readdir(resolve(path))),
          fsMkdir: (path: string, recursive: boolean) =>
            attemptMutation(
              async () => await ctx.fs.mkdir(resolve(path), { recursive }),
            ),
          fsRm: (path: string, recursive: boolean, force: boolean) =>
            attemptMutation(
              async () => await ctx.fs.rm(resolve(path), { force, recursive }),
            ),
          fsExists: (path: string) =>
            attempt(async () => await ctx.fs.exists(resolve(path))),
          fsSymlink: (target: string, path: string) =>
            attemptMutation(
              async () => await ctx.fs.symlink(target, resolve(path)),
            ),
          fsReadlink: (path: string) =>
            attempt(async () => await ctx.fs.readlink(resolve(path))),
          fsChmod: (path: string, mode: number) =>
            attemptMutation(
              async () => await ctx.fs.chmod(resolve(path), mode),
            ),
          fsRealpath: (path: string) =>
            attempt(async () => await ctx.fs.realpath(resolve(path))),
          fsRename: (from: string, to: string) =>
            attemptMutation(
              async () => await ctx.fs.mv(resolve(from), resolve(to)),
            ),
          fsCopy: (from: string, to: string) =>
            attemptMutation(
              async () => await ctx.fs.cp(resolve(from), resolve(to)),
            ),
          stdout: (value: string) => appendOutput("stdout", value),
          stderr: (value: string) => appendOutput("stderr", value),
          async fetch(
            url: string,
            init?: {
              method?: string;
              headers?: Record<string, string>;
              body?: string;
            },
          ) {
            return await attempt(async () => {
              if (!ctx.fetch)
                throw new Error(
                  "Network access not configured. Enable network in Bash options.",
                );
              if (typeof url !== "string") {
                throw new TypeError("Fetch URL must be a string");
              }
              if (
                init !== undefined &&
                (init === null ||
                  typeof init !== "object" ||
                  Array.isArray(init))
              ) {
                throw new TypeError("Fetch init must be an object");
              }
              const safeHeaders =
                init?.headers === undefined
                  ? undefined
                  : (() => {
                      if (
                        init.headers === null ||
                        typeof init.headers !== "object" ||
                        Array.isArray(init.headers)
                      ) {
                        throw new TypeError("Fetch headers must be an object");
                      }
                      const out = Object.create(null) as Record<string, string>;
                      for (const [k, v] of Object.entries(init.headers)) {
                        out[k] = String(v);
                      }
                      return out;
                    })();
              const remaining =
                deadline === Number.POSITIVE_INFINITY
                  ? undefined
                  : Math.max(0, deadline - Date.now());
              const response = await ctx.fetch(url, {
                method:
                  init?.method === undefined ? undefined : String(init.method),
                headers: safeHeaders,
                body: init?.body === undefined ? undefined : String(init.body),
                ...(remaining === undefined ? {} : { timeoutMs: remaining }),
                signal: getHostFunctionContext().abortSignal,
              });
              return {
                body: Buffer.from(response.body).toString("latin1"),
                headers: response.headers,
                status: response.status,
                statusText: response.statusText,
                url: response.url,
              };
            });
          },
          async exec(command: string, stdin?: string) {
            return await attempt(async () => {
              if (!ctx.exec)
                throw new Error(
                  "Command execution not available in this context.",
                );
              const execOptions: CommandExecOptions = {
                cwd: ctx.cwd,
                env,
                signal: getHostFunctionContext().abortSignal,
                stdin: stdin ?? "",
              };
              const result = await jsExecContext.run(
                true,
                () => ctx.exec?.(command, execOptions) as Promise<ExecResult>,
              );
              return projectExecResult(result);
            });
          },
          async execArgs(command: string, args: string[]) {
            return await attempt(async () => {
              if (!ctx.exec)
                throw new Error(
                  "Command execution not available in this context.",
                );
              const result = await jsExecContext.run(
                true,
                () =>
                  ctx.exec?.(shellJoinArgs([command]), {
                    // Preserve spawnSync's argv-only executable semantics.
                    args: args.map(String),
                    cwd: ctx.cwd,
                    env,
                    signal: getHostFunctionContext().abortSignal,
                  }) as Promise<ExecResult>,
              );
              return projectExecResult(result);
            });
          },
          async invokeTool(path: string, argsJson: string) {
            return await attempt(async () => {
              if (!ctx.invokeTool) throw new Error(`Unknown tool: ${path}`);
              const { abortSignal } = getHostFunctionContext();
              return await DefenseInDepthBox.runTrustedAsync(
                () =>
                  ctx.invokeTool?.(
                    path,
                    argsJson,
                    abortSignal,
                  ) as Promise<string>,
              );
            }, sanitizeHostErrorMessage);
          },
        },
      },
    }),
  );

  const setup = guestSetupSource(
    serializedEnv,
    serializedArgv,
    serializedCwd,
    ctx.invokeTool !== undefined,
    hostNamespace,
  );
  const bootstrap = options.bootstrapCode ?? "";
  const isolatedBootstrap =
    bootstrap === ""
      ? `globalThis[${JSON.stringify(hostNamespace)}].bootstrapDone();\n`
      : `try {
  (function() {
${bootstrap}
  })();
} catch (__jbBootstrapError) {
  var __jbBootstrapMessage = 'Bootstrap failed';
  try {
    __jbBootstrapMessage = __jbBootstrapError && typeof __jbBootstrapError.message === 'string'
      ? __jbBootstrapError.message
      : String(__jbBootstrapError);
  } catch (_) {}
  globalThis[${JSON.stringify(hostNamespace)}].bootstrapError(__jbBootstrapMessage);
} finally {
  globalThis[${JSON.stringify(hostNamespace)}].bootstrapDone();
}
`;
  const bootstrapModuleSource = `${setup}\n${isolatedBootstrap}`;
  const moduleLoader: RunModuleLoader = {
    identity: "just-bash-js-exec-v1",
    normalize(specifier, importer) {
      const bare = specifier.startsWith("node:")
        ? specifier.slice(5)
        : specifier;
      if (requestedExitCode !== undefined) {
        throw new Error("process.exit() already requested");
      }
      if (specifier === bootstrapModuleSpecifier) return specifier;
      if (!consumeBridgeRequest()) throw new Error(bridgeLimitMessage);
      if (
        BUILTIN_EXPORTS[bare] !== undefined ||
        UNSUPPORTED_MODULES[bare] !== undefined
      )
        return `just-bash:builtin:${bare}`;
      if (
        specifier.includes("\0") ||
        (specifier !== "." &&
          specifier !== ".." &&
          !specifier.startsWith("./") &&
          !specifier.startsWith("../") &&
          !specifier.startsWith("/"))
      )
        return `just-bash:missing:${specifier}`;
      const importerPath =
        importer === "<entry>" || importer.startsWith("just-bash:")
          ? options.scriptPath
          : importer;
      const separator = importerPath.lastIndexOf("/");
      const importerDirectory =
        separator < 0
          ? ctx.cwd
          : separator === 0
            ? "/"
            : importerPath.slice(0, separator);
      return normalizePath(importerDirectory, specifier);
    },
    async load(specifier) {
      if (requestedExitCode !== undefined) {
        throw new Error("process.exit() already requested");
      }
      if (specifier === bootstrapModuleSpecifier) return bootstrapModuleSource;
      if (!consumeBridgeRequest()) throw new Error(bridgeLimitMessage);
      if (specifier.startsWith("just-bash:builtin:"))
        return createBuiltInModuleSource(
          specifier.slice("just-bash:builtin:".length),
        );
      if (specifier.startsWith("just-bash:missing:")) {
        const name = specifier.slice("just-bash:missing:".length);
        return `throw new Error(${JSON.stringify(
          `Cannot find module '${name}': not found. Run 'js-exec --help' for available modules.`,
        )});`;
      }
      try {
        return await DefenseInDepthBox.runUntrustedAsync(async () => {
          const stat = await ctx.fs.stat(specifier);
          if (stat.size > maxModuleReadBytes) {
            throw new Error(
              `Module exceeds JavaScript source limit (${maxModuleReadBytes} bytes)`,
            );
          }
          const moduleSource = await ctx.fs.readFile(specifier);
          if (Buffer.byteLength(moduleSource) > maxModuleReadBytes) {
            throw new Error(
              `Module exceeds JavaScript source limit (${maxModuleReadBytes} bytes)`,
            );
          }
          return moduleSource;
        });
      } catch (error) {
        if (
          error instanceof SecurityViolationError ||
          error instanceof ExecutionLimitError ||
          error instanceof ExecutionAbortedError
        ) {
          throw error;
        }
        return `throw new Error(${JSON.stringify(
          sanitizeErrorMessage(getErrorMessage(error)),
        )});`;
      }
    },
  };
  const sourcePrefix = options.isModule
    ? `import ${JSON.stringify(bootstrapModuleSpecifier)};\n`
    : `${setup}\n${isolatedBootstrap}`;
  const source = `${sourcePrefix}${options.source}`;
  const sourceLineOffset = sourcePrefix.split("\n").length - 1;
  const sourceBytes = Buffer.byteLength(source);
  const entryGuestBytes =
    guestSourceBytes +
    (options.isModule ? 0 : serializedGuestConfigurationBytes);
  const trustedEntryBytes = Math.max(0, sourceBytes - entryGuestBytes);
  const bootstrapModuleBytes = options.isModule
    ? Buffer.byteLength(bootstrapModuleSource)
    : 0;
  const trustedBootstrapModuleBytes = Math.max(
    0,
    bootstrapModuleBytes - serializedGuestConfigurationBytes,
  );
  const maxRunSourceBytes = Math.min(
    RUN_MAX_LIMIT_VALUE,
    maxGuestInputBytes +
      Math.max(trustedEntryBytes, trustedBootstrapModuleBytes),
  );
  const maxRunHostFunctionOutputBytes = Math.min(
    RUN_SYNC_BRIDGE_PAYLOAD_BYTES,
    Math.max(
      maxBridgePayloadBytes,
      options.isModule
        ? Buffer.byteLength(JSON.stringify(bootstrapModuleSource))
        : 0,
    ),
  );
  // run currently requires a finite 32-bit timeout. Preserve Infinity as
  // its longest practical value (~24.9 days).
  const runTimeoutMs =
    deadline === Number.POSITIVE_INFINITY
      ? RUN_MAX_LIMIT_VALUE
      : Math.min(Math.max(1, deadline - Date.now()), RUN_MAX_LIMIT_VALUE);

  try {
    await jsExecContext.run(true, async () => {
      let runPromise!: ReturnType<typeof runner.run>;
      DefenseInDepthBox.runTrusted(() => {
        runPromise = runner.run({
          abortSignal,
          limits: {
            maxBridgeRequests: Math.min(
              Math.max(
                1,
                ctx.limits.maxJsBridgeRequests + (options.isModule ? 4 : 2),
              ),
              RUN_MAX_LIMIT_VALUE,
            ),
            maxConsoleOutputBytes: 1,
            maxHostFunctionArgumentsBytes: maxBridgePayloadBytes,
            maxHostFunctionOutputBytes: maxRunHostFunctionOutputBytes,
            maxResultBytes: Math.min(
              ctx.limits.maxWorkerMessageBytes,
              RUN_MAX_LIMIT_VALUE,
            ),
            maxSourceBytes: maxRunSourceBytes,
            memoryLimitBytes: RUN_MEMORY_LIMIT_BYTES,
            timeoutMs: runTimeoutMs,
          },
          moduleLoader,
          source,
          sourceType: options.isModule ? "module" : "function-body",
        });
      });
      await runPromise;
    });
  } catch (error) {
    if (
      error instanceof SecurityViolationError ||
      error instanceof ExecutionLimitError ||
      error instanceof ExecutionAbortedError
    ) {
      throw error;
    }
    const message = getErrorMessage(error);
    const errorLocation =
      error instanceof Error && error.stack !== undefined
        ? parseGuestSourceLocation(error.stack)
        : undefined;
    const bootstrapSourceFailure =
      bootstrap !== "" &&
      errorLocation !== undefined &&
      (errorLocation.file === bootstrapModuleSpecifier ||
        (!options.isModule &&
          errorLocation.file === "run.js" &&
          errorLocation.line <= sourceLineOffset));
    if (requestedExitCode !== undefined) {
      output.exitCode = requestedExitCode;
    } else if (bridgeLimitExceeded || error instanceof RunBridgeLimitError) {
      bridgeLimitExceeded = true;
      reportBridgeLimit();
    } else if (bootstrapFailure !== undefined || bootstrapSourceFailure) {
      output.exitCode = 1;
      appendDiagnostic(
        `js-exec: bootstrap error: ${bootstrapFailure ?? sanitizeErrorMessage(message)}\n`,
      );
    } else if (
      error instanceof RunTimeoutError ||
      error instanceof RunAbortedError
    ) {
      // The worker is terminated without waiting for the host function the
      // guest was blocked in (#780). Let a filesystem change the script
      // started land before returning, so the next command observes it.
      await drainPendingFsMutation();
      output.exitCode = 124;
      appendDiagnostic(
        `js-exec: ${error instanceof RunTimeoutError || deadlineSignal.aborted ? `Execution timeout: exceeded ${ctx.limits.maxJsTimeoutMs}ms limit` : "Execution aborted"}\n`,
      );
    } else {
      output.exitCode = 1;
      const isGuestError =
        RunError.isInstance(error) && error.code === "RUN_ERROR";
      const guestMessage = isGuestError
        ? formatGuestError(error, options, sourceLineOffset)
        : sanitizeHostErrorMessage(message);
      const isGuestPrimitive =
        isGuestError &&
        error instanceof Error &&
        error.stack?.includes("(<run-worker>)") === true &&
        parseGuestSourceLocation(error.stack) === undefined;
      appendDiagnostic(
        !isGuestError
          ? `js-exec: ${guestMessage}\n`
          : isGuestPrimitive
            ? `${guestMessage}\n`
            : guestMessage === message
              ? `js-exec: ${sanitizeHostErrorMessage(message)}\n`
              : `${guestMessage}\n`,
      );
    }
  }
  if (bridgeLimitExceeded) reportBridgeLimit();
  if (output.limitExceeded) {
    output.exitCode = 1;
    const diagnostic = truncateUtf8(
      `js-exec: total output size exceeded (>${maxOutputSize} bytes), increase executionLimits.maxOutputSize\n`,
      maxOutputSize,
    );
    let remainingBytes = maxOutputSize - Buffer.byteLength(diagnostic);
    output.stderr = truncateUtf8(output.stderr, remainingBytes);
    remainingBytes -= Buffer.byteLength(output.stderr);
    output.stdout = truncateUtf8(output.stdout, remainingBytes);
    output.stderr += diagnostic;
  }
  return {
    exitCode: output.exitCode,
    stderr: output.stderr,
    stdout: output.stdout,
  };
}

export async function executeWithRun(
  options: RunJsOptions,
  ctx: RuntimeCommandContext,
): Promise<ExecResult> {
  if (jsExecContext.getStore()) {
    return {
      exitCode: 1,
      stderr: "js-exec: recursive invocation is not supported\n",
      stdout: "",
    };
  }
  const timeoutController = new AbortController();
  const deadline =
    ctx.limits.maxJsTimeoutMs === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : Date.now() + ctx.limits.maxJsTimeoutMs;
  const timeout = _setTimeoutIfFinite(
    () => timeoutController.abort(),
    ctx.limits.maxJsTimeoutMs,
  );
  const combinedAbort = combineAbortSignals(
    ctx.signal,
    timeoutController.signal,
  );
  try {
    return await enqueue(
      async () =>
        await executeWithRunInner(
          options,
          ctx,
          combinedAbort.signal,
          deadline,
          timeoutController.signal,
        ),
      combinedAbort.signal,
    );
  } catch (error) {
    rethrowFatalExecutionError(error);
    if (!(error instanceof JsExecQueueCanceledError)) throw error;
    const timedOut = timeoutController.signal.aborted;
    return diagnosticResult(
      `js-exec: ${timedOut ? `Execution timeout: exceeded ${ctx.limits.maxJsTimeoutMs}ms limit` : "Execution aborted"}\n`,
      124,
      ctx.limits.maxOutputSize,
    );
  } finally {
    combinedAbort.cleanup();
    _clearFiniteTimeout(timeout);
  }
}
