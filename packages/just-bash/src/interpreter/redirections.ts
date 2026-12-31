/**
 * Redirection Handling
 *
 * Handles output redirections:
 * - > : Write stdout to file
 * - >> : Append stdout to file
 * - 2> : Write stderr to file
 * - &> : Write both stdout and stderr to file
 * - >& : Redirect fd to another fd
 * - {fd}>file : Allocate FD and store in variable
 */

import type { HereDocNode, RedirectionNode, WordNode } from "../ast/types.js";
import {
  encodeUtf8ToBytes,
  latin1FromBytes,
  type OutputKind,
  readBytesFrom,
  stdoutKind,
  utf8ByteLength,
} from "../encoding.js";
import { rethrowFatalExecutionError } from "../fatal-execution-error.js";
import {
  chunksDescribe,
  chunksToText,
  joinChunkTexts,
  orderedOutput,
} from "../output-chunks.js";
import type { ExecResult, OutputChunk } from "../types.js";
import {
  ControlFlowError,
  ErrexitError,
  ExecutionLimitError,
  ExitError,
  ReturnError,
} from "./errors.js";
import {
  expandRedirectTarget,
  expandWord,
  hasQuotedMultiValueAt,
} from "./expansion.js";
import {
  closeFd,
  createFdGroup,
  dupFd,
  encodeFdEntry,
  type FdEntry,
  type FdGroup,
  type FdSnapshot,
  FIRST_USER_FD,
  getFdEntry,
  isFdOpen,
  moveFd,
  readFd,
  rememberFd,
  restoreFds,
  setFdEntry,
  writeFdEntry,
} from "./fd-table.js";
import { getErrorCode } from "./helpers/errors.js";
import { isNameref, resolveNameref } from "./helpers/nameref.js";
import { checkReadonlyError } from "./helpers/readonly.js";
import { result as makeResult } from "./helpers/result.js";
import {
  effectiveRedirectFd,
  isNumericFdRedirection,
} from "./numeric-fd-redirects.js";
import type { InterpreterContext } from "./types.js";

/**
 * Check if a redirect target is valid for output (not a directory, respects noclobber).
 * Returns an error message string if invalid, null if valid.
 */
async function checkOutputRedirectTarget(
  ctx: InterpreterContext,
  filePath: string,
  target: string,
  options: { checkNoclobber?: boolean; isClobber?: boolean },
): Promise<string | null> {
  try {
    if (!(await ctx.fs.exists(filePath))) return null;
    const stat = await ctx.fs.stat(filePath);
    if (stat.isDirectory) {
      return `bash: ${target}: Is a directory\n`;
    }
    if (
      options.checkNoclobber &&
      ctx.state.options.noclobber &&
      !options.isClobber &&
      target !== "/dev/null"
    ) {
      return `bash: ${target}: cannot overwrite existing file\n`;
    }
  } catch (error) {
    rethrowFatalExecutionError(error);
    return `bash: ${target}: cannot open redirect target\n`;
  }
  return null;
}

const DEV_NULL = "/dev/null";
const CHARACTER_DEVICES = new Set([
  DEV_NULL,
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
]);

/**
 * Determine the encoding to use for file I/O.
 * If all character codes are <= 127 (ASCII), use binary encoding (byte data).
 * Otherwise, use UTF-8 encoding (text with non-ASCII characters).
 * For performance, only check the first 8KB of large strings.
 *
 * Characters in the 128-255 range (e.g. Latin-1: Ü Ö Ä é è) need UTF-8
 * encoding because their multi-byte UTF-8 representation would be lost
 * if stored as single bytes via binary encoding.
 */
function getFileEncoding(content: string): "binary" | "utf8" {
  const SAMPLE_SIZE = 8192; // 8KB

  // For large strings, only check the first 8KB
  // This is sufficient since UTF-8 files typically have Unicode chars early
  const checkLength = Math.min(content.length, SAMPLE_SIZE);

  for (let i = 0; i < checkLength; i++) {
    if (content.charCodeAt(i) > 127) {
      return "utf8";
    }
  }
  return "binary";
}

type PreparedDupSource = {
  entry: FdEntry;
  group?: FdGroup;
};

type RedirectSink =
  | { kind: "live-stdout" }
  | { kind: "live-stderr" }
  | { kind: "file"; path: string; append: boolean; group: FdGroup }
  | {
      kind: "descriptor";
      source: PreparedDupSource;
    }
  | { kind: "invalid-output"; fd: 1 | 2 }
  | { kind: "discard" };

type PreparedOutputRoutes = { stdout: RedirectSink; stderr: RedirectSink };
type OutputFdEntry = Extract<FdEntry, { kind: "output" | "dup-out" }>;

function descriptorSink(source: PreparedDupSource, fd: 1 | 2): RedirectSink {
  const { entry } = source;
  if (entry.kind === "dup-out") {
    if (entry.sourceFd === 1) return { kind: "live-stdout" };
    if (entry.sourceFd === 2) return { kind: "live-stderr" };
  }
  if (entry.kind === "output" || entry.kind === "readwrite") {
    return entry.path === DEV_NULL
      ? { kind: "discard" }
      : { kind: "descriptor", source };
  }
  return { kind: "invalid-output", fd };
}

export type PreparedRedirections = {
  outputRoutes: PreparedOutputRoutes;
  stdin: string | undefined;
  stdinSourceFd: number;
  stdinReplaced: boolean;
  stdinUnavailable: boolean;
  error: ExecResult | null;
  errorCause?: ExitError | ExecutionLimitError;
};

export type RedirectionPolicy = "scoped" | "bare" | "persistent";

export const SIMPLE_REDIRECTION_POLICY: RedirectionPolicy = "scoped";
export const BARE_REDIRECTION_POLICY: RedirectionPolicy = "bare";
export const EXEC_REDIRECTION_POLICY: RedirectionPolicy = "persistent";

type RedirectionTransactionState = {
  numericSnapshot: FdSnapshot;
  fdVariableSnapshot: FdSnapshot;
  standardSnapshot: FdSnapshot;
  standardClosedSnapshot: Map<number, boolean>;
  fdVariableEnv: Map<string, string | undefined>;
  nextFd: number | undefined;
  policy: RedirectionPolicy;
};

export type RedirectionTransaction = {
  prepare: (inheritedStdin?: string) => Promise<PreparedRedirections>;
  finish: () => void;
};

