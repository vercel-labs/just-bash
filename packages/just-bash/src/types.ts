import type { ByteString } from "./encoding.js";
import type { CommandExecutionBudget } from "./execution-scope.js";
import type { IFileSystem } from "./fs/interface.js";
import type { ExecutionLimits } from "./limits.js";
import type { SecureFetch } from "./network/index.js";

/**
 * Lightweight interface for feature coverage tracking during fuzzing.
 * Lives here to avoid circular dependencies between fuzzing → core modules.
 */
export interface FeatureCoverageWriter {
  hit(feature: string): void;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** The final environment variables after execution (only set by BashEnv.exec) */
  env?: Record<string, string>;
  /**
   * Explicit metadata for what shape `stdout` is in. The pipeline + redirect
   * layers consult this instead of guessing from string contents:
   *
   *   - `"text"`: `stdout` is JS Unicode text. The pipeline UTF-8 encodes it
   *     before handing it to the next command's stdin; redirects write it
   *     as UTF-8.
   *   - `"bytes"`: `stdout` is a latin1-shaped byte buffer (each char = one
   *     byte). The pipeline forwards the bytes verbatim; redirects write
   *     them as binary.
   *
   * Producers should set this via `textOutput()` / `bytesOutput()` from
   * `encoding.ts` rather than poking the raw flag. Absent values fall back
   * to the legacy `stdoutEncoding` heuristic for back-compat with older
   * commands that haven't been migrated yet.
   */
  stdoutKind?: "text" | "bytes";
  /**
   * Legacy alias for `stdoutKind: "bytes"`. Older commands set this to
   * `"binary"` to mark binary output. New code should prefer `stdoutKind`.
   */
  stdoutEncoding?: "binary";
  /** @internal PIPESTATUS override used by synthesized transform builtins. */
  internalPipeStatusOverride?: number[];
  /** @internal Leaf command that produced output through wrapper builtins. */
  internalProducerCommand?: string;
  /** @internal Whether `exec` gives the producer external diagnostic formatting. */
  internalProducerOmitsShellPrefix?: boolean;
  /** @internal Bytes consumed from a descriptor-backed stdin stream. */
  internalStdinConsumed?: number;
  /**
   * Bytes in the current result that have already been charged to the shared
   * execution output budget. Interpreter plumbing must preserve this when it
   * combines child results so nested shells do not refresh or double-charge
   * the budget.
   * @internal
   */
  internalOutputAccounting?: {
    stdout: number;
    stderr: number;
  };
}

/** Result from BashEnv.exec() - always includes env */
export interface BashExecResult extends ExecResult {
  env: Record<string, string>;
  metadata?: Record<string, unknown>;
}

/** Options for exec calls within commands (internal API) */
export interface CommandExecOptions {
  /** Environment variables to merge into the exec state */
  env?: Record<string, string>;
  /**
   * Replace the execution environment instead of merging with parent env.
   * Useful for implementing `env -i` semantics safely without shell prefixes.
   */
  replaceEnv?: boolean;
  /**
   * Initialize a nested shell's environment, as `sh`/`bash` do. Implies `replaceEnv`: `env`
   * is the child's environment, so its keys are exported, and the shell
   * initializes startup variables (IFS, OPTIND, SHELLOPTS, ...) without
   * adding export attributes. Inherited export attributes are preserved.
   */
  newShell?: boolean;
  /**
   * Working directory for the exec.
   * Required to prevent bugs where subcommands run in the wrong directory.
   * Always pass `ctx.cwd` from the calling command's context.
   */
  cwd: string;
  /**
   * Standard input to pass to the subcommand.
   * Optional - if not provided, stdin will be empty.
   */
  stdin?: string;
  /**
   * Shape of {@link stdin}:
   *   - `"text"` (default): JS Unicode text. UTF-8 encoded into bytes
   *     before reaching the subcommand, so byte consumers (`wc -c`,
   *     `base64`, `md5sum`) inside the script see real UTF-8 bytes.
   *   - `"bytes"`: a latin1-shaped byte buffer (each char = one byte,
   *     e.g. from `Buffer.from(...).toString("latin1")`). Forwarded
   *     verbatim — useful for piping raw binary into commands like
   *     `gzip -d`.
   */
  stdinKind?: "text" | "bytes";
  /**
   * Abort signal for cooperative cancellation.
   * When aborted, the interpreter stops executing at the next statement boundary.
   * Used by `timeout` to ensure timed-out commands don't continue running.
   */
  signal?: AbortSignal;
  /**
   * Additional argv entries appended to the first executed command.
   * Values bypass shell parsing entirely — no escaping, splitting, or globbing.
   * Like child_process.spawnSync(cmd, args).
   */
  args?: string[];
}

