/**
 * Interpreter - AST Execution Engine
 *
 * Main interpreter class that executes bash AST nodes.
 * Delegates to specialized modules for:
 * - Word expansion (expansion.ts)
 * - Arithmetic evaluation (arithmetic.ts)
 * - Conditional evaluation (conditionals.ts)
 * - Built-in commands (builtins.ts)
 * - Redirections (redirections.ts)
 */

import type {
  ArithmeticCommandNode,
  CommandNode,
  ConditionalCommandNode,
  GroupNode,
  PipelineNode,
  ScriptNode,
  SimpleCommandNode,
  StatementNode,
  SubshellNode,
} from "../ast/types.js";
import {
  decodedTextFromResult,
  latin1FromBytes,
  stdoutAsBytes,
} from "../encoding.js";
import { ExecutionOutputAccumulator } from "../execution-output.js";
import type { ExecutionScope } from "../execution-scope.js";
import {
  isFatalExecutionError,
  rethrowFatalExecutionError,
} from "../fatal-execution-error.js";
import type { IFileSystem } from "../fs/interface.js";
import { mapToRecord } from "../helpers/env.js";
import type { ExecutionLimits } from "../limits.js";
import type { SecureFetch } from "../network/index.js";
import { ParseException } from "../parser/types.js";
import {
  DefenseInDepthBox,
  SecurityViolationError,
} from "../security/defense-in-depth-box.js";
import type {
  CommandRegistry,
  ExecResult,
  FeatureCoverageWriter,
  TraceCallback,
} from "../types.js";
import { expandAlias as expandAliasHelper } from "./alias-expansion.js";
import { evaluateArithmetic } from "./arithmetic.js";
import {
  expandLocalArrayAssignment as expandLocalArrayAssignmentHelper,
  expandScalarAssignmentArg as expandScalarAssignmentArgHelper,
} from "./assignment-expansion.js";
import {
  type BuiltinDispatchContext,
  dispatchBuiltin,
  executeExternalCommand,
} from "./builtin-dispatch.js";
import { findCommandInPath as findCommandInPathHelper } from "./command-resolution.js";
import { evaluateConditional } from "./conditionals.js";
import {
  executeCase,
  executeCStyleFor,
  executeFor,
  executeIf,
  executeUntil,
  executeWhile,
} from "./control-flow.js";
import {
  ArithmeticError,
  BadSubstitutionError,
  BraceExpansionError,
  BreakError,
  ContinueError,
  ControlFlowError,
  ErrexitError,
  ExecutionAbortedError,
  ExecutionLimitError,
  ExitError,
  GlobError,
  NounsetError,
  PosixFatalError,
  ReturnError,
} from "./errors.js";
import { expandWord, expandWordWithGlob } from "./expansion.js";
import { advanceFd } from "./fd-table.js";
import { executeFunctionDef } from "./functions.js";
import { failure, OK, result, testResult } from "./helpers/result.js";
import { isPosixSpecialBuiltin } from "./helpers/shell-constants.js";
import { nullCommandExitStatus } from "./helpers/substitution-status.js";
import { isWordLiteralMatch } from "./helpers/word-matching.js";
import { traceSimpleCommand } from "./helpers/xtrace.js";
import { executePipeline as executePipelineHelper } from "./pipeline-execution.js";
import {
  markProcessSubstitutions,
  releaseProcessSubstitutions,
} from "./process-substitution.js";
import {
  applyRedirections,
  BARE_REDIRECTION_POLICY,
  createRedirectionTransaction,
  EXEC_REDIRECTION_POLICY,
  preparedRedirectionError,
  type RedirectionTransaction,
  SIMPLE_REDIRECTION_POLICY,
  withPreparedRedirections,
} from "./redirections.js";
import { processAssignments } from "./simple-command-assignments.js";
import {
  executeGroup as executeGroupHelper,
  executeSubshell as executeSubshellHelper,
  executeUserScript as executeUserScriptHelper,
} from "./subshell-group.js";
import type {
  InterpreterContext,
  InterpreterExecOptions,
  InterpreterState,
} from "./types.js";

function unsupportedCommandNode(node: never): never {
  throw new TypeError(`Unsupported command node: ${JSON.stringify(node)}`);
}

export type { InterpreterContext, InterpreterState } from "./types.js";

export interface InterpreterOptions {
  fs: IFileSystem;
  commands: CommandRegistry;
  limits: Required<ExecutionLimits>;
  executionScope: ExecutionScope;
  exec: (
    script: string,
    options?: InterpreterExecOptions,
    stdinAlreadyAccounted?: boolean,
  ) => Promise<ExecResult>;
  /** Optional secure fetch function for network-enabled commands */
  fetch?: SecureFetch;
  /** Optional sleep function for testing with mock clocks */
  sleep?: (ms: number) => Promise<void>;
  /** Optional trace callback for performance profiling */
  trace?: TraceCallback;
  /** Optional feature coverage writer for fuzzing instrumentation */
  coverage?: FeatureCoverageWriter;
  /**
   * When true, fail closed if execution occurs outside defense async context.
   */
  requireDefenseContext?: boolean;
  /** Bootstrap JavaScript code for js-exec */
  jsBootstrapCode?: string;
  /** Tool invoker hook for js-exec's `tools` proxy */
  invokeTool?: (
    path: string,
    argsJson: string,
    abortSignal: AbortSignal,
  ) => Promise<string>;
}

export class Interpreter {
  private ctx: InterpreterContext;