const fdLimitError = (ctx: InterpreterContext): ExecutionLimitError =>
  new ExecutionLimitError(
    `too many open file descriptors (max ${ctx.limits.maxFileDescriptors})`,
    "file_descriptors",
  );

const hasFdCapacity = (ctx: InterpreterContext, fd: number): boolean =>
  isFdOpen(ctx, fd) ||
  (ctx.state.fileDescriptors?.size ?? 0) +
    (ctx.state.processSubstitutions?.length ?? 0) <
    ctx.limits.maxFileDescriptors;

const resolveFdVariableName = (
  ctx: InterpreterContext,
  fdVariable: string,
): string => {
  checkReadonlyError(ctx, fdVariable);
  if (!isNameref(ctx, fdVariable)) {
    return fdVariable;
  }
  const resolved = resolveNameref(ctx, fdVariable);
  if (resolved === undefined) {
    throw new ExitError(
      1,
      "",
      `bash: ${fdVariable}: circular name reference\n`,
    );
  }
  const targetMatch = resolved.match(/^([a-zA-Z_][a-zA-Z0-9_]*)/);
  if (targetMatch) {
    checkReadonlyError(ctx, targetMatch[1]);
  }
  return resolved;
};

const nextFdVariable = (ctx: InterpreterContext): number => {
  let fd = Math.max(ctx.state.nextFd ?? 10, 10);
  while (isFdOpen(ctx, fd)) fd += 1;
  return fd;
};

const parseDupTarget = (
  target: string,
): { sourceFd: number; move: boolean } | null => {
  const move = target.endsWith("-");
  const sourceText = move ? target.slice(0, -1) : target;
  if (!/^\d+$/.test(sourceText)) return null;
  return { sourceFd: Number.parseInt(sourceText, 10), move };
};

const getDupSource = (
  ctx: InterpreterContext,
  sourceFd: number,
  input: boolean,
): PreparedDupSource | null => {
  const entry = getFdEntry(ctx, sourceFd);
  if (!entry) return null;
  if (input) {
    return entry.kind === "input" ||
      entry.kind === "readwrite" ||
      entry.kind === "dup-in"
      ? { entry, group: ctx.state.fdAliases?.get(sourceFd) }
      : null;
  }
  return entry.kind === "output" ||
    entry.kind === "readwrite" ||
    entry.kind === "dup-out"
    ? { entry, group: ctx.state.fdAliases?.get(sourceFd) }
    : null;
};

const PATH_ERROR_REASONS = new Map([
  ["ENOENT", "No such file or directory"],
  ["ENOTDIR", "Not a directory"],
  ["EACCES", "Permission denied"],
  ["EPERM", "Operation not permitted"],
  ["EISDIR", "Is a directory"],
  ["ELOOP", "Too many levels of symbolic links"],
  ["ENAMETOOLONG", "File name too long"],
  ["ENOSPC", "No space left on device"],
  ["EFBIG", "File too large"],
]);

async function openOutputEntry(
  ctx: InterpreterContext,
  target: string,
  append: boolean,
  isClobber: boolean,
  handleWriteError = true,
): Promise<
  { entry: OutputFdEntry; error?: never } | { entry?: never; error: ExecResult }
> {
  const filePath = ctx.fs.resolvePath(ctx.state.cwd, target);
  if (filePath === DEV_NULL) {
    return { entry: { kind: "output", path: DEV_NULL, append } };
  }
  const error = await checkOutputRedirectTarget(ctx, filePath, target, {
    checkNoclobber: !append,
    isClobber,
  });
  if (error) return { error: makeResult("", error, 1) };
  if (target === "/dev/full") {
    return {
      error: makeResult("", "bash: /dev/full: No space left on device\n", 1),
    };
  }
  if (target === "/dev/stdout") {
    return { entry: { kind: "dup-out", sourceFd: 1 } };
  }
  if (target === "/dev/stderr") {
    return { entry: { kind: "dup-out", sourceFd: 2 } };
  }
  try {
    if (append) await ctx.fs.appendFile(filePath, "", "binary");
    else await ctx.fs.writeFile(filePath, "", "binary");
  } catch (error) {
    rethrowFatalExecutionError(error);
    const code = getErrorCode(error);
    const reason = code && PATH_ERROR_REASONS.get(code);
    if (reason)
      return { error: makeResult("", `bash: ${target}: ${reason}\n`, 1) };
    if (!handleWriteError) throw error;
    return {
      error: makeResult(
        "",
        `bash: ${target}: cannot open redirect target\n`,
        1,
      ),
    };
  }
  return { entry: { kind: "output", path: filePath, append } };
}

async function readInputEntry(
  ctx: InterpreterContext,
  target: string,
  readwrite: boolean,
): Promise<{ entry?: FdEntry; error?: ExecResult }> {
  const filePath = ctx.fs.resolvePath(ctx.state.cwd, target);
  try {
    const content =
      filePath === DEV_NULL ? "" : await ctx.fs.readFile(filePath);
    return readwrite
      ? {
          entry: {
            kind: "readwrite",
            path: filePath,
            position: 0,
            content,
            device: CHARACTER_DEVICES.has(filePath),
          },
        }
      : {
          entry: {
            kind: "input",
            content,
            device: CHARACTER_DEVICES.has(filePath),
          },
        };
  } catch (error) {
    rethrowFatalExecutionError(error);
    if (!readwrite) {
      return {
        error: makeResult(
          "",
          `bash: ${target}: No such file or directory\n`,
          1,
        ),
      };
    }
    try {
      await ctx.fs.writeFile(filePath, "", "binary");
      return {
        entry: {
          kind: "readwrite",
          path: filePath,
          position: 0,
          content: "",
          device: CHARACTER_DEVICES.has(filePath),
        },
      };
    } catch (writeError) {
      rethrowFatalExecutionError(writeError);
      return {
        error: makeResult(
          "",
          `bash: ${target}: No such file or directory\n`,
          1,
        ),
      };
    }
  }
}

const hereDocContent = async (
  ctx: InterpreterContext,
  hereDoc: HereDocNode,
): Promise<string> => {
  const content = await expandWord(ctx, hereDoc.content);
  return hereDoc.stripTabs
    ? content
        .split("\n")
        .map((line) => line.replace(/^\t+/, ""))
        .join("\n")
    : content;
};

/**
 * Expand and install one command's redirections in source order.
 *
 * Each redirect is fully prepared before the next begins. A later failure
 * therefore preserves earlier file effects and descriptor allocations, while
 * the failing redirect itself cannot mutate the descriptor table after an
 * unsuccessful open.
 */