/**
 * Context provided to commands during execution.
 *
 * ## Field Availability
 *
 * **Always available (core fields):**
 * - `fs`, `cwd`, `env`, `stdin`
 *
 * **Available when running via BashEnv interpreter:**
 * - `exec` - For commands like `xargs`, `bash -c` that need to run subcommands
 * - `getRegisteredCommands` - For the `help` command to list available commands
 *
 * **Conditionally available based on configuration:**
 * - `fetch` - Only when `network` option is configured in BashEnv
 * - `sleep` - Only when a custom sleep function is provided (e.g., for testing)
 */
/**
 * Performance trace event for profiling command execution
 */
export interface TraceEvent {
  /** Event category (e.g., "find", "grep") */
  category: string;
  /** Event name (e.g., "readdir", "stat", "eval") */
  name: string;
  /** Duration in milliseconds */
  durationMs: number;
  /** Optional details (e.g., path, count) */
  details?: Record<string, unknown>;
}

/**
 * Trace callback function for receiving performance events
 */
export type TraceCallback = (event: TraceEvent) => void;

export interface RuntimeCommandContext {
  /** Virtual filesystem interface for file operations */
  fs: IFileSystem;
  /** Stable identity of the underlying filesystem across defense wrappers. */
  fsIdentity?: object;
  /** Current working directory */
  cwd: string;
  /** Environment variables - uses Map to prevent prototype pollution */
  env: Map<string, string>;
  /** Interpreter-owned assignment gateway for commands such as `printf -v`. */
  assignShellVariable?: (
    name: string,
    value: string,
    subscript?: string,
  ) => void | Promise<void>;
  /**
   * Exported environment variables only.
   * Used by commands like printenv and env that should only show exported vars.
   * In bash, only exported variables are passed to child processes.
   */
  exportedEnv?: Record<string, string>;
  /**
   * Standard input as a byte buffer. Opaque on purpose — see `encoding.ts`.
   *
   * Pipelines carry bytes (a previous command's stdout becomes this stdin).
   * Choose a conversion at the use site:
   *   - `latin1FromBytes(ctx.stdin)` to forward bytes unchanged (cat, head,
   *     tee, base64 -d, gzip, ...).
   *   - `decodeBytesToUtf8(ctx.stdin)` to interpret as UTF-8 text (jq, sed,
   *     grep, awk, parsers, code execution, char-position math, ...).
   * Mixing the two — calling string methods on a latin1 byte buffer that
   * actually holds UTF-8 — is the bug class this type prevents.
   */
  stdin: ByteString;
  /**
   * Whether this command's direct dispatch received pipeline or redirection
   * input, even when empty. Inherited group stdin is intentionally excluded.
   * @internal
   */
  stdinProvided?: boolean;
  /** Whether fd 0 is closed or a character device, excluding implicit rg stdin search. @internal */
  stdinUnavailable?: boolean;
  /**
   * Execution limits configuration.
   * Fully resolved by Bash before a command is invoked.
   */
  limits: Required<ExecutionLimits>;
  /** Shared top-level accounting, present for interpreter-dispatched commands. */
  executionScope?: CommandExecutionBudget;
  /**
   * Performance trace callback for profiling.
   * If provided, commands emit timing events for analysis.
   */
  trace?: TraceCallback;
  /**
   * Execute a subcommand (e.g., for `xargs`, `bash -c`).
   * Available when running commands via BashEnv interpreter.
   *
   * @param command - The command string to execute
   * @param options - Required options including `cwd` to prevent directory bugs
   */
  exec?: (command: string, options: CommandExecOptions) => Promise<ExecResult>;
  /**
   * Invoke the bundled command shadowed by the current custom command.
   * Available only when a custom command overrides a bundled command.
   */
  origCommand?: (args: string[]) => Promise<ExecResult>;
  /** @internal Closed path for forwarding this command's already-accounted stdin. */
  execWithInheritedStdin?: (
    command: string,
    options: Omit<CommandExecOptions, "stdin" | "stdinKind">,
  ) => Promise<ExecResult>;
  /**
   * Secure fetch function for network requests (e.g., for `curl`).
   * Only available when `network` option is configured in BashEnv.
   */
  fetch?: SecureFetch;
  /**
   * Returns names of all registered commands.
   * Available when running commands via BashEnv interpreter.
   * Used by the `help` command.
   */
  getRegisteredCommands?: () => string[];
  /**
   * Custom sleep implementation.
   * If provided, used instead of real setTimeout.
   * Useful for testing with mock clocks.
   */
  sleep?: (ms: number) => Promise<void>;
  /**
   * File descriptors map for here-docs and process substitution.
   * Maps FD numbers to their content (e.g., 3 -> "content from 3<<EOF").
   * Note: FD 0 content is in `stdin`, but may also appear here for consistency.
   */
  fileDescriptors?: Map<number, string>;
  /**
   * Whether xpg_echo shopt is enabled.
   * When true, echo interprets backslash escapes by default (like echo -e).
   */
  xpgEcho?: boolean;
  /**
   * Current command substitution nesting depth.
   * Used to prevent stack exhaustion from deeply nested $(...).
   */
  substitutionDepth?: number;
  /**
   * Feature coverage writer for fuzzing instrumentation.
   * When provided, commands emit coverage hits for analysis.
   */
  coverage?: FeatureCoverageWriter;
  /**
   * Abort signal from the current execution context.
   * Commands that spawn sub-executions (bash -c, xargs, etc.)
   * should forward this signal so cooperative cancellation propagates.
   */
  signal?: AbortSignal;
  /**
   * When true, command execution must remain inside DefenseInDepthBox
   * async context. Commands with async boundaries should assert this
   * before and after awaited operations.
   */
  requireDefenseContext?: boolean;
  /**
   * Bootstrap JavaScript code for js-exec.
   * Threaded through the context chain instead of shell env to prevent
   * user access/injection via environment variables.
   */
  jsBootstrapCode?: string;
  /**
   * Tool invoker hook. When present, js-exec sets up a `tools` proxy that
   * routes calls through this callback. Receives `(path, argsJson,
   * abortSignal)` and returns a JSON result string. Implementations should
   * forward the signal to cancelable work.
   */
  invokeTool?: (
    path: string,
    argsJson: string,
    abortSignal: AbortSignal,
  ) => Promise<string>;
}