  constructor(options: InterpreterOptions, state: InterpreterState) {
    this.ctx = {
      state,
      fs: options.fs,
      commands: options.commands,
      limits: options.limits,
      executionScope: options.executionScope,
      execFn: options.exec,
      executeScript: this.executeScript.bind(this),
      executeStatement: this.executeStatement.bind(this),
      executeCommand: this.executeCommand.bind(this),
      fetch: options.fetch,
      sleep: options.sleep,
      trace: options.trace,
      coverage: options.coverage,
      requireDefenseContext: options.requireDefenseContext ?? false,
      jsBootstrapCode: options.jsBootstrapCode,
      invokeTool: options.invokeTool,
    };
  }

  /**
   * Fail closed if defense is expected but async context is missing.
   */
  private assertDefenseContext(phase: string): void {
    if (!this.ctx.requireDefenseContext) return;
    if (DefenseInDepthBox.isInSandboxedContext()) return;

    const message = `interpreter ${phase} attempted outside defense context`;
    throw new SecurityViolationError(message, {
      timestamp: Date.now(),
      type: "missing_defense_context",
      message,
      path: "DefenseInDepthBox.context",
      stack: new Error().stack,
      executionId: DefenseInDepthBox.getCurrentExecutionId(),
    });
  }

  /**
   * Build environment record containing only exported variables.
   * In bash, only exported variables are passed to child processes.
   * This includes both permanently exported variables (via export/declare -x)
   * and temporarily exported variables (prefix assignments like FOO=bar cmd).
   */
  private buildExportedEnv(): Record<string, string> {
    const exportedVars = this.ctx.state.exportedVars;
    const tempExportedVars = this.ctx.state.tempExportedVars;

    // Combine both exported and temp exported vars
    const allExported = new Set<string>();
    if (exportedVars) {
      for (const name of exportedVars) {
        allExported.add(name);
      }
    }
    if (tempExportedVars) {
      for (const name of tempExportedVars) {
        allExported.add(name);
      }
    }

    if (allExported.size === 0) {
      // No exported vars - return empty env
      // This matches bash behavior where variables must be exported to be visible to children
      return Object.create(null);
    }

    // Use null-prototype to prevent prototype pollution via user-controlled variable names
    const env: Record<string, string> = Object.create(null);
    for (const name of allExported) {
      const value = this.ctx.state.env.get(name);
      if (value !== undefined) {
        env[name] = value;
      }
    }
    return env;
  }

  async executeScript(node: ScriptNode): Promise<ExecResult> {
    this.assertDefenseContext("execution");

    let exitCode = 0;
    const output = new ExecutionOutputAccumulator(
      this.ctx.executionScope,
      "script",
    );

    for (const statement of node.statements) {
      this.ctx.executionScope.throwIfAborted("script");
      try {
        const result = await this.executeStatement(statement);
        // Decode each statement's stdout to text via its explicit `stdoutKind`
        // before concatenating. A script can interleave text-shaped statements
        // (sed, awk — ö as U+00F6) with byte-shaped ones (grep | head — ö as
        // bytes 0xC3 0xB6); concatenated raw, the lone high byte makes the
        // combined stream invalid UTF-8 and the boundary decoder bails, leaving
        // the byte half as mojibake. Decoding per statement isolates each shape.
        output.appendResult(result, decodedTextFromResult(result));
        exitCode = result.exitCode;
        this.ctx.state.lastExitCode = exitCode;
        this.ctx.state.env.set("?", String(exitCode));
      } catch (error) {
        // ExitError always propagates up to terminate the script
        // This allows 'eval exit 42' and 'source exit.sh' to exit properly
        if (error instanceof ExitError) {
          error.prependOutput(output.stdout, output.stderr);
          throw error;
        }
        // PosixFatalError terminates the script in POSIX mode
        // POSIX 2.8.1: special builtins cause shell to exit on error
        if (error instanceof PosixFatalError) {
          output.append(
            "stdout",
            error.stdout,
            error.internalOutputAccounting.stdout,
          );
          output.append(
            "stderr",
            error.stderr,
            error.internalOutputAccounting.stderr,
          );
          exitCode = error.exitCode;
          this.ctx.state.lastExitCode = exitCode;
          this.ctx.state.env.set("?", String(exitCode));
          return {
            ...output.build(exitCode),
            exitCode,
            env: mapToRecord(this.ctx.state.env),
          };
        }
        // ExecutionLimitError must always propagate - these are safety limits
        if (error instanceof ExecutionLimitError) {
          output.prependTo(error);
          throw error;
        }
        if (error instanceof ErrexitError) {
          output.append(
            "stdout",
            error.stdout,
            error.internalOutputAccounting.stdout,
          );
          output.append(
            "stderr",
            error.stderr,
            error.internalOutputAccounting.stderr,
          );
          exitCode = error.exitCode;
          this.ctx.state.lastExitCode = exitCode;
          this.ctx.state.env.set("?", String(exitCode));
          return {
            ...output.build(exitCode),
            exitCode,
            env: mapToRecord(this.ctx.state.env),
          };
        }
        if (error instanceof NounsetError) {
          output.append(
            "stdout",
            error.stdout,
            error.internalOutputAccounting.stdout,
          );
          output.append(
            "stderr",
            error.stderr,
            error.internalOutputAccounting.stderr,
          );
          exitCode = 1;
          this.ctx.state.lastExitCode = exitCode;
          this.ctx.state.env.set("?", String(exitCode));
          return {
            ...output.build(exitCode),
            exitCode,
            env: mapToRecord(this.ctx.state.env),
          };
        }
        if (error instanceof BadSubstitutionError) {
          output.append(
            "stdout",
            error.stdout,
            error.internalOutputAccounting.stdout,
          );
          output.append(
            "stderr",
            error.stderr,
            error.internalOutputAccounting.stderr,
          );
          exitCode = 1;
          this.ctx.state.lastExitCode = exitCode;
          this.ctx.state.env.set("?", String(exitCode));
          return {
            ...output.build(exitCode),
            exitCode,
            env: mapToRecord(this.ctx.state.env),
          };
        }
        // ArithmeticError in expansion (e.g., echo $((42x))) - the command fails
        // but the script continues execution. This matches bash behavior.
        if (error instanceof ArithmeticError) {
          output.append(
            "stdout",
            error.stdout,
            error.internalOutputAccounting.stdout,
          );
          output.append(
            "stderr",
            error.stderr,
            error.internalOutputAccounting.stderr,
          );
          exitCode = 1;
          this.ctx.state.lastExitCode = exitCode;
          this.ctx.state.env.set("?", String(exitCode));
          // Continue to next statement instead of terminating script
          continue;
        }
        // BraceExpansionError for invalid ranges (e.g., {z..A} mixed case) - the command fails
        // but the script continues execution. This matches bash behavior.
        if (error instanceof BraceExpansionError) {
          output.append(
            "stdout",
            error.stdout,
            error.internalOutputAccounting.stdout,
          );
          output.append(
            "stderr",
            error.stderr,
            error.internalOutputAccounting.stderr,
          );
          exitCode = 1;
          this.ctx.state.lastExitCode = exitCode;
          this.ctx.state.env.set("?", String(exitCode));
          // Continue to next statement instead of terminating script
          continue;
        }
        // Handle break/continue errors
        if (error instanceof BreakError || error instanceof ContinueError) {
          // If we're inside a loop, propagate the error up (for eval/source inside loops)
          if (this.ctx.state.loopDepth > 0) {
            error.prependOutput(output.stdout, output.stderr);
            throw error;
          }
          // Outside loops (level exceeded loop depth), silently continue with next statement
          output.append("stdout", error.stdout);
          output.append("stderr", error.stderr);
          continue;
        }
        // Handle return - prepend accumulated output before propagating
        if (error instanceof ReturnError) {
          error.prependOutput(output.stdout, output.stderr);
          throw error;
        }
        throw error;
      }
    }

    return {
      ...output.build(exitCode),
      env: mapToRecord(this.ctx.state.env),
    };
  }