async function prepareRedirectionsWithState(
  ctx: InterpreterContext,
  redirections: RedirectionNode[],
  inheritedStdin: string,
  transaction: RedirectionTransactionState,
): Promise<PreparedRedirections> {
  const standardRoute = (fd: number, fallback: FdEntry): PreparedDupSource => ({
    entry: ctx.state.closedStandardFds?.has(fd)
      ? { kind: "closed" }
      : (getFdEntry(ctx, fd) ?? fallback),
    group: ctx.state.fdAliases?.get(fd),
  });
  const standardRoutes = new Map<number, PreparedDupSource>([
    [0, standardRoute(0, { kind: "dup-in", sourceFd: 0 })],
    [1, standardRoute(1, { kind: "dup-out", sourceFd: 1 })],
    [2, standardRoute(2, { kind: "dup-out", sourceFd: 2 })],
  ]);
  // Preparation owns routing order. Duplicates retain the same sink object;
  // independent opens retain separate sinks even when they name the same file.
  const outputRoutes: PreparedOutputRoutes = {
    stdout: descriptorSink(standardRoutes.get(1) as PreparedDupSource, 1),
    stderr: descriptorSink(standardRoutes.get(2) as PreparedDupSource, 2),
  };
  const setOutputRoute = (fd: number | null, sink: RedirectSink): void => {
    if (fd === 1) outputRoutes.stdout = sink;
    else if (fd === 2) outputRoutes.stderr = sink;
  };
  const openedOutputSink = (entry: OutputFdEntry): RedirectSink => {
    if (entry.kind === "dup-out") {
      return entry.sourceFd === 1 ? outputRoutes.stdout : outputRoutes.stderr;
    }
    return entry.path === DEV_NULL
      ? { kind: "discard" }
      : {
          kind: "file",
          path: entry.path,
          append: entry.append,
          group: createFdGroup(encodeFdEntry(entry)),
        };
  };
  const snapshot = transaction.numericSnapshot;
  let stdin: string | undefined;
  let stdinSourceFd = -1;
  let stdinReplaced = false;
  let stdinUnavailable = false;
  const initialStdin = standardRoutes.get(0)?.entry;
  if (initialStdin?.kind === "input") {
    stdin = initialStdin.content;
    stdinSourceFd = 0;
    stdinUnavailable = initialStdin.device === true;
  } else if (initialStdin?.kind === "readwrite") {
    stdin = initialStdin.content.slice(initialStdin.position);
    stdinSourceFd = 0;
    stdinUnavailable = initialStdin.device === true;
  } else if (initialStdin?.kind === "closed") {
    stdin = "";
    stdinUnavailable = true;
  }
  const base = (): PreparedRedirections => ({
    outputRoutes,
    stdin,
    stdinSourceFd,
    stdinReplaced,
    stdinUnavailable,
    error: null,
  });
  const fail = async (
    error: ExecResult,
    index: number,
    errorCause?: ExitError | ExecutionLimitError,
  ): Promise<PreparedRedirections> => {
    const prepared = {
      ...base(),
      error: await applyRedirections(ctx, error, index > 0, outputRoutes),
    };
    if (errorCause) {
      return { ...prepared, errorCause };
    }
    return prepared;
  };
  const requireCapacity = async (
    fd: number,
    index: number,
  ): Promise<PreparedRedirections | null> => {
    if (hasFdCapacity(ctx, fd)) return null;
    const cause = fdLimitError(ctx);
    return fail(
      makeResult("", cause.stderr, ExecutionLimitError.EXIT_CODE),
      index,
      cause,
    );
  };
  const persistStandard = (
    fd: number | null,
    entry: FdEntry,
    sink?: RedirectSink,
    group?: FdGroup,
  ): void => {
    if (fd === null || fd >= FIRST_USER_FD) return;
    // Every fd this open reaches joins its group, `&> f` and `> f 3>&1` alike.
    if (sink?.kind === "file") group ??= sink.group;
    // A scoped <> open may be duplicated before it has any table binding.
    if (!group && entry.kind === "readwrite") {
      group = createFdGroup(encodeFdEntry(entry));
    }
    if (transaction.policy === "persistent") {
      ctx.state.closedStandardFds?.delete(fd);
      setFdEntry(ctx, fd, entry, group);
      group = ctx.state.fdAliases?.get(fd);
    }
    const source = { entry, group };
    standardRoutes.set(fd, source);
    if (fd === 1 || fd === 2) {
      setOutputRoute(fd, sink ?? descriptorSink(source, fd));
    }
  };
  const bindTemporaryStandard = (fd: number, entry: FdEntry): void => {
    rememberFd(ctx, transaction.standardSnapshot, fd);
    if (!transaction.standardClosedSnapshot.has(fd)) {
      transaction.standardClosedSnapshot.set(
        fd,
        ctx.state.closedStandardFds?.has(fd) === true,
      );
    }
    ctx.state.closedStandardFds?.delete(fd);
    setFdEntry(ctx, fd, entry);
    persistStandard(fd, entry, undefined, ctx.state.fdAliases?.get(fd));
  };
  const getPreparedDupSource = (
    sourceFd: number,
    input: boolean,
  ): PreparedDupSource | null => {
    if (sourceFd < FIRST_USER_FD) {
      const source = standardRoutes.get(sourceFd);
      return source && source.entry.kind !== "closed" ? source : null;
    }
    return getDupSource(ctx, sourceFd, input);
  };

  for (let index = 0; index < redirections.length; index++) {
    const redir = redirections[index];
    const effectiveFd = effectiveRedirectFd(redir);

    if (redir.target.type === "HereDoc") {
      const content = await hereDocContent(ctx, redir.target);
      if (redir.fdVariable) {
        let fdVarTarget: string;
        try {
          fdVarTarget = resolveFdVariableName(ctx, redir.fdVariable);
        } catch (error) {
          if (!(error instanceof ExitError)) throw error;
          return fail(
            makeResult(error.stdout, error.stderr, error.exitCode),
            index,
            error,
          );
        }
        const fd = nextFdVariable(ctx);
        const capacityError = await requireCapacity(fd, index);
        if (capacityError) return capacityError;
        rememberFd(ctx, transaction.fdVariableSnapshot, fd);
        if (!transaction.fdVariableEnv.has(fdVarTarget)) {
          transaction.fdVariableEnv.set(
            fdVarTarget,
            ctx.state.env.get(fdVarTarget),
          );
        }
        setFdEntry(ctx, fd, { kind: "input", content });
        ctx.state.env.set(fdVarTarget, String(fd));
        ctx.state.nextFd = fd + 1;
      } else if (effectiveFd !== null && effectiveFd >= FIRST_USER_FD) {
        const capacityError = await requireCapacity(effectiveFd, index);
        if (capacityError) return capacityError;
        rememberFd(ctx, snapshot, effectiveFd);
        setFdEntry(ctx, effectiveFd, { kind: "input", content });
      } else if (effectiveFd === 0 || effectiveFd === null) {
        stdin = latin1FromBytes(encodeUtf8ToBytes(content));
        stdinSourceFd = -1;
        persistStandard(effectiveFd, { kind: "input", content: stdin });
        stdinReplaced = true;
        stdinUnavailable = false;
      } else {
        const entry: FdEntry = { kind: "input", content };
        if (transaction.policy === "persistent") {
          persistStandard(effectiveFd, entry);
        } else {
          bindTemporaryStandard(effectiveFd, entry);
        }
      }
      continue;
    }

    let target: string;
    const isDup = redir.operator === ">&" || redir.operator === "<&";
    if (isDup) {
      if (hasQuotedMultiValueAt(ctx, redir.target as WordNode)) {
        return fail(makeResult("", "bash: $@: ambiguous redirect\n", 1), index);
      }
      target = await expandWord(ctx, redir.target as WordNode);
    } else if (redir.operator === "<<<") {
      target = await expandWord(ctx, redir.target as WordNode);
    } else {
      const expanded = await expandRedirectTarget(
        ctx,
        redir.target as WordNode,
      );
      if ("error" in expanded) {
        return fail(makeResult("", expanded.error, 1), index);
      }
      target = expanded.target;
    }

    if (target.includes("\0")) {
      return fail(
        makeResult(
          "",
          `bash: ${target.replace(/\0/g, "")}: No such file or directory\n`,
          1,
        ),
        index,
      );
    }

    if (redir.fdVariable) {
      let fdVarTarget: string;
      try {
        fdVarTarget = resolveFdVariableName(ctx, redir.fdVariable);
      } catch (error) {
        if (!(error instanceof ExitError)) throw error;
        return fail(
          makeResult(error.stdout, error.stderr, error.exitCode),
          index,
          error,
        );
      }

      if (isDup && target === "-") {
        const existingFd = Number.parseInt(
          ctx.state.env.get(fdVarTarget) ?? "",
          10,
        );
        if (!Number.isNaN(existingFd)) {
          rememberFd(ctx, transaction.fdVariableSnapshot, existingFd);
          closeFd(ctx, existingFd);
        }
        continue;
      }

      const fd = nextFdVariable(ctx);
      const plannedDuplicate = isDup ? parseDupTarget(target) : null;
      if (plannedDuplicate) {
        const source = getPreparedDupSource(
          plannedDuplicate.sourceFd,
          redir.operator === "<&",
        );
        if (!source) {
          return fail(
            makeResult(
              "",
              `bash: ${plannedDuplicate.sourceFd}: Bad file descriptor\n`,
              1,
            ),
            index,
          );
        }
      }
      const netNeutralMove =
        plannedDuplicate?.move === true &&
        plannedDuplicate.sourceFd >= FIRST_USER_FD;
      if (!netNeutralMove) {
        const capacityError = await requireCapacity(fd, index);
        if (capacityError) return capacityError;
      }
      rememberFd(ctx, transaction.fdVariableSnapshot, fd);
      if (!transaction.fdVariableEnv.has(fdVarTarget)) {
        transaction.fdVariableEnv.set(
          fdVarTarget,
          ctx.state.env.get(fdVarTarget),
        );
      }
      let entry: FdEntry | undefined;
      let group: FdGroup | undefined;
      let duplicate: { sourceFd: number; move: boolean } | undefined;

      if (isDup) {
        const parsed = plannedDuplicate;
        if (!parsed) {
          if (redir.operator === "<&") {
            return fail(
              makeResult("", `bash: ${target}: ambiguous redirect\n`, 1),
              index,
            );
          }
          const opened = await openOutputEntry(ctx, target, false, false);
          if (opened.error) return fail(opened.error, index);
          entry = opened.entry;
        } else {
          const source = getPreparedDupSource(
            parsed.sourceFd,
            redir.operator === "<&",
          );
          if (!source) {
            return fail(
              makeResult(
                "",
                `bash: ${parsed.sourceFd}: Bad file descriptor\n`,
                1,
              ),
              index,
            );
          }
          duplicate = parsed;
          if (parsed.sourceFd < FIRST_USER_FD) {
            entry = source.entry;
            group = source.group;
          }
        }
      } else if (
        redir.operator === ">" ||
        redir.operator === ">|" ||
        redir.operator === ">>" ||
        redir.operator === "&>" ||
        redir.operator === "&>>"
      ) {
        const append = redir.operator === ">>" || redir.operator === "&>>";
        const opened = await openOutputEntry(
          ctx,
          target,
          append,
          redir.operator === ">|",
        );
        if (opened.error) return fail(opened.error, index);
        entry = opened.entry;
      } else if (redir.operator === "<<<") {
        entry = { kind: "input", content: `${target}\n` };
      } else if (redir.operator === "<" || redir.operator === "<>") {
        const opened = await readInputEntry(
          ctx,
          target,
          redir.operator === "<>",
        );
        if (opened.error) return fail(opened.error, index);
        entry = opened.entry;
      }

      if (duplicate && duplicate.sourceFd >= FIRST_USER_FD) {
        const duplicated = duplicate.move
          ? moveFd(ctx, fd, duplicate.sourceFd)
          : dupFd(ctx, fd, duplicate.sourceFd);
        if (!duplicated) {
          return fail(
            makeResult(
              "",
              `bash: ${duplicate.sourceFd}: Bad file descriptor\n`,
              1,
            ),
            index,
          );
        }
      } else if (entry) {
        setFdEntry(ctx, fd, entry, group);
      }
      if (
        duplicate?.move &&
        duplicate.sourceFd !== fd &&
        duplicate.sourceFd < FIRST_USER_FD
      ) {
        closeFd(ctx, duplicate.sourceFd);
      }
      ctx.state.env.set(fdVarTarget, String(fd));
      ctx.state.nextFd = fd + 1;
      continue;
    }

    if (isNumericFdRedirection(redir)) {
      const fd = effectiveFd as number;
      if (isDup && target === "-") {
        rememberFd(ctx, snapshot, fd);
        closeFd(ctx, fd);
        continue;
      }
      const plannedDuplicate = isDup ? parseDupTarget(target) : null;
      if (plannedDuplicate) {
        const source = getPreparedDupSource(
          plannedDuplicate.sourceFd,
          redir.operator === "<&",
        );
        if (!source) {
          return fail(
            makeResult(
              "",
              `bash: ${plannedDuplicate.sourceFd}: Bad file descriptor\n`,
              1,
            ),
            index,
          );
        }
      }
      const netNeutralMove =
        plannedDuplicate?.move === true &&
        plannedDuplicate.sourceFd >= FIRST_USER_FD;
      if (!netNeutralMove) {
        const capacityError = await requireCapacity(fd, index);
        if (capacityError) return capacityError;
      }
      rememberFd(ctx, snapshot, fd);

      if (isDup) {
        const parsed = plannedDuplicate;
        if (!parsed) {
          if (redir.operator === "<&") {
            return fail(
              makeResult("", `bash: ${target}: ambiguous redirect\n`, 1),
              index,
            );
          }
          const opened = await openOutputEntry(ctx, target, false, false);
          if (opened.error) return fail(opened.error, index);
          setFdEntry(ctx, fd, opened.entry as FdEntry);
          continue;
        }
        const source = getPreparedDupSource(
          parsed.sourceFd,
          redir.operator === "<&",
        );
        if (!source) {
          return fail(
            makeResult(
              "",
              `bash: ${parsed.sourceFd}: Bad file descriptor\n`,
              1,
            ),
            index,
          );
        }
        if (parsed.sourceFd < FIRST_USER_FD) {
          setFdEntry(ctx, fd, source.entry, source.group);
        } else if (
          !(parsed.move
            ? moveFd(ctx, fd, parsed.sourceFd)
            : dupFd(ctx, fd, parsed.sourceFd))
        ) {
          return fail(
            makeResult(
              "",
              `bash: ${parsed.sourceFd}: Bad file descriptor\n`,
              1,
            ),
            index,
          );
        }
        if (
          parsed.move &&
          parsed.sourceFd !== fd &&
          parsed.sourceFd < FIRST_USER_FD
        )
          closeFd(ctx, parsed.sourceFd);
        continue;
      }

      if (
        redir.operator === ">" ||
        redir.operator === ">|" ||
        redir.operator === ">>"
      ) {
        const opened = await openOutputEntry(
          ctx,
          target,
          redir.operator === ">>",
          redir.operator === ">|",
        );
        if (opened.error) return fail(opened.error, index);
        setFdEntry(ctx, fd, opened.entry as FdEntry);
      } else if (redir.operator === "<<<") {
        setFdEntry(ctx, fd, { kind: "input", content: `${target}\n` });
      } else if (redir.operator === "<" || redir.operator === "<>") {
        const opened = await readInputEntry(
          ctx,
          target,
          redir.operator === "<>",
        );
        if (opened.error) return fail(opened.error, index);
        setFdEntry(ctx, fd, opened.entry as FdEntry);
      }
      continue;
    }

    if (isDup) {
      if (target === "-") {
        if (effectiveFd === 0) {
          stdin = "";
          stdinSourceFd = -1;
          stdinReplaced = true;
          stdinUnavailable = true;
        }
        if (effectiveFd !== null && effectiveFd < FIRST_USER_FD) {
          standardRoutes.set(effectiveFd, { entry: { kind: "closed" } });
          if (effectiveFd === 1 || effectiveFd === 2)
            setOutputRoute(effectiveFd, {
              kind: "invalid-output",
              fd: effectiveFd,
            });
          if (transaction.policy === "persistent") {
            closeFd(ctx, effectiveFd);
            ctx.state.closedStandardFds ??= new Set();
            ctx.state.closedStandardFds.add(effectiveFd);
          }
        }
        continue;
      }
      const parsed = parseDupTarget(target);
      if (!parsed) {
        if (redir.operator === "<&") {
          return fail(
            makeResult("", `bash: ${target}: ambiguous redirect\n`, 1),
            index,
          );
        }
        const opened = await openOutputEntry(ctx, target, false, false, false);
        if (opened.error) return fail(opened.error, index);
        const entry = opened.entry;
        const sink = openedOutputSink(entry);
        if (redir.fd == null) {
          persistStandard(1, entry, sink);
          persistStandard(2, entry, sink);
        } else {
          persistStandard(effectiveFd, entry, sink);
        }
        continue;
      }
      const source = getPreparedDupSource(
        parsed.sourceFd,
        redir.operator === "<&",
      );
      if (!source) {
        return fail(
          makeResult("", `bash: ${parsed.sourceFd}: Bad file descriptor\n`, 1),
          index,
        );
      }
      const sink =
        parsed.sourceFd === 1
          ? outputRoutes.stdout
          : parsed.sourceFd === 2
            ? outputRoutes.stderr
            : descriptorSink(source, effectiveFd === 2 ? 2 : 1);
      persistStandard(effectiveFd, source.entry, sink, source.group);
      if (redir.operator === "<&" && effectiveFd === 0) {
        if (
          source.entry.kind === "input" ||
          source.entry.kind === "readwrite"
        ) {
          const readable =
            parsed.sourceFd < FIRST_USER_FD && !isFdOpen(ctx, parsed.sourceFd)
              ? {
                  content:
                    source.entry.kind === "input"
                      ? source.entry.content
                      : source.entry.content.slice(source.entry.position),
                }
              : readFd(ctx, parsed.sourceFd);
          if ("error" in readable) {
            return fail(
              makeResult(
                "",
                `bash: ${parsed.sourceFd}: Bad file descriptor\n`,
                1,
              ),
              index,
            );
          }
          stdin = readable.content;
          stdinSourceFd = isFdOpen(ctx, parsed.sourceFd) ? parsed.sourceFd : -1;
          stdinReplaced = true;
          stdinUnavailable = source.entry.device === true;
        } else {
          // Every other source reads as the inherited stdin, such as a saved
          // copy (`exec 3<&0; cmd <&3`) or a restore (`cmd < file 0<&3`), so
          // fd 0 is not replaced.
          stdin = inheritedStdin;
          stdinSourceFd = -1;
          stdinReplaced = false;
          stdinUnavailable = false;
        }
      }
      if (parsed.move) {
        if (parsed.sourceFd >= FIRST_USER_FD) {
          closeFd(ctx, parsed.sourceFd);
        } else {
          standardRoutes.set(parsed.sourceFd, { entry: { kind: "closed" } });
          if (parsed.sourceFd === 1 || parsed.sourceFd === 2)
            setOutputRoute(parsed.sourceFd, {
              kind: "invalid-output",
              fd: parsed.sourceFd,
            });
          if (transaction.policy === "persistent") {
            closeFd(ctx, parsed.sourceFd);
            ctx.state.closedStandardFds ??= new Set();
            ctx.state.closedStandardFds.add(parsed.sourceFd);
          }
        }
      }
      continue;
    }

    if (
      redir.operator === ">" ||
      redir.operator === ">|" ||
      redir.operator === ">>" ||
      redir.operator === "&>" ||
      redir.operator === "&>>"
    ) {
      const opened = await openOutputEntry(
        ctx,
        target,
        redir.operator === ">>" || redir.operator === "&>>",
        redir.operator === ">|",
        false,
      );
      if (opened.error) return fail(opened.error, index);
      const entry = opened.entry;
      const sink = openedOutputSink(entry);
      if (redir.operator === "&>" || redir.operator === "&>>") {
        persistStandard(1, entry, sink);
        persistStandard(2, entry, sink);
      } else {
        persistStandard(effectiveFd, entry, sink);
      }
      continue;
    }

    if (redir.operator === "<<<") {
      const content = latin1FromBytes(encodeUtf8ToBytes(`${target}\n`));
      persistStandard(effectiveFd, { kind: "input", content });
      if (effectiveFd === 0) {
        stdin = content;
        stdinSourceFd = -1;
        stdinReplaced = true;
        stdinUnavailable = false;
      }
    } else if (redir.operator === "<") {
      const filePath = ctx.fs.resolvePath(ctx.state.cwd, target);
      try {
        const content =
          filePath === DEV_NULL
            ? ""
            : ((await readBytesFrom(ctx.fs, filePath)) as unknown as string);
        const device = CHARACTER_DEVICES.has(filePath);
        persistStandard(effectiveFd, { kind: "input", content, device });
        // Only fd 0 is stdin: `2< file` opens fd 2 and leaves stdin alone.
        if (effectiveFd === 0) {
          stdin = content;
          stdinSourceFd = -1;
          stdinReplaced = true;
          stdinUnavailable = device;
        }
      } catch (error) {
        rethrowFatalExecutionError(error);
        return fail(
          makeResult("", `bash: ${target}: No such file or directory\n`, 1),
          index,
        );
      }
    } else if (redir.operator === "<>") {
      const opened = await readInputEntry(ctx, target, true);
      if (opened.error) return fail(opened.error, index);
      const entry = opened.entry as FdEntry;
      persistStandard(effectiveFd, entry);
      if (effectiveFd === 0 && entry.kind === "readwrite") {
        stdin = entry.content;
        stdinSourceFd = -1;
        stdinReplaced = true;
        stdinUnavailable = entry.device === true;
      }
    }
  }

  return base();
}

