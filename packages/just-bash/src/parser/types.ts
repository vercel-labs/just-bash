/**
 * Parser Types and Constants
 *
 * Shared types, interfaces, and constants used across parser modules.
 */

import { type LexerError, type Token, TokenType } from "./lexer.js";

// Parser limits to prevent hangs and resource exhaustion
export const MAX_INPUT_SIZE = 1_000_000; // 1MB max input
export const MAX_TOKENS = 100_000; // Max tokens to parse
const MAX_PARSE_ITERATIONS = 1_000_000; // Max iterations in parsing loops
export const MAX_REPORTED_TOKEN_LENGTH = 200; // Max characters of a token quoted in an error
export const MAX_PARSER_DEPTH = 200; // Max recursion depth for nested constructs

export enum WordParseContext {
  Default = 0,
  Assignment = 1 << 0,
  NoBraceExpansion = 1 << 1,
  Regex = 1 << 2,
}

// Pre-computed Sets for fast redirection token lookup (avoids array allocation per call)
export const REDIRECTION_TOKENS: Set<TokenType> = new Set([
  TokenType.LESS,
  TokenType.GREAT,
  TokenType.DLESS,
  TokenType.DGREAT,
  TokenType.LESSAND,
  TokenType.GREATAND,
  TokenType.LESSGREAT,
  TokenType.DLESSDASH,
  TokenType.CLOBBER,
  TokenType.TLESS,
  TokenType.AND_GREAT,
  TokenType.AND_DGREAT,
]);

export const REDIRECTION_AFTER_NUMBER: Set<TokenType> = new Set([
  TokenType.LESS,
  TokenType.GREAT,
  TokenType.DLESS,
  TokenType.DGREAT,
  TokenType.LESSAND,
  TokenType.GREATAND,
  TokenType.LESSGREAT,
  TokenType.DLESSDASH,
  TokenType.CLOBBER,
  TokenType.TLESS,
]);

// Redirect operators that can follow {varname} (FD variable syntax)
export const REDIRECTION_AFTER_FD_VARIABLE: Set<TokenType> = new Set([
  TokenType.LESS,
  TokenType.GREAT,
  TokenType.DLESS,
  TokenType.DGREAT,
  TokenType.LESSAND,
  TokenType.GREATAND,
  TokenType.LESSGREAT,
  TokenType.DLESSDASH,
  TokenType.CLOBBER,
  TokenType.TLESS,
  TokenType.AND_GREAT,
  TokenType.AND_DGREAT,
]);

export interface ParseError {
  message: string;
  line: number;
  column: number;
  token?: Token;
}

export class ParseException extends Error {
  /** The message without its position. */
  readonly reason: string;

  constructor(
    message: string,
    public line: number,
    public column: number,
    public token: Token | undefined = undefined,
  ) {
    super(`Parse error at ${line}:${column}: ${message}`);
    this.name = "ParseException";
    this.reason = message;
  }
}

/** Whether a script failed to parse, in the lexer or in the parser. */
export function isSyntaxError(
  error: unknown,
): error is ParseException | LexerError {
  const name = (error as Error | undefined)?.name;
  return name === "ParseException" || name === "LexerError";
}

/**
 * A syntax error worded as bash words one after the script's name:
 * `line N: syntax error ...`. Bash reports it as `NAME: line N: ...`, NAME
 * being `bash: -c` for a command string, a script's path, or `bash` for a
 * script read from stdin.
 */
export function describeSyntaxError(
  error: ParseException | LexerError,
): string {
  // A lexer error's message already starts with its line.
  if (!("reason" in error)) return error.message;
  const reason = error.reason ?? error.message;
  const message = reason.startsWith("syntax error")
    ? reason
    : `syntax error: ${reason}`;
  return `line ${error.line}: ${message}`;
}

/** Mutable limits shared by every parser created for one top-level source. */
export class ParseBudget {
  private iterations = 0;
  private tokens = 0;
  private depth = 0;

  reset(): void {
    this.iterations = 0;
    this.tokens = 0;
    this.depth = 0;
  }

  chargeIteration(line: number, column: number): void {
    this.iterations++;
    if (this.iterations > MAX_PARSE_ITERATIONS) {
      throw new ParseException(
        "Maximum parse iterations exceeded (possible infinite loop)",
        line,
        column,
      );
    }
  }

  chargeTokens(count: number, line = 1, column = 1): void {
    this.tokens += count;
    if (this.tokens > MAX_TOKENS) {
      throw new ParseException(
        `Too many tokens: cumulative count exceeds limit of ${MAX_TOKENS}`,
        line,
        column,
      );
    }
  }

  enter(line: number, column: number): () => void {
    this.depth++;
    if (this.depth > MAX_PARSER_DEPTH) {
      this.depth--;
      throw new ParseException(
        `Maximum parser nesting depth exceeded (${MAX_PARSER_DEPTH})`,
        line,
        column,
      );
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.depth--;
    };
  }
}