  /**
   * Execute a user script file found in PATH.
   */
  private async executeUserScript(
    scriptPath: string,
    args: string[],
    stdin = "",
    stdinOwned = false,
    stdinClosed = false,
  ): Promise<ExecResult> {
    return executeUserScriptHelper(
      this.ctx,
      scriptPath,
      args,
      stdin,
      stdinOwned,
      stdinClosed,
      (ast) => this.executeScript(ast),
    );
  }

  private async executeStatement(node: StatementNode): Promise<ExecResult> {
    this.assertDefenseContext("statement");
    this.ctx.executionScope.throwIfAborted("statement");

    // Check for abort signal (cooperative cancellation by timeout command)
    if (this.ctx.state.signal?.aborted) {
      throw new ExecutionAbortedError();
    }

    // Check for deferred syntax error. This is triggered when execution reaches
    // a statement that has a syntax error (like standalone `}`), but the error
    // was deferred to support bash's incremental parsing behavior.
    if (node.deferredError) {
      throw new ParseException(node.deferredError.message, node.line ?? 1, 1);
    }

    // noexec mode (set -n): parse commands but do not execute them
    // This is used for syntax checking scripts without actually running them
    if (this.ctx.state.options.noexec) {
      return OK;
    }

    // Reset errexitSafe at the start of each statement
    // It will be set by inner compound command executions if needed
    this.ctx.state.errexitSafe = false;

    const statementOutput = new ExecutionOutputAccumulator(
      this.ctx.executionScope,
      "statement",
    );

    // verbose mode (set -v): print unevaluated source before execution
    // Don't print verbose output inside command substitutions (suppressVerbose flag)
    if (
      this.ctx.state.options.verbose &&
      !this.ctx.state.suppressVerbose &&
      node.sourceText
    ) {
      statementOutput.append("stderr", `${node.sourceText}\n`);
    }
    let exitCode = 0;
    let lastExecutedIndex = -1;
    let lastPipelineNegated = false;

    try {
      for (let i = 0; i < node.pipelines.length; i++) {
        const pipeline = node.pipelines[i];
        const operator = i > 0 ? node.operators[i - 1] : null;

        if (operator === "&&" && exitCode !== 0) continue;
        if (operator === "||" && exitCode === 0) continue;

        const result = await this.executePipeline(pipeline);
        // Decode each pipeline's stdout to text via its explicit `stdoutKind`
        // before concatenating, so a statement that joins text-shaped and
        // byte-shaped pipelines with && / || does not interleave raw byte and
        // Unicode chunks (which would defeat the output-boundary UTF-8 decode).
        statementOutput.appendResult(result, decodedTextFromResult(result));
        exitCode = result.exitCode;
        lastExecutedIndex = i;
        lastPipelineNegated = pipeline.negated;

        // Update $? after each pipeline so it's available for subsequent commands
        this.ctx.state.lastExitCode = exitCode;
        this.ctx.state.env.set("?", String(exitCode));
      }
    } catch (error) {
      statementOutput.prependTo(error);
      throw error;
    }

    // Track whether this exit code is "safe" for errexit purposes
    // (i.e., the failure was from a && or || chain where the final command wasn't reached,
    // OR the failure came from a compound command where the inner statement was errexit-safe)
    const wasShortCircuited = lastExecutedIndex < node.pipelines.length - 1;
    // Preserve errexitSafe if it was set by an inner compound command
    const innerWasSafe = this.ctx.state.errexitSafe;
    this.ctx.state.errexitSafe =
      wasShortCircuited || lastPipelineNegated || innerWasSafe;

    // Check errexit (set -e): exit if command failed
    // Exceptions:
    // - Command was in a && or || list and wasn't the final command (short-circuit)
    // - Command was negated with !
    // - Command is part of a condition in if/while/until
    // - Exit code came from a compound command where inner execution was errexit-safe
    if (
      this.ctx.state.options.errexit &&
      exitCode !== 0 &&
      lastExecutedIndex === node.pipelines.length - 1 &&
      !lastPipelineNegated &&
      !this.ctx.state.inCondition &&
      !innerWasSafe
    ) {
      const error = new ErrexitError(exitCode);
      error.prependOutput(statementOutput.stdout, statementOutput.stderr);
      throw error;
    }

    return statementOutput.build(exitCode);
  }