export function createRedirectionTransaction(
  ctx: InterpreterContext,
  redirections: RedirectionNode[],
  policy: RedirectionPolicy,
): RedirectionTransaction {
  const state: RedirectionTransactionState = {
    numericSnapshot: new Map(),
    fdVariableSnapshot: new Map(),
    standardSnapshot: new Map(),
    standardClosedSnapshot: new Map(),
    fdVariableEnv: new Map(),
    nextFd: ctx.state.nextFd,
    policy,
  };
  let finished = false;
  return {
    prepare: (inheritedStdin = "") =>
      prepareRedirectionsWithState(ctx, redirections, inheritedStdin, state),
    finish: () => {
      if (finished) return;
      finished = true;
      if (policy !== "persistent") {
        restoreFds(ctx, state.numericSnapshot);
      }
      if (policy !== "persistent") {
        restoreFds(ctx, state.standardSnapshot);
        for (const [fd, wasClosed] of state.standardClosedSnapshot) {
          if (wasClosed) {
            ctx.state.closedStandardFds ??= new Set();
            ctx.state.closedStandardFds.add(fd);
          } else {
            ctx.state.closedStandardFds?.delete(fd);
          }
        }
      }
      if (policy === "bare") {
        restoreFds(ctx, state.fdVariableSnapshot);
        for (const [name, value] of state.fdVariableEnv) {
          if (value === undefined) ctx.state.env.delete(name);
          else ctx.state.env.set(name, value);
        }
        ctx.state.nextFd = state.nextFd;
      }
    },
  };
}