/** Legacy standalone context shape used by direct command invocations. */
export type CommandContext = Omit<
  RuntimeCommandContext,
  "limits" | "executionScope"
> & {
  /** Fully resolved when Bash dispatches the command; optional for legacy direct calls. */
  limits?: Required<ExecutionLimits>;
  /** Shared accounting is only available for interpreter-dispatched commands. */
  executionScope?: CommandExecutionBudget;
};

/** Context supplied by Bash when dispatching a registered command. */
export type ResolvedCommandContext = RuntimeCommandContext;

export interface Command {
  name: string;
  /**
   * Host-provided commands are trusted by default for compatibility. Set this
   * to false to select the restricted extension boundary.
   * Built-in commands should generally remain untrusted and use explicit
   * trusted wrappers only at narrow infrastructure boundaries.
   */
  trusted?: boolean;
  /** @internal Marks host extensions that receive a least-authority budget. */
  internalIsExtension?: boolean;
  execute(args: string[], ctx: ResolvedCommandContext): Promise<ExecResult>;
}

export interface RuntimeCommand extends Omit<Command, "execute"> {
  /** @internal Bundled command shadowed by this host extension. */
  internalOriginalCommand?: RuntimeCommand;
  execute(args: string[], ctx: RuntimeCommandContext): Promise<ExecResult>;
}
export type CommandRegistry = Map<string, RuntimeCommand>;

/**
 * Everything a {@link BinaryExecutor} needs to run one executable.
 *
 * `stdin` and the result streams are raw bytes: the shell's byte buffers are
 * latin1-shaped strings, and the executor must not see that representation.
 */
export interface BinaryExecContext {
  /** Path the shell resolved for the executable, as found in the filesystem. */
  path: string;
  /**
   * Name the command was invoked by, before PATH resolution. This is what
   * bash puts in `argv[0]` for an executed program (`prog`, `./prog`).
   */
  argv0: string;
  /** Arguments after `argv0`. */
  args: string[];
  /** Exported environment variables visible to the command. */
  env: Record<string, string>;
  /** Working directory of the calling shell. */
  cwd: string;
  /** Command's standard input, already resolved (redirection, pipe, or shell stdin). */
  stdin: Uint8Array;
  /** Filesystem the executable was resolved from, for reading its data files. */
  fs: IFileSystem;
  /** Cooperative cancellation signal; aborts when the execution is canceled or times out. */
  signal?: AbortSignal;
}

/**
 * Result of running an executable through a {@link BinaryExecutor}.
 *
 * Omitted streams are treated as empty, and `exitCode` becomes the command's
 * exit status. Bytes are carried out of the executor unchanged, so a program's
 * output reaches the next stage of a pipeline without a UTF-8 round trip.
 */
export interface BinaryExecResult {
  stdout?: Uint8Array;
  stderr?: Uint8Array;
  exitCode: number;
}

/**
 * Host-supplied runner for executable files that the shell resolves on PATH
 * or by explicit path but cannot interpret itself.
 *
 * The shell calls it with the file's bytes before it tries to read the file as
 * a shell script. Return a result to run the program, or `null` to decline and
 * let the file be executed as a shell script as usual. A browser host can use
 * this to run compiled programs through an emulator it provides.
 *
 * @example
 * ```ts
 * const bash = new Bash({
 *   files: { "/usr/local/bin/prog": binaryProgram },
 *   binaryExecutor: async (bytes, ctx) =>
 *     looksLikeElf(bytes) ? runElf(bytes, ctx) : null,
 * });
 * ```
 */
export type BinaryExecutor = (
  bytes: Uint8Array,
  ctx: BinaryExecContext,
) => Promise<BinaryExecResult | null> | BinaryExecResult | null;

// Re-export IFileSystem for convenience
export type { IFileSystem };