  private async executePipeline(node: PipelineNode): Promise<ExecResult> {
    return executePipelineHelper(this.ctx, node, (cmd, stdin, stdinOwned) =>
      this.executeCommand(cmd, stdin, stdinOwned),
    );
  }

  /**
   * Execute a command, tearing down any process substitutions its own word
   * expansion opened. Descriptor numbers are handed out from 63 downwards and
   * released here, so they are reused per command exactly like bash and no
   * backing file outlives the command that created it.
   */
  private async executeCommand(
    node: CommandNode,
    stdin: string,
    stdinOwned = false,
    stdinClosed = false,
  ): Promise<ExecResult> {
    const procSubMark = markProcessSubstitutions(this.ctx);
    let result: ExecResult;
    try {
      result = await this.executeCommandInner(
        node,
        stdin,
        stdinOwned,
        stdinClosed,
      );
    } catch (error) {
      await releaseProcessSubstitutions(this.ctx, procSubMark).catch(
        (cleanupError: unknown) => {
          if (!isFatalExecutionError(error)) {
            rethrowFatalExecutionError(cleanupError);
          }
        },
      );
      throw error;
    }
    const writer = await releaseProcessSubstitutions(this.ctx, procSubMark);
    if (!writer.stdout && !writer.stderr) return result;
    // A `>(cmd)` writer shares the shell's stdout and stderr in bash; append
    // what it produced once the outer command has finished writing to it.
    return {
      ...result,
      stdout: writer.stdout
        ? latin1FromBytes(stdoutAsBytes(result)) + writer.stdout
        : result.stdout,
      stdoutKind: writer.stdout ? "bytes" : result.stdoutKind,
      stderr: result.stderr + writer.stderr,
    };
  }

  private async executeCommandInner(
    node: CommandNode,
    stdin: string,
    stdinOwned: boolean,
    stdinClosed: boolean,
  ): Promise<ExecResult> {
    this.assertDefenseContext("command");
    this.ctx.executionScope.throwIfAborted("command");

    this.ctx.coverage?.hit(`bash:cmd:${node.type}`);
    switch (node.type) {
      case "SimpleCommand":
        return this.executeSimpleCommand(node, stdin, stdinOwned, stdinClosed);
      case "If":
        return executeIf(this.ctx, node, stdin, stdinOwned, stdinClosed);
      case "For":
        return executeFor(this.ctx, node, stdin, stdinOwned, stdinClosed);
      case "CStyleFor":
        return executeCStyleFor(this.ctx, node, stdin, stdinOwned, stdinClosed);
      case "While":
        return executeWhile(this.ctx, node, stdin, stdinOwned, stdinClosed);
      case "Until":
        return executeUntil(this.ctx, node, stdin, stdinOwned, stdinClosed);
      case "Case":
        return executeCase(this.ctx, node, stdin, stdinOwned, stdinClosed);
      case "Subshell":
        return this.executeSubshell(node, stdin, stdinOwned, stdinClosed);
      case "Group":
        return this.executeGroup(node, stdin, stdinOwned, stdinClosed);
      case "FunctionDef":
        return executeFunctionDef(this.ctx, node);
      case "ArithmeticCommand":
        return this.executeArithmeticCommand(node);
      case "ConditionalCommand":
        return this.executeConditionalCommand(node);
      default:
        return unsupportedCommandNode(node);
    }
  }

  private async executeSimpleCommand(
    node: SimpleCommandNode,
    stdin: string,
    stdinOwned = false,
    stdinClosed = false,
  ): Promise<ExecResult> {
    let transaction: RedirectionTransaction | undefined;
    try {
      return await this.executeSimpleCommandInner(
        node,
        stdin,
        stdinOwned,
        stdinClosed,
        (created) => {
          transaction = created;
        },
      );
    } catch (error) {
      transaction?.finish();
      if (error instanceof GlobError) {
        // GlobError from failglob should return exit code 1 with error message
        return failure(error.stderr);
      }
      // ArithmeticError in expansion (e.g., echo $((42x))) should terminate the script
      // Let the error propagate - it will be caught by the top-level error handler
      throw error;
    }
  }