export function preparedRedirectionError(
  prepared: PreparedRedirections,
): ExecResult {
  if (!prepared.error) throw new Error("Expected a redirection error");
  if (prepared.errorCause) {
    prepared.errorCause.stdout = prepared.error.stdout;
    prepared.errorCause.stderr = prepared.error.stderr;
    throw prepared.errorCause;
  }
  return prepared.error;
}

export async function routeControlFlowError(
  ctx: InterpreterContext,
  error: ControlFlowError,
  redirections: RedirectionNode[],
  prepared: PreparedRedirections,
): Promise<void> {
  const exitCode =
    error instanceof ExitError ||
    error instanceof ReturnError ||
    error instanceof ErrexitError
      ? error.exitCode
      : error instanceof ExecutionLimitError
        ? ExecutionLimitError.EXIT_CODE
        : 0;
  const carried = makeResult(error.stdout, error.stderr, exitCode);
  if (error.outputChunks?.length) {
    carried.internalOutputChunks = error.outputChunks;
  }
  const routed = await applyRedirections(
    ctx,
    carried,
    redirections.length > 0,
    prepared.outputRoutes,
  );
  error.stdout = routed.stdout;
  error.stderr = routed.stderr;
  error.outputChunks = orderedOutput(
    routed.internalOutputChunks,
    routed.stdout,
    routed.stderr,
  );
  error.internalOutputAccounting = routed.internalOutputAccounting ?? {
    stdout: utf8ByteLength(routed.stdout),
    stderr: utf8ByteLength(routed.stderr),
  };
}

export async function withPreparedRedirections(
  ctx: InterpreterContext,
  redirections: RedirectionNode[],
  inheritedStdin: string,
  run: (prepared: PreparedRedirections) => Promise<ExecResult>,
): Promise<ExecResult> {
  const transaction = createRedirectionTransaction(
    ctx,
    redirections,
    SIMPLE_REDIRECTION_POLICY,
  );
  let prepared: PreparedRedirections | undefined;
  try {
    prepared = await transaction.prepare(inheritedStdin);
    if (prepared.error) return preparedRedirectionError(prepared);
    const savedGroupStdin = ctx.state.groupStdin;
    const savedGroupStdinSourceFd = ctx.state.groupStdinSourceFd;
    if (prepared.stdin !== undefined) {
      ctx.state.groupStdin = prepared.stdin;
      ctx.state.groupStdinSourceFd = prepared.stdinSourceFd;
    }
    try {
      const result = await run(prepared);
      return await applyRedirections(
        ctx,
        result,
        redirections.length > 0,
        prepared.outputRoutes,
      );
    } finally {
      if (prepared.stdin !== undefined) {
        ctx.state.groupStdin = savedGroupStdin;
        ctx.state.groupStdinSourceFd = savedGroupStdinSourceFd;
      }
    }
  } catch (error) {
    if (!(error instanceof ControlFlowError) || !prepared) throw error;
    await routeControlFlowError(ctx, error, redirections, prepared);
    throw error;
  } finally {
    transaction.finish();
  }
}