  private async executeSimpleCommandInner(
    node: SimpleCommandNode,
    stdin: string,
    stdinOwned: boolean,
    stdinClosed: boolean,
    onTransaction: (transaction: RedirectionTransaction) => void,
  ): Promise<ExecResult> {
    // Update currentLine for $LINENO
    if (node.line !== undefined) {
      this.ctx.state.currentLine = node.line;
    }

    // Alias expansion: if expand_aliases is enabled and the command name is
    // a literal unquoted word that matches an alias, substitute it.
    // Keep expanding until no more alias expansion occurs (handles recursive aliases).
    // The aliasExpansionStack persists across iterations to prevent infinite loops.
    if (this.ctx.state.shoptOptions.expand_aliases && node.name) {
      let currentNode = node;
      let expansionCount = 0;
      while (true) {
        const expandedNode = this.expandAlias(currentNode);
        if (expandedNode === currentNode) {
          break; // No expansion occurred
        }
        if (expansionCount >= this.ctx.limits.maxCallDepth) {
          throw new ExecutionLimitError(
            `alias expansion depth limit exceeded (${this.ctx.limits.maxCallDepth})`,
            "recursion",
          );
        }
        expansionCount++;
        currentNode = expandedNode;
      }
      // Clear the alias expansion stack after all expansions are done
      this.aliasExpansionStack.clear();
      // Continue with the fully expanded node
      if (currentNode !== node) {
        node = currentNode;
      }
    }

    // Clear expansion stderr at the start
    this.ctx.state.expansionStderr = "";

    // A command with no command word reports the status of the last command
    // substitution that ran inside it, so start every simple command with a
    // clean marker rather than inheriting the previous command's.
    this.ctx.state.lastSubstitutionExitCode = null;

    // Process all assignments (array, subscript, and scalar)
    const assignmentResult = await processAssignments(this.ctx, node);
    if (assignmentResult.error) {
      return assignmentResult.error;
    }
    const tempAssignments = assignmentResult.tempAssignments;
    const xtraceAssignmentOutput = assignmentResult.xtraceOutput;
    const restoreTempAssignments = (): void => {
      for (const [name, value] of tempAssignments) {
        if (value === undefined) this.ctx.state.env.delete(name);
        else this.ctx.state.env.set(name, value);
      }
    };
    if (!node.name) {
      // No command name - could be assignment-only or redirect-only (bare redirects)
      // e.g., "x=5" (assignment-only) or "> file" (bare redirect to create empty file)

      // Handle bare redirections (no command, just redirects like "> file")
      // In bash, this creates/truncates the file and returns success
      if (node.redirections.length > 0) {
        const transaction = createRedirectionTransaction(
          this.ctx,
          node.redirections,
          BARE_REDIRECTION_POLICY,
        );
        onTransaction(transaction);
        const preparedRedirections = await transaction.prepare(stdin);
        if (preparedRedirections.error) {
          restoreTempAssignments();
          if (!preparedRedirections.errorCause) {
            transaction.finish();
            return preparedRedirections.error;
          }
          try {
            return preparedRedirectionError(preparedRedirections);
          } finally {
            transaction.finish();
          }
        }
        // After `prepare`, so a substitution in a redirection target counts.
        const baseResult = result(
          "",
          xtraceAssignmentOutput,
          nullCommandExitStatus(this.ctx.state, node.redirections),
        );
        const redirected = await applyRedirections(
          this.ctx,
          baseResult,
          node.redirections.length > 0,
          preparedRedirections.outputRoutes,
        );
        transaction.finish();
        return redirected;
      }

      // Assignment-only command: the status is the one from a command
      // substitution in the values (`x=$(false)` is 1), and 0 when there was
      // none — a bare `x=1` never re-reports the previous command's status.
      // Also clear $_ - bash clears it for bare assignments
      this.ctx.state.lastArg = "";
      // Include any stderr from command substitutions (e.g., FOO=$(echo foo 1>&2))
      const stderrOutput =
        (this.ctx.state.expansionStderr || "") + xtraceAssignmentOutput;
      this.ctx.state.expansionStderr = "";
      return result(
        "",
        stderrOutput,
        nullCommandExitStatus(this.ctx.state, []),
      );
    }

    // Mark prefix assignment variables as temporarily exported for this command
    // In bash, FOO=bar cmd makes FOO visible in cmd's environment
    // EXCEPTION: For assignment builtins (readonly, declare, local, export, typeset),
    // temp bindings should NOT be exported to command substitutions in the arguments.
    // e.g., `FOO=foo readonly v=$(printenv.py FOO)` - the $(printenv.py FOO) should NOT see FOO.
    // This is because assignment builtins don't actually run as external commands that receive
    // an exported environment - they process their arguments in the current shell context.
    const isLiteralAssignmentBuiltinForExport =
      node.name &&
      isWordLiteralMatch(node.name, [
        "local",
        "declare",
        "typeset",
        "export",
        "readonly",
      ]);
    const tempExportedVars = Array.from(tempAssignments.keys());
    if (tempExportedVars.length > 0 && !isLiteralAssignmentBuiltinForExport) {
      this.ctx.state.tempExportedVars =
        this.ctx.state.tempExportedVars || new Set();
      for (const name of tempExportedVars) {
        this.ctx.state.tempExportedVars.add(name);
      }
    }

    let commandName = await expandWord(this.ctx, node.name);

    const args: string[] = [];
    const quotedArgs: boolean[] = [];
    const appendArgument = (value: string, quoted: boolean): void => {
      if (args.length >= this.ctx.limits.maxArrayElements) {
        throw new ExecutionLimitError(
          `expanded argument element limit exceeded (${this.ctx.limits.maxArrayElements})`,
          "array_elements",
        );
      }
      args.push(value);
      quotedArgs.push(quoted);
    };

    // Handle local/declare/export/readonly arguments specially:
    // - For array assignments like `local a=(1 "2 3")`, preserve quote structure
    // - For scalar assignments like `local foo=$bar`, DON'T glob expand the value
    // This matches bash behavior where assignment values aren't subject to word splitting/globbing
    //
    // IMPORTANT: This special handling only applies when the command is a LITERAL keyword,
    // not when it's determined via variable expansion. For example:
    // - `export var=$x` -> no word splitting (literal export keyword)
    // - `e=export; $e var=$x` -> word splitting DOES occur (export via variable)
    //
    // This is because bash determines at parse time whether the command is an assignment builtin.
    const isLiteralAssignmentBuiltin =
      isWordLiteralMatch(node.name, [
        "local",
        "declare",
        "typeset",
        "export",
        "readonly",
      ]) &&
      (commandName === "local" ||
        commandName === "declare" ||
        commandName === "typeset" ||
        commandName === "export" ||
        commandName === "readonly");

    if (isLiteralAssignmentBuiltin) {
      for (const arg of node.args) {
        const arrayAssignResult = await expandLocalArrayAssignmentHelper(
          this.ctx,
          arg,
        );
        if (arrayAssignResult) {
          appendArgument(arrayAssignResult, true);
        } else {
          // Check if this looks like a scalar assignment (name=value)
          // For assignments, we should NOT glob-expand the value part
          const scalarAssignResult = await expandScalarAssignmentArgHelper(
            this.ctx,
            arg,
          );
          if (scalarAssignResult !== null) {
            appendArgument(scalarAssignResult, true);
          } else {
            // Not an assignment - use normal glob expansion
            const expanded = await expandWordWithGlob(this.ctx, arg);
            for (const value of expanded.values) {
              appendArgument(value, expanded.quoted);
            }
          }
        }
      }
    } else {
      // Expand args even if command name is empty (they may have side effects)
      for (const arg of node.args) {
        const expanded = await expandWordWithGlob(this.ctx, arg);
        for (const value of expanded.values) {
          appendArgument(value, expanded.quoted);
        }
      }
    }

    const commandIsOnlyExpansions = node.name.parts.every(
      (part) =>
        part.type === "CommandSubstitution" ||
        part.type === "ParameterExpansion" ||
        part.type === "ArithmeticExpansion",
    );
    if (!commandName && commandIsOnlyExpansions && args.length > 0) {
      commandName = args.shift() as string;
      quotedArgs.shift();
    }

    const transaction = createRedirectionTransaction(
      this.ctx,
      node.redirections,
      commandName === "exec"
        ? EXEC_REDIRECTION_POLICY
        : SIMPLE_REDIRECTION_POLICY,
    );
    onTransaction(transaction);
    const preparedRedirections = await transaction.prepare(stdin);
    if (preparedRedirections.error) {
      restoreTempAssignments();
      if (!preparedRedirections.errorCause) {
        transaction.finish();
        return preparedRedirections.error;
      }
      return preparedRedirectionError(preparedRedirections);
    }
    const stdinSourceFd = preparedRedirections.stdinSourceFd;
    // Two things a command can be told about fd 0. It owns the descriptor when
    // a redirection gave it one here or the pipeline it sits in did, which
    // decides whether eval, a function, or `command` read their own stream or
    // the enclosing one; `0<&-` counts, since a closed fd 0 is still not the
    // shell's. It is connected when something is on the other end: a
    // redirection or a pipe that this command carries, or, for an fd 0 no
    // redirection touched (`<&0` included), whatever the command inherited:
    // an owned stream from the caller, bytes, or the enclosing scope's stream,
    // each of which can itself be a closed fd 0 carried down from a `0<&-`
    // higher up. A closed fd 0 is connected to nothing.
    const stdinRedirected =
      stdinOwned || preparedRedirections.stdin !== undefined;
    const fd0 = preparedRedirections.stdinEntry;
    const stdinConnected =
      fd0 === undefined || (fd0.kind === "dup-in" && fd0.sourceFd === 0)
        ? stdinOwned
          ? !stdinClosed || stdin !== ""
          : stdin !== "" ||
            (this.ctx.state.groupStdin !== undefined &&
              !this.ctx.state.groupStdinClosed)
        : fd0.kind !== "closed";
    // An external command counts only a pipeline or this command's own fd-0
    // replacement as direct input and otherwise falls back to the enclosing
    // stdin. That fallback still differs from bash after an empty persistent
    // `exec <` (bash: EOF).
    const directStdinProvided =
      stdinOwned || preparedRedirections.stdinReplaced;
    if (preparedRedirections.stdin !== undefined) {
      stdin = preparedRedirections.stdin;
    }

    // Handle empty command name specially
    // If the command word contains ONLY command substitutions/expansions and expands
    // to empty, word-splitting removes the empty result. If there are args, the first
    // arg becomes the command name. This matches bash behavior:
    // - x=''; $x is a no-op (empty, no args)
    // - x=''; $x Y runs command Y (empty command name, Y becomes command)
    // - `true` X runs command X (since `true` outputs nothing)
    // However, a literal empty string (like '') is "command not found".
    if (!commandName) {
      if (commandIsOnlyExpansions) {
        // No args - treat as a no-op that reports the status of a command
        // substitution in the word (`$(exit 42)` is 42) and 0 otherwise.
        transaction.finish();
        return result(
          "",
          "",
          nullCommandExitStatus(this.ctx.state, node.redirections),
        );
      }
      // Literal empty command name - command not found
      transaction.finish();
      return failure("bash: : command not found\n", 127);
    }

    // Special handling for 'exec' with only redirections (no command to run)
    // In this case, the redirections apply persistently to the shell
    if (commandName === "exec" && (args.length === 0 || args[0] === "--")) {
      // In bash, "exec" with only redirections does NOT persist prefix assignments
      // This is the "special case of the special case" - unlike other special builtins
      // (like ":"), exec without a command restores temp assignments
      for (const [name, value] of tempAssignments) {
        if (value === undefined) this.ctx.state.env.delete(name);
        else this.ctx.state.env.set(name, value);
      }
      // Clear temp exported vars
      if (this.ctx.state.tempExportedVars) {
        for (const name of tempAssignments.keys()) {
          this.ctx.state.tempExportedVars.delete(name);
        }
      }
      transaction.finish();
      return OK;
    }

    // Append extra args injected via exec({ args }) and consume them
    if (this.ctx.state.extraArgs) {
      const extraArgs = this.ctx.state.extraArgs;
      this.ctx.state.extraArgs = undefined;
      for (const extraArg of extraArgs) appendArgument(extraArg, true);
    }

    // Generate xtrace output before running the command
    const xtraceOutput = await traceSimpleCommand(this.ctx, commandName, args);

    // Push tempEnvBindings onto the stack so unset can see them
    // This allows `unset v` to reveal the underlying global value when
    // v was set by a prefix assignment like `v=tempenv cmd`
    if (tempAssignments.size > 0) {
      this.ctx.state.tempEnvBindings = this.ctx.state.tempEnvBindings || [];
      this.ctx.state.tempEnvBindings.push(new Map(tempAssignments));
    }

    let cmdResult: ExecResult;
    let controlFlowError: BreakError | ContinueError | null = null;

    try {
      cmdResult = await this.runCommand(
        commandName,
        args,
        quotedArgs,
        stdin,
        false,
        false,
        stdinSourceFd,
        stdinRedirected,
        stdinConnected,
        directStdinProvided,
        preparedRedirections.stdinUnavailable,
      );
    } catch (error) {
      rethrowFatalExecutionError(error);
      // For break/continue, we still need to apply redirections before propagating
      // This handles cases like "break > file" where the file should be created
      if (error instanceof BreakError || error instanceof ContinueError) {
        controlFlowError = error;
        cmdResult = OK; // break/continue have exit status 0
      } else {
        throw error;
      }
    }

    // Commands without stdin access leave descriptor input untouched. `read`
    // advances its source exactly in consumeInput.
    if (stdinSourceFd >= 0 && commandName !== "read") {
      advanceFd(this.ctx, stdinSourceFd, cmdResult.internalStdinConsumed ?? 0);
    }

    // Prepend xtrace output and any assignment warnings to stderr
    const stderrPrefix = xtraceAssignmentOutput + xtraceOutput;
    if (stderrPrefix) {
      cmdResult = {
        ...cmdResult,
        stderr: stderrPrefix + cmdResult.stderr,
      };
    }

    // Descriptors opened by number stay visible while output is delivered
    // (`echo hi 4> log >&4`), then go away with the command.
    cmdResult = await applyRedirections(
      this.ctx,
      cmdResult,
      node.redirections.length > 0,
      preparedRedirections.outputRoutes,
      cmdResult.internalProducerCommand ?? commandName,
      cmdResult.internalProducerOmitsShellPrefix,
    );
    transaction.finish();

    // If we caught a break/continue error, re-throw it after applying redirections
    if (controlFlowError) {
      throw controlFlowError;
    }

    // Update $_ to the last argument of this command (after expansion)
    // If no arguments, $_ is set to the command name
    // Special case: for declare/local/typeset with array assignments like "a=(1 2)",
    // bash sets $_ to just the variable name "a", not the full "a=(1 2)"
    if (args.length > 0) {
      let lastArg = args[args.length - 1];
      if (
        (commandName === "declare" ||
          commandName === "local" ||
          commandName === "typeset") &&
        /^[a-zA-Z_][a-zA-Z0-9_]*=\(/.test(lastArg)
      ) {
        // Extract just the variable name from array assignment
        const match = lastArg.match(/^([a-zA-Z_][a-zA-Z0-9_]*)=\(/);
        if (match) {
          lastArg = match[1];
        }
      }
      this.ctx.state.lastArg = lastArg;
    } else {
      this.ctx.state.lastArg = commandName;
    }

    // In POSIX mode, prefix assignments persist after special builtins
    // e.g., `foo=bar :` leaves foo=bar in the environment
    // Exception: `unset` and `eval` - bash doesn't apply POSIX temp binding persistence
    // for these builtins when they modify the same variable as the temp binding
    // In non-POSIX mode (bash default), temp assignments are always restored
    const isPosixSpecialWithPersistence =
      isPosixSpecialBuiltin(commandName) &&
      commandName !== "unset" &&
      commandName !== "eval";
    const shouldRestoreTempAssignments =
      !this.ctx.state.options.posix || !isPosixSpecialWithPersistence;

    if (shouldRestoreTempAssignments) {
      for (const [name, value] of tempAssignments) {
        // Skip restoration if this variable was a local that was fully unset
        // This implements bash's behavior where unsetting all local cells
        // prevents the tempenv from being restored
        if (this.ctx.state.fullyUnsetLocals?.has(name)) {
          continue;
        }
        if (value === undefined) this.ctx.state.env.delete(name);
        else this.ctx.state.env.set(name, value);
      }
    }

    // Clear temp exported vars after command execution
    if (this.ctx.state.tempExportedVars) {
      for (const name of tempAssignments.keys()) {
        this.ctx.state.tempExportedVars.delete(name);
      }
    }

    // Pop tempEnvBindings from the stack
    if (tempAssignments.size > 0 && this.ctx.state.tempEnvBindings) {
      this.ctx.state.tempEnvBindings.pop();
    }

    // Include any stderr from expansion errors
    if (this.ctx.state.expansionStderr) {
      cmdResult = {
        ...cmdResult,
        stderr: this.ctx.state.expansionStderr + cmdResult.stderr,
      };
      this.ctx.state.expansionStderr = "";
    }

    return cmdResult;
  }

  private async runCommand(
    commandName: string,
    args: string[],
    quotedArgs: boolean[],
    stdin: string,
    skipFunctions = false,
    useDefaultPath = false,
    stdinSourceFd = -1,
    stdinRedirected = false,
    stdinConnected = false,
    stdinProvided = false,
    stdinUnavailable = false,
  ): Promise<ExecResult> {
    const dispatchCtx: BuiltinDispatchContext = {
      ctx: this.ctx,
      runCommand: (name, a, qa, s, sf, udp, ssf, sr, sc, sp, su) =>
        this.runCommand(name, a, qa, s, sf, udp, ssf, sr, sc, sp, su),
      buildExportedEnv: () => this.buildExportedEnv(),
      executeUserScript: (path, a, s, so, sc) =>
        this.executeUserScript(path, a, s, so, sc),
    };

    // Try builtin dispatch first
    const builtinResult = await dispatchBuiltin(
      dispatchCtx,
      commandName,
      args,
      quotedArgs,
      stdin,
      skipFunctions,
      useDefaultPath,
      stdinSourceFd,
      stdinRedirected,
      stdinConnected,
      stdinProvided,
      stdinUnavailable,
    );

    if (builtinResult !== null)
      return builtinResult.internalProducerCommand === undefined
        ? { ...builtinResult, internalProducerCommand: commandName }
        : builtinResult;

    // Handle external command
    const externalResult = await executeExternalCommand(
      dispatchCtx,
      commandName,
      args,
      stdin,
      useDefaultPath,
      stdinRedirected,
      stdinConnected,
      stdinProvided,
      stdinUnavailable,
    );
    return { ...externalResult, internalProducerCommand: commandName };
  }

  // Alias expansion state
  private aliasExpansionStack: Set<string> = new Set();

  private expandAlias(node: SimpleCommandNode): SimpleCommandNode {
    return expandAliasHelper(
      { env: this.ctx.state.env, limits: this.ctx.limits },
      node,
      this.aliasExpansionStack,
    );
  }

  async findCommandInPath(commandName: string): Promise<string[]> {
    return findCommandInPathHelper(this.ctx, commandName);
  }

  private async executeSubshell(
    node: SubshellNode,
    stdin = "",
    stdinOwned = false,
    stdinClosed = false,
  ): Promise<ExecResult> {
    return executeSubshellHelper(
      this.ctx,
      node,
      stdin,
      (stmt) => this.executeStatement(stmt),
      stdinOwned,
      stdinClosed,
    );
  }

  private async executeGroup(
    node: GroupNode,
    stdin = "",
    stdinOwned = false,
    stdinClosed = false,
  ): Promise<ExecResult> {
    return executeGroupHelper(
      this.ctx,
      node,
      stdin,
      (stmt) => this.executeStatement(stmt),
      stdinOwned,
      stdinClosed,
    );
  }

  private async executeArithmeticCommand(
    node: ArithmeticCommandNode,
  ): Promise<ExecResult> {
    // Update currentLine for $LINENO
    if (node.line !== undefined) {
      this.ctx.state.currentLine = node.line;
    }

    return withPreparedRedirections(
      this.ctx,
      node.redirections,
      "",
      async () => {
        try {
          const arithResult = await evaluateArithmetic(
            this.ctx,
            node.expression.expression,
          );
          let bodyResult = testResult(arithResult !== 0);
          if (this.ctx.state.expansionStderr) {
            bodyResult = {
              ...bodyResult,
              stderr: this.ctx.state.expansionStderr + bodyResult.stderr,
            };
            this.ctx.state.expansionStderr = "";
          }
          return bodyResult;
        } catch (error) {
          rethrowFatalExecutionError(error);
          if (error instanceof ControlFlowError) {
            throw error;
          }
          return failure(
            `bash: arithmetic expression: ${(error as Error).message}\n`,
          );
        }
      },
    );
  }

  private async executeConditionalCommand(
    node: ConditionalCommandNode,
  ): Promise<ExecResult> {
    // Update currentLine for error messages
    if (node.line !== undefined) {
      this.ctx.state.currentLine = node.line;
    }

    return withPreparedRedirections(
      this.ctx,
      node.redirections,
      "",
      async () => {
        try {
          const condResult = await evaluateConditional(
            this.ctx,
            node.expression,
          );
          let bodyResult = testResult(condResult);
          if (this.ctx.state.expansionStderr) {
            bodyResult = {
              ...bodyResult,
              stderr: this.ctx.state.expansionStderr + bodyResult.stderr,
            };
            this.ctx.state.expansionStderr = "";
          }
          return bodyResult;
        } catch (error) {
          rethrowFatalExecutionError(error);
          if (error instanceof ControlFlowError) {
            throw error;
          }
          const exitCode = error instanceof ArithmeticError ? 1 : 2;
          return failure(
            `bash: conditional expression: ${(error as Error).message}\n`,
            exitCode,
          );
        }
      },
    );
  }
}