/**
 * The two streams merged into one, in the order the interpreter recorded them,
 * so a duplication like `2>&1` splices stderr where it was written instead of
 * appending it after all of stdout.
 *
 * Falls back to stdout-then-stderr whenever the recorded chunks no longer
 * describe both pending strings -- a single command records no order, and the
 * redirection list above may have rewritten a stream (an ambiguous-redirect
 * message, a target that failed to open).
 *
 * The pieces keep their own shapes, since the two streams reaching one
 * descriptor need not agree on one: stdout may be byte-shaped, and stderr is
 * Unicode.
 */
function piecesInRecordedOrder(
  chunks: OutputChunk[] | undefined,
  pendingStdout: string,
  pendingStderr: string,
  kindOfStdout: OutputKind,
): { text: string; kind: OutputKind }[] {
  if (chunksDescribe(chunks, pendingStdout, pendingStderr)) return chunks;
  return [
    { text: pendingStdout, kind: kindOfStdout },
    { text: pendingStderr, kind: "text" },
  ];
}

/**
 * Whether both fds ended up on one open descriptor, which is what makes a
 * duplication carry the two streams in the order they were written. Two
 * independent redirects to one path (`> f 2> f`) are two opens, each with a
 * group of its own.
 */
function shareOneDescriptor(fd1: RedirectSink, fd2: RedirectSink): boolean {
  if (fd1 === fd2) return true;
  if (fd1.kind === "live-stdout" || fd1.kind === "live-stderr") {
    return fd1.kind === fd2.kind;
  }
  const group = openGroup(fd1);
  return group !== undefined && group === openGroup(fd2);
}

function openGroup(sink: RedirectSink): FdGroup | undefined {
  if (sink.kind === "file") return sink.group;
  return sink.kind === "descriptor" ? sink.source.group : undefined;
}

/** Which of the caller's own streams a sink is, if either. */
function liveStreamOf(sink: RedirectSink): "stdout" | "stderr" | undefined {
  if (sink.kind === "live-stdout") return "stdout";
  return sink.kind === "live-stderr" ? "stderr" : undefined;
}

export async function applyRedirections(
  ctx: InterpreterContext,
  result: ExecResult,
  hasRedirections: boolean,
  outputRoutes: PreparedOutputRoutes,
  writeErrorCommand = "bash",
  omitShellPrefix = false,
): Promise<ExecResult> {
  // Output redirected away from the caller still consumes the shared budget.
  // Unredirected pipeline output is charged once at the pipeline boundary.
  if (hasRedirections) {
    result = ctx.executionScope.accountResult(result, "redirection");
  }
  let { stdout, stderr, exitCode } = result;

  // Determine encoding for stdout writes from the producer's explicit
  // shape rather than guessing at the bytes:
  //   - `stdoutKind: "bytes"` (or legacy `stdoutEncoding: "binary"` —
  //     cat, gzip, base64 -d, ...): stdout is already a latin1 byte
  //     buffer; write binary so the bytes round-trip verbatim.
  //   - everything else (echo, printf, sed, jq, custom commands that
  //     leave the field unset): stdout is JS Unicode text; write UTF-8.
  //
  // The default is text — never the content-sampling heuristic. The
  // sampler reads only the first 8 KiB and would mis-classify long
  // mostly-ASCII output that happens to have its first non-ASCII char
  // past the window, picking binary and truncating downstream codepoints
  // to their low byte.
  const stdoutIsBytes =
    result.stdoutKind === "bytes" ||
    (result.stdoutKind === undefined && result.stdoutEncoding === "binary");
  const stdoutFileEncoding: "binary" | "utf8" = stdoutIsBytes
    ? "binary"
    : "utf8";
  const getStdoutEncoding = (_content: string): "binary" | "utf8" =>
    stdoutFileEncoding;

  const { stdout: fd1Sink, stderr: fd2Sink } = outputRoutes;

  // The order of whatever is still on the caller's streams once delivery is
  // done, and the shape stdout is left in. Both describe only what this
  // function hands back, so an enclosing scope can go on merging along them.
  let deliveredChunks: OutputChunk[] | undefined;
  let mergedStdoutKind: OutputKind | undefined;

  // Deliver content still held in the streams to each fd's final sink.
  // "live-stdout" / "live-stderr" mean the caller's own streams as they were
  // before any redirection — a dup snapshot of a live fd keeps pointing
  // there even if a later redirection sends the source fd elsewhere.
  //
  // A duplication (`2>&1`) puts both fds on one open descriptor (see
  // `shareOneDescriptor`), so both streams go through it in order. Two independent
  // redirects that happen to name the same path (`> f 2> f`) are separate
  // sinks delivered separately. Ordinary file sinks replace the file contents;
  // this buffered representation does not preserve independent write offsets.
  if (stdout !== "" || stderr !== "") {
    let pendingStdout = stdout;
    let pendingStderr = stderr;
    stdout = "";
    stderr = "";
    if (fd1Sink.kind === "invalid-output" && pendingStdout !== "") {
      pendingStdout = "";
      pendingStderr += `${omitShellPrefix ? "" : "bash: "}${writeErrorCommand}: write error: Bad file descriptor\n`;
      exitCode = 1;
    }
    if (fd2Sink.kind === "invalid-output" && pendingStderr !== "") {
      pendingStderr = "";
      if (exitCode === 0) exitCode = 1;
    }
    const deliverToFile = async (
      sink: { path: string; append: boolean },
      content: string,
      encoding: "binary" | "utf8",
    ) => {
      if (sink.append) {
        await ctx.fs.appendFile(sink.path, content, encoding);
      } else {
        await ctx.fs.writeFile(sink.path, content, encoding);
      }
    };
    if (shareOneDescriptor(fd1Sink, fd2Sink)) {
      // One descriptor carries both streams, so they arrive at it in the order
      // they were written.
      const pieces = piecesInRecordedOrder(
        result.internalOutputChunks,
        pendingStdout,
        pendingStderr,
        stdoutIsBytes ? "bytes" : "text",
      );
      const combined =
        fd1Sink.kind === "live-stderr"
          ? { text: chunksToText(pieces), kind: "text" as const }
          : joinChunkTexts(pieces);
      if (combined.text !== "") {
        const encoding = combined.kind === "bytes" ? "binary" : "utf8";
        switch (fd1Sink.kind) {
          case "live-stdout":
            stdout += combined.text;
            mergedStdoutKind = combined.kind;
            break;
          case "live-stderr":
            stderr += combined.text;
            break;
          case "file":
            await deliverToFile(fd1Sink, combined.text, encoding);
            break;
          case "descriptor":
            await writeFdEntry(
              ctx,
              fd1Sink.source.entry,
              fd1Sink.source.group,
              combined.text,
              encoding,
            );
            break;
          case "invalid-output":
            break;
          case "discard":
            break;
        }
        const landedOn = liveStreamOf(fd1Sink);
        if (landedOn) {
          deliveredChunks = [
            { stream: landedOn, text: combined.text, kind: combined.kind },
          ];
        }
      }
    } else {
      if (fd1Sink.kind === "live-stderr" && stdoutIsBytes) {
        pendingStdout = chunksToText([{ text: pendingStdout, kind: "bytes" }]);
      }
      if (fd2Sink.kind === "live-stdout") mergedStdoutKind = "text";
      for (const [content, sink, isStdout] of [
        [pendingStdout, fd1Sink, true],
        [pendingStderr, fd2Sink, false],
      ] as const) {
        if (content === "") {
          continue;
        }
        switch (sink.kind) {
          case "live-stdout":
            stdout += content;
            break;
          case "live-stderr":
            stderr += content;
            break;
          case "file":
            await deliverToFile(
              sink,
              content,
              isStdout ? getStdoutEncoding(content) : getFileEncoding(content),
            );
            break;
          case "descriptor":
            await writeFdEntry(
              ctx,
              sink.source.entry,
              sink.source.group,
              content,
              isStdout ? getStdoutEncoding(content) : getFileEncoding(content),
            );
            break;
          case "invalid-output":
            break;
          case "discard":
            break;
        }
      }
      // Each stream went to a destination of its own, so what stayed with the
      // caller keeps the order it was written in — re-tagged for the stream it
      // landed on, since a swap (`1>&2 2>&1`) sends each to the other, and
      // minus any piece routed away from the caller along with the content it
      // describes. Nothing is recorded where nothing was: an order the
      // upstream never observed must stay unobserved, or a single command's
      // two strings would come out of here claiming to be stdout-then-stderr.
      const stdoutTo = liveStreamOf(fd1Sink);
      const stderrTo = liveStreamOf(fd2Sink);
      const recorded = result.internalOutputChunks;
      if (chunksDescribe(recorded, pendingStdout, pendingStderr)) {
        deliveredChunks = recorded.flatMap((chunk) => {
          const landedOn = chunk.stream === "stdout" ? stdoutTo : stderrTo;
          return landedOn ? [{ ...chunk, stream: landedOn }] : [];
        });
      }
    }
  }

  const finalResult = makeResult(stdout, stderr, exitCode);
  // Carry the write order across this layer, so a scope that redirects
  // nothing (or redirects only one fd) does not flatten what it relays and
  // leave an enclosing `2>&1` with two strings to guess at.
  if (deliveredChunks?.length) {
    finalResult.internalOutputChunks = deliveredChunks;
  }
  // Preserve the upstream's stdout shape through the redirection layer so
  // the next stage (pipeline glue, output boundary) can tell bytes-shaped
  // output from text-shaped output. Both the new `stdoutKind` field and
  // the legacy `stdoutEncoding` alias are forwarded. A merge that put both
  // streams on the caller's stdout decides the shape itself: joining a byte
  // buffer with Unicode text settles on bytes for the pair.
  if (mergedStdoutKind) {
    finalResult.stdoutKind = mergedStdoutKind;
    if (mergedStdoutKind === "bytes" && result.stdoutEncoding === "binary") {
      finalResult.stdoutEncoding = "binary";
    }
  } else {
    if (result.stdoutKind) {
      finalResult.stdoutKind = result.stdoutKind;
    }
    if (result.stdoutEncoding === "binary") {
      finalResult.stdoutEncoding = "binary";
    }
  }
  if (result.internalPipeStatusOverride) {
    finalResult.internalPipeStatusOverride = result.internalPipeStatusOverride;
  }
  const hasOutputRedirection =
    hasRedirections ||
    ctx.state.fileDescriptors?.has(1) === true ||
    ctx.state.fileDescriptors?.has(2) === true;
  if (hasOutputRedirection) {
    const priorTotal =
      (result.internalOutputAccounting?.stdout ?? 0) +
      (result.internalOutputAccounting?.stderr ?? 0);
    const finalStdoutBytes =
      stdoutKind(finalResult) === "bytes"
        ? finalResult.stdout.length
        : utf8ByteLength(finalResult.stdout);
    const finalStderrBytes = utf8ByteLength(finalResult.stderr);
    const inheritedStdout = Math.min(finalStdoutBytes, priorTotal);
    finalResult.internalOutputAccounting = {
      stdout: inheritedStdout,
      stderr: Math.min(finalStderrBytes, priorTotal - inheritedStdout),
    };
    ctx.executionScope.accountResult(finalResult, "redirection");
  } else if (result.internalOutputAccounting) {
    finalResult.internalOutputAccounting = result.internalOutputAccounting;
  }
  return finalResult;
}
