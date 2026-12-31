/**
 * Recursive Descent Parser for Bash Scripts
 *
 * This parser consumes tokens from the lexer and produces an AST.
 * It follows the bash grammar structure for correctness.
 *
 * Grammar (simplified):
 *   script       ::= statement*
 *   statement    ::= pipeline ((&&|'||') pipeline)*  [&]
 *   pipeline     ::= [!] command (| command)*
 *   command      ::= simple_command | compound_command | function_def
 *   simple_cmd   ::= (assignment)* [word] (word)* (redirection)*
 *   compound_cmd ::= if | for | while | until | case | subshell | group | (( | [[
 */

import {
  type ArithmeticCommandNode,
  type ArithmeticExpansionPart,
  type ArithmeticExpressionNode,
  AST,
  type CommandNode,
  type CommandSubstitutionPart,
  type CompoundCommandNode,
  type ConditionalCommandNode,
  type FunctionDefNode,
  type PipelineNode,
  type ProcessSubstitutionPart,
  type RedirectionNode,
  type ScriptNode,
  type StatementNode,
  type SubshellNode,
  type WordNode,
  type WordPart,
} from "../ast/types.js";
import * as ArithParser from "./arithmetic-parser.js";
import * as CmdParser from "./command-parser.js";
import * as CompoundParser from "./compound-parser.js";
import * as CondParser from "./conditional-parser.js";
import * as ExpParser from "./expansion-parser.js";
import {
  isReservedWordToken,
  Lexer,
  type LexerOptions,
  type Token,
  TokenType,
} from "./lexer.js";
import {
  isDollarDparenSubshell as isDollarDparenSubshellHelper,
  parseBacktickSubstitutionFromString,
  parseCommandSubstitutionFromString,
  parseProcessSubstitutionFromString as parseProcessSubstitutionFromStringHelper,
} from "./parser-substitution.js";
import {
  MAX_INPUT_SIZE,
  MAX_REPORTED_TOKEN_LENGTH,
  MAX_TOKENS,
  ParseBudget,
  ParseException,
  WordParseContext,
} from "./types.js";

export type { ParseError } from "./types.js";
// Re-export for backwards compatibility
export { ParseException } from "./types.js";

// Process bodies own a dense logical line sequence: leading/blank lines do not
// advance LINENO, while each later command-bearing line advances it once.
type ProcessLineState = {
  currentPhysicalLine?: number;
  currentLogicalLine: number;
};

/**
 * Parser class - transforms tokens into AST
 */
export class Parser {
  private tokens: Token[] = [];
  private pos = 0;
  private pendingHeredocs: {
    redirect: RedirectionNode;
    delimiter: string;
    stripTabs: boolean;
    quoted: boolean;
  }[] = [];
  private readonly parseBudget: ParseBudget;
  private readonly ownsParseBudget: boolean;
  private _input = "";
  private processLineState: ProcessLineState | undefined;

  constructor(parseBudget?: ParseBudget) {
    this.parseBudget = parseBudget ?? new ParseBudget();
    this.ownsParseBudget = parseBudget === undefined;
  }

  /**
   * Get the raw input string being parsed.
   * Used by conditional-parser for extracting exact whitespace in regex patterns.
   */
  getInput(): string {
    return this._input;
  }

  /**
   * Check parse iteration limit to prevent infinite loops
   */
  checkIterationLimit(): void {
    const token = this.current();
    this.parseBudget.chargeIteration(token?.line ?? 1, token?.column ?? 1);
  }

  /**
   * Increment parse depth and check limit to prevent stack overflow
   * from deeply nested constructs. Returns a function to decrement depth.
   */
  enterDepth(): () => void {
    const token = this.current();
    return this.parseBudget.enter(token?.line ?? 1, token?.column ?? 1);
  }

  withDepth<T>(callback: () => T): T {
    const exitDepth = this.enterDepth();
    try {
      return callback();
    } finally {
      exitDepth();
    }
  }

  /**
   * Parse a bash script string
   */
  parse(input: string, options?: LexerOptions): ScriptNode {
    if (this.ownsParseBudget) this.parseBudget.reset();
    const exitDepth = this.ownsParseBudget ? undefined : this.enterDepth();
    try {
      // Check input size limit
      if (input.length > MAX_INPUT_SIZE) {
        throw new ParseException(
          `Input too large: ${input.length} bytes exceeds limit of ${MAX_INPUT_SIZE}`,
          1,
          1,
        );
      }

      this._input = input;
      this.processLineState = undefined;
      const lexer = new Lexer(input, options);
      this.tokens = lexer.tokenize();

      // Check token count limit
      if (this.tokens.length > MAX_TOKENS) {
        throw new ParseException(
          `Too many tokens: ${this.tokens.length} exceeds limit of ${MAX_TOKENS}`,
          1,
          1,
        );
      }

      this.pos = 0;
      this.pendingHeredocs = [];
      this.parseBudget.chargeTokens(this.tokens.length);
      return this.parseScript();
    } finally {
      exitDepth?.();
    }
  }

  /**
   * Parse from pre-tokenized input
   */
  parseTokens(tokens: Token[]): ScriptNode {
    if (this.ownsParseBudget) this.parseBudget.reset();
    const exitDepth = this.ownsParseBudget ? undefined : this.enterDepth();
    try {
      this.tokens = tokens;
      this.pos = 0;
      this.pendingHeredocs = [];
      this.processLineState = undefined;
      this.parseBudget.chargeTokens(tokens.length);
      return this.parseScript();
    } finally {
      exitDepth?.();
    }
  }

  // ===========================================================================
  // HELPER METHODS
  // ===========================================================================

  current(): Token {
    return this.tokens[this.pos] || this.tokens[this.tokens.length - 1];
  }

  peek(offset = 0): Token {
    return (
      this.tokens[this.pos + offset] || this.tokens[this.tokens.length - 1]
    );
  }

  advance(): Token {
    const token = this.current();
    if (this.pos < this.tokens.length - 1) {
      this.pos++;
    }
    return token;
  }

  getPos(): number {
    return this.pos;
  }

  getSourceLine(token: Token = this.current()): number {
    const processLineState = this.processLineState;
    if (!processLineState) return token.line;

    if (processLineState.currentPhysicalLine === undefined) {
      processLineState.currentPhysicalLine = token.line;
    } else if (token.line > processLineState.currentPhysicalLine) {
      processLineState.currentPhysicalLine = token.line;
      processLineState.currentLogicalLine += 1;
    }
    return processLineState.currentLogicalLine;
  }

  /**
   * Check if current token matches any of the given types.
   * Optimized to avoid array allocation for common cases (1-4 args).
   */
  check(
    t1: TokenType,
    t2?: TokenType,
    t3?: TokenType,
    t4?: TokenType,
    ...rest: TokenType[]
  ): boolean {
    const type = this.tokens[this.pos]?.type;
    if (type === t1) return true;
    if (t2 !== undefined && type === t2) return true;
    if (t3 !== undefined && type === t3) return true;
    if (t4 !== undefined && type === t4) return true;
    if (rest.length > 0) return rest.includes(type);
    return false;
  }

  expect(type: TokenType, message?: string): Token {
    if (this.check(type)) {
      return this.advance();
    }
    if (message) {
      this.error(message);
    }
    this.unexpected();
  }

  /** Fail at the current token, worded as bash words it. */
  unexpected(): never {
    const token = this.current();
    if (token.type === TokenType.EOF) {
      this.error("syntax error: unexpected end of file");
    }
    let word = token.type === TokenType.NEWLINE ? "newline" : token.value;
    // The error is reported without being charged against maxOutputSize.
    if (word.length > MAX_REPORTED_TOKEN_LENGTH) {
      word = `${word.slice(0, MAX_REPORTED_TOKEN_LENGTH)}...`;
    }
    this.error(`syntax error near unexpected token \`${word}'`);
  }

  error(message: string): never {
    const token = this.current();
    throw new ParseException(message, token.line, token.column, token);
  }

  skipNewlines(): void {
    while (this.check(TokenType.NEWLINE, TokenType.COMMENT)) {
      if (this.check(TokenType.NEWLINE)) {
        this.advance();
        // Process pending here-documents after newline
        this.processHeredocs();
      } else {
        this.advance();
      }
    }
  }

  skipSeparators(includeCaseTerminators = true): void {
    while (true) {
      if (this.check(TokenType.NEWLINE)) {
        this.advance();
        this.processHeredocs();
        continue;
      }
      if (this.check(TokenType.SEMICOLON, TokenType.COMMENT)) {
        this.advance();
        continue;
      }
      // Only skip case terminators (;;, ;&, ;;&) when explicitly allowed
      // This prevents breaking case statement parsing
      if (
        includeCaseTerminators &&
        this.check(TokenType.DSEMI, TokenType.SEMI_AND, TokenType.SEMI_SEMI_AND)
      ) {
        this.advance();
        continue;
      }
      break;
    }
  }

  addPendingHeredoc(
    redirect: RedirectionNode,
    delimiter: string,
    stripTabs: boolean,
    quoted: boolean,
  ): void {
    this.pendingHeredocs.push({ redirect, delimiter, stripTabs, quoted });
  }

  private processHeredocs(): void {
    // Process pending here-documents
    for (const heredoc of this.pendingHeredocs) {
      if (this.check(TokenType.HEREDOC_CONTENT)) {
        const content = this.advance();
        let contentWord: WordNode;

        if (heredoc.quoted) {
          // Quoted delimiter - no expansion, store as literal
          contentWord = AST.word([AST.literal(content.value)]);
        } else {
          // Unquoted delimiter - parse for variable expansions
          // Use hereDoc=true for proper escape handling (\" is not an escape in here-docs)
          contentWord = this.parseWordFromString(
            content.value,
            false,
            false,
            false,
            true,
          );
        }

        heredoc.redirect.target = AST.hereDoc(
          heredoc.delimiter,
          contentWord,
          heredoc.stripTabs,
          heredoc.quoted,
          content.heredocTerminated ?? false,
        );
      }
    }
    this.pendingHeredocs = [];
  }

  isStatementEnd(): boolean {
    return this.check(
      TokenType.EOF,
      TokenType.NEWLINE,
      TokenType.SEMICOLON,
      TokenType.AMP,
      TokenType.AND_AND,
      TokenType.OR_OR,
      TokenType.RPAREN,
      TokenType.RBRACE,
      TokenType.DSEMI,
      TokenType.SEMI_AND,
      TokenType.SEMI_SEMI_AND,
    );
  }

  private isCommandStart(): boolean {
    const t = this.current().type;
    return (
      this.isWord() ||
      t === TokenType.ASSIGNMENT_WORD ||
      t === TokenType.FD_VARIABLE ||
      t === TokenType.LPAREN ||
      t === TokenType.LBRACE ||
      t === TokenType.DPAREN_START ||
      t === TokenType.DBRACK_START ||
      // POSIX allows simple_command to start with io_redirect.
      CmdParser.isRedirection(this)
    );
  }

  // ===========================================================================
  // SCRIPT PARSING
  // ===========================================================================

  private parseScript(): ScriptNode {
    const statements: StatementNode[] = [];
    const maxIterations = 10000;
    let iterations = 0;

    this.skipNewlines();

    while (!this.check(TokenType.EOF)) {
      iterations++;
      if (iterations > maxIterations) {
        this.error(`Parser stuck: too many iterations (>${maxIterations})`);
      }

      // Check for unexpected tokens at statement start
      // Returns a deferred error statement if the error should be deferred to execution time
      const deferredErrorStmt = this.checkUnexpectedToken();
      if (deferredErrorStmt) {
        statements.push(deferredErrorStmt);
        this.skipSeparators(false);
        continue;
      }

      const posBefore = this.pos;
      const stmt = this.parseStatement();
      if (stmt) {
        statements.push(stmt);
      }
      if (this.check(TokenType.HEREDOC_CONTENT)) {
        this.processHeredocs();
      }
      // Don't skip case terminators (;;, ;&, ;;&) at script level - they're syntax errors
      this.skipSeparators(false);

      // Check for case terminators at script level - these are syntax errors
      if (
        this.check(TokenType.DSEMI, TokenType.SEMI_AND, TokenType.SEMI_SEMI_AND)
      ) {
        this.error(
          `syntax error near unexpected token \`${this.current().value}'`,
        );
      }

      // A command-start token must either parse or fail, never be discarded.
      if (this.pos === posBefore && !this.check(TokenType.EOF)) {
        this.error(
          `syntax error near unexpected token \`${this.current().value}'`,
        );
      }
    }

    return AST.script(statements);
  }

  /**
   * Check for unexpected tokens that can't appear at statement start.
   * Returns a deferred error statement for tokens that should cause errors
   * at execution time rather than parse time (to match bash's incremental behavior).
   */
  private checkUnexpectedToken(): StatementNode | null {
    const t = this.current().type;
    const v = this.current().value;

    if (this.currentTokenJoinsProcessSubstitution()) return null;

    // Check for unexpected reserved words that can only appear inside specific constructs
    if (
      t === TokenType.DO ||
      t === TokenType.DONE ||
      t === TokenType.THEN ||
      t === TokenType.ELSE ||
      t === TokenType.ELIF ||
      t === TokenType.FI ||
      t === TokenType.ESAC
    ) {
      this.error(`syntax error near unexpected token \`${v}'`);
    }

    // Check for unexpected closing braces/parens
    // These create deferred errors that trigger at execution time, to match
    // bash's incremental parsing behavior. Example:
    //   set -o errexit
    //   {ls;     # This is a command "{ls" that fails (not brace group)
    //   }        # This would be a syntax error, but errexit exits first
    if (t === TokenType.RBRACE || t === TokenType.RPAREN) {
      const errorMsg = `syntax error near unexpected token \`${v}'`;
      this.advance(); // Consume the token
      // Create an empty statement with a deferred error
      return AST.statement(
        [AST.pipeline([AST.simpleCommand(null, [], [], [])])],
        [],
        false,
        { message: errorMsg, token: v },
      );
    }

    // Check for case terminators at statement start
    if (
      t === TokenType.DSEMI ||
      t === TokenType.SEMI_AND ||
      t === TokenType.SEMI_SEMI_AND
    ) {
      this.error(`syntax error near unexpected token \`${v}'`);
    }

    // Check for bare semicolon (with nothing before it)
    if (t === TokenType.SEMICOLON) {
      this.error(`syntax error near unexpected token \`${v}'`);
    }

    // Check for pipe at statement start (e.g., newline followed by |)
    // This is a syntax error: "| cmd" with nothing before it
    if (
      t === TokenType.AMP ||
      t === TokenType.AND_AND ||
      t === TokenType.OR_OR ||
      t === TokenType.PIPE ||
      t === TokenType.PIPE_AMP
    ) {
      this.error(`syntax error near unexpected token \`${v}'`);
    }

    return null;
  }

  // ===========================================================================
  // STATEMENT PARSING
  // ===========================================================================

  parseStatement(): StatementNode | null {
    this.skipNewlines();

    if (!this.isCommandStart()) {
      return null;
    }

    // Record the start position for verbose mode source text
    const startOffset = this.current().start;

    const pipelines: PipelineNode[] = [];
    const operators: ("&&" | "||" | ";")[] = [];
    let background = false;

    // Parse first pipeline
    const firstPipeline = this.parsePipeline();
    pipelines.push(firstPipeline);

    // Parse additional pipelines connected by && or ||
    while (this.check(TokenType.AND_AND, TokenType.OR_OR)) {
      const op = this.advance();
      operators.push(op.type === TokenType.AND_AND ? "&&" : "||");
      this.skipNewlines();
      const nextPipeline = this.parsePipeline();
      pipelines.push(nextPipeline);
    }

    // Check for background execution
    if (this.check(TokenType.AMP)) {
      this.advance();
      background = true;
    }

    // Extract source text for verbose mode (set -v)
    // Get the end position from the last consumed token
    const endOffset =
      this.pos > 0 ? this.tokens[this.pos - 1].end : startOffset;
    const sourceText = this._input.slice(startOffset, endOffset);

    return AST.statement(
      pipelines,
      operators,
      background,
      undefined,
      sourceText,
    );
  }

  // ===========================================================================
  // PIPELINE PARSING
  // ===========================================================================

  private parseTimePrefix(): boolean | undefined {
    if (
      !this.check(TokenType.TIME) ||
      this.currentTokenJoinsProcessSubstitution()
    ) {
      return undefined;
    }

    this.advance();
    let timePosix = false;
    if (
      this.check(TokenType.WORD, TokenType.NAME) &&
      this.current().value === "-p"
    ) {
      this.advance();
      timePosix = true;
    }
    return timePosix;
  }

  private parsePipeline(): PipelineNode {
    let timed = false;
    let timePosix = false;
    let negationCount = 0;
    while (
      this.check(TokenType.BANG) &&
      !this.currentTokenJoinsProcessSubstitution()
    ) {
      this.advance();
      negationCount++;
    }
    // A leading `!` makes `time` the command word rather than a timing prefix.
    if (negationCount === 0) {
      const parsedTimePosix = this.parseTimePrefix();
      if (parsedTimePosix !== undefined) {
        timed = true;
        timePosix = parsedTimePosix;
        while (
          this.check(TokenType.BANG) &&
          !this.currentTokenJoinsProcessSubstitution()
        ) {
          this.advance();
          negationCount++;
        }
      }
    }
    const negated = negationCount % 2 === 1;

    const commands: CommandNode[] = [];
    const pipeStderr: boolean[] = [];

    // Parse first command
    const firstCmd = this.parseCommand();
    commands.push(firstCmd);

    // Parse additional commands in pipeline
    while (this.check(TokenType.PIPE, TokenType.PIPE_AMP)) {
      const pipeToken = this.advance();
      this.skipNewlines();

      // Track whether this pipe is |& (pipes stderr too)
      pipeStderr.push(pipeToken.type === TokenType.PIPE_AMP);

      const nextCmd = this.parseCommand();
      commands.push(nextCmd);
    }

    return AST.pipeline(
      commands,
      negated,
      timed,
      timePosix,
      pipeStderr.length > 0 ? pipeStderr : undefined,
    );
  }

  // ===========================================================================
  // COMMAND PARSING
  // ===========================================================================

  private parseCommand(): CommandNode {
    // A reserved or grammar-shaped token joined to `<(` / `>(` is one shell
    // word, not syntax for the surrounding command grammar.
    if (this.currentTokenJoinsProcessSubstitution()) {
      return CmdParser.parseSimpleCommand(this);
    }

    const token = this.current();
    switch (token.type) {
      case TokenType.IF:
        return CompoundParser.parseIf(this);
      case TokenType.FOR:
        return CompoundParser.parseFor(this);
      case TokenType.WHILE:
        return CompoundParser.parseWhile(this);
      case TokenType.UNTIL:
        return CompoundParser.parseUntil(this);
      case TokenType.CASE:
        return CompoundParser.parseCase(this);
      case TokenType.LPAREN:
        return CompoundParser.parseSubshell(this);
      case TokenType.LBRACE:
        return CompoundParser.parseGroup(this);
      case TokenType.DPAREN_START:
        // Check if this (( )) closes with ) ) (nested subshells) or )) (arithmetic)
        // Scan ahead to find the matching close
        if (this.dparenClosesWithSpacedParens()) {
          // The (( will close with ) ) - treat as nested subshells ( ( ... ) )
          return this.parseNestedSubshellsFromDparen();
        }
        return this.parseArithmeticCommand();
      case TokenType.DBRACK_START:
        return this.parseConditionalCommand();
      case TokenType.FUNCTION:
        return this.parseFunctionDef();
      // TIME remains an ordinary command after a pipe, where pipeline timing
      // syntax is not recognized.
      case TokenType.TIME:
        break;
      case TokenType.BANG:
        this.error(`syntax error near unexpected token \`${token.value}'`);
        break;
      default:
        if (isReservedWordToken(token.type)) {
          this.error(`syntax error near unexpected token \`${token.value}'`);
        }
    }

    // Check for function definition: name () { ... }
    if (
      this.check(TokenType.NAME, TokenType.WORD) &&
      this.peek(1).type === TokenType.LPAREN &&
      this.peek(2).type === TokenType.RPAREN
    ) {
      return this.parseFunctionDef();
    }

    // Simple command
    return CmdParser.parseSimpleCommand(this);
  }

  /**
   * Scan ahead from current DPAREN_START to determine if it closes with ) )
   * (two separate RPAREN tokens) or )) (DPAREN_END token).
   * Returns true if it closes with ) ) (nested subshells case).
   */
  private dparenClosesWithSpacedParens(): boolean {
    // Scan through tokens tracking paren depth
    let depth = 1; // We've seen one (( - need to track nested parens
    let offset = 1; // Start after the DPAREN_START

    while (offset < this.tokens.length - this.pos) {
      const tok = this.peek(offset);
      if (tok.type === TokenType.EOF) {
        return false;
      }

      if (
        tok.type === TokenType.DPAREN_START ||
        tok.type === TokenType.LPAREN
      ) {
        depth++;
      } else if (tok.type === TokenType.DPAREN_END) {
        depth -= 2; // )) closes two levels
        if (depth <= 0) {
          // Closes with )) - this is arithmetic
          return false;
        }
      } else if (tok.type === TokenType.RPAREN) {
        depth--;
        if (depth === 0) {
          // Check if next token is also RPAREN
          const nextTok = this.peek(offset + 1);
          if (nextTok.type === TokenType.RPAREN) {
            // Closes with ) ) - this is nested subshells
            return true;
          }
        }
      }
      offset++;
    }

    return false;
  }

  /**
   * Parse (( ... ) ) as nested subshells when we know it closes with ) ).
   * We've already determined via dparenClosesWithSpacedParens() that this
   * DPAREN_START should be treated as two LPAREN tokens.
   */
  private parseNestedSubshellsFromDparen(): SubshellNode {
    // Skip the DPAREN_START token (which we're treating as two LPARENs)
    this.advance();

    // Parse the inner subshell body
    // This is like being inside ( ( ... ) ) where we've consumed both (
    const innerBody = this.parseCompoundList();

    // Expect the first )
    this.expect(TokenType.RPAREN);

    // Now we're back at the outer subshell level
    // The inner subshell is our body

    // Expect the second ) (which closes the outer subshell we're implicitly in)
    this.expect(TokenType.RPAREN);

    const redirections = this.parseOptionalRedirections();

    // Wrap the inner body in a subshell node
    // The structure is: Subshell(body: [Subshell(body: innerBody)])
    const innerSubshell = AST.subshell(innerBody, []);

    return AST.subshell(
      [AST.statement([AST.pipeline([innerSubshell], false, false, false)])],
      redirections,
    );
  }

  // ===========================================================================
  // WORD PARSING
  // ===========================================================================

  isWord(): boolean {
    return (
      this.isWordToken(WordParseContext.Default) ||
      this.isProcessSubstitutionStart() ||
      this.currentTokenJoinsProcessSubstitution()
    );
  }

  private isWordToken(context: WordParseContext): boolean {
    const t = this.current().type;
    return (
      t === TokenType.WORD ||
      t === TokenType.NAME ||
      t === TokenType.NUMBER ||
      // Reserved words can be arguments after a command (e.g. "echo if").
      isReservedWordToken(t) ||
      // Operators that can appear as words in command arguments (e.g., "[ ! -z foo ]")
      t === TokenType.BANG ||
      (t === TokenType.ASSIGNMENT_WORD &&
        (context & WordParseContext.Regex) !== 0)
    );
  }

  isProcessSubstitutionStart(offset = 0): boolean {
    const operator = this.peek(offset);
    const lparen = this.peek(offset + 1);
    return (
      (operator.type === TokenType.LESS || operator.type === TokenType.GREAT) &&
      lparen.type === TokenType.LPAREN &&
      operator.end === lparen.start
    );
  }

  private currentTokenJoinsProcessSubstitution(): boolean {
    const type = this.current().type;
    if (
      type === TokenType.COMMENT ||
      !this.isAdjacentWordToken(WordParseContext.Default)
    ) {
      return false;
    }

    return (
      this.current().end === this.peek(1).start &&
      this.isProcessSubstitutionStart(1)
    );
  }

  private isAdjacentWordToken(context: WordParseContext): boolean {
    const type = this.current().type;
    return (
      this.isWordToken(context) ||
      type === TokenType.ASSIGNMENT_WORD ||
      type === TokenType.COMMENT ||
      type === TokenType.LBRACE ||
      type === TokenType.RBRACE ||
      type === TokenType.DBRACK_START ||
      type === TokenType.DBRACK_END ||
      type === TokenType.FD_VARIABLE
    );
  }

  parseWord(context: WordParseContext = WordParseContext.Default): WordNode {
    if (this.isProcessSubstitutionStart()) {
      return this.parseAdjacentWordParts([], this.current().start, context);
    }

    const token = this.advance();
    const word = this.parseWordToken(token, context);
    return this.parseAdjacentWordParts(word.parts, token.end, context);
  }

  parseAdjacentWordParts(
    parts: WordPart[],
    previousEnd: number,
    context: WordParseContext = WordParseContext.Default,
  ): WordNode {
    while (previousEnd === this.current().start) {
      if (this.isProcessSubstitutionStart()) {
        parts.push(this.parseProcessSubstitution());
        previousEnd = this.tokens[this.pos - 1].end;
        continue;
      }

      if (!this.isAdjacentWordToken(context)) {
        break;
      }

      const token = this.advance();
      parts.push(
        ...this.parseWordToken(token, context, parts.length === 0).parts,
      );
      previousEnd = token.end;
    }

    return AST.word(parts);
  }

  /**
   * Parse a word without brace expansion (for [[ ]] conditionals).
   * In bash, brace expansion does not occur inside [[ ]].
   */
  parseWordNoBraceExpansion(): WordNode {
    return this.parseWord(WordParseContext.NoBraceExpansion);
  }

  /**
   * Parse a word for regex patterns (in [[ =~ ]]).
   * All escaped characters create Escaped nodes so the backslash is preserved
   * for the regex engine. For example, \$ creates Escaped("$") which becomes \$
   * in the final regex pattern.
   */
  parseWordForRegex(): WordNode {
    return this.parseWord(
      WordParseContext.NoBraceExpansion | WordParseContext.Regex,
    );
  }

  private parseWordToken(
    token: Token,
    context: WordParseContext,
    atWordStart = true,
  ): WordNode {
    if (
      token.type === TokenType.LBRACE ||
      token.type === TokenType.RBRACE ||
      token.type === TokenType.DBRACK_START ||
      token.type === TokenType.DBRACK_END ||
      token.type === TokenType.FD_VARIABLE
    ) {
      return AST.word([
        AST.literal(
          token.type === TokenType.FD_VARIABLE
            ? `{${token.value}}`
            : token.value,
        ),
      ]);
    }

    return this.parseWordFromString(
      token.value,
      token.quoted,
      token.singleQuoted,
      (context & WordParseContext.Assignment) !== 0,
      false,
      (context & WordParseContext.NoBraceExpansion) !== 0,
      (context & WordParseContext.Regex) !== 0,
      atWordStart,
    );
  }

  parseWordFromString(
    value: string,
    quoted = false,
    singleQuoted = false,
    isAssignment = false,
    hereDoc = false,
    noBraceExpansion = false,
    regexPattern = false,
    atWordStart = true,
  ): WordNode {
    const parts = ExpParser.parseWordParts(
      this,
      value,
      quoted,
      singleQuoted,
      isAssignment,
      hereDoc,
      false, // singleQuotesAreLiteral
      noBraceExpansion,
      regexPattern,
      false,
      atWordStart,
    );
    return AST.word(parts);
  }

  parseCommandSubstitution(
    value: string,
    start: number,
  ): { part: CommandSubstitutionPart; endIndex: number } {
    return parseCommandSubstitutionFromString(
      value,
      start,
      () => new Parser(this.parseBudget),
      (msg) => this.error(msg),
    );
  }

  parseProcessSubstitutionFromString(
    value: string,
    start: number,
  ): { part: ProcessSubstitutionPart; endIndex: number } {
    return parseProcessSubstitutionFromStringHelper(
      value,
      start,
      () => new Parser(this.parseBudget),
      (message) => this.error(message),
    );
  }

  private parseProcessSubstitution(): WordPart {
    const operator = this.advance();
    this.expect(TokenType.LPAREN);
    const previousProcessLineState = this.processLineState;
    const logicalLine = this.getSourceLine(operator);
    this.processLineState = {
      currentLogicalLine: logicalLine,
    };
    let body: ScriptNode;
    try {
      body = AST.script(this.parseCompoundList());
    } finally {
      this.processLineState = previousProcessLineState;
    }
    if (this.check(TokenType.EOF)) {
      this.error("unexpected EOF while looking for matching `)'");
    }
    this.expect(TokenType.RPAREN);
    return AST.processSubstitution(
      body,
      operator.type === TokenType.LESS ? "input" : "output",
    );
  }

  parseBacktickSubstitution(
    value: string,
    start: number,
    /** Whether the backtick is inside double quotes */
    inDoubleQuotes = false,
  ): { part: CommandSubstitutionPart; endIndex: number } {
    return parseBacktickSubstitutionFromString(
      value,
      start,
      inDoubleQuotes,
      () => new Parser(this.parseBudget),
      (msg) => this.error(msg),
    );
  }

  /**
   * Check if $(( at position `start` in `value` is a command substitution with nested
   * subshell rather than arithmetic expansion.
   */
  isDollarDparenSubshell(value: string, start: number): boolean {
    return isDollarDparenSubshellHelper(value, start);
  }

  parseArithmeticExpansion(
    value: string,
    start: number,
  ): { part: ArithmeticExpansionPart; endIndex: number } {
    // Skip $((
    const exprStart = start + 3;
    // Track nested $(( / (( vs $( / ( in LIFO order so inner `((...))` inside
    // `$(...)` closes its own `((` instead of mis-closing the outer `$(`.
    const openStack: Array<"arith" | "paren"> = ["arith"];
    let i = exprStart;

    while (i < value.length && openStack.length > 0) {
      this.checkIterationLimit();
      const ch = value[i];
      // Skip quoted strings inside nested command substitutions / arithmetic
      if (ch === "'" && openStack.length > 1) {
        i++;
        while (i < value.length && value[i] !== "'") i++;
        if (i < value.length) i++;
        continue;
      }
      if (ch === '"' && openStack.length > 1) {
        i++;
        while (i < value.length && value[i] !== '"') {
          if (value[i] === "\\" && i + 1 < value.length) i += 2;
          else i++;
        }
        if (i < value.length) i++;
        continue;
      }
      if (ch === "\\" && i + 1 < value.length && openStack.length > 1) {
        i += 2;
        continue;
      }
      // Check for $( or $((
      if (ch === "$" && value[i + 1] === "(") {
        if (value[i + 2] === "(") {
          openStack.push("arith");
          i += 3;
        } else {
          openStack.push("paren");
          i += 2;
        }
      } else if (ch === "(" && value[i + 1] === "(") {
        openStack.push("arith");
        i += 2;
      } else if (ch === ")" && value[i + 1] === ")") {
        const top = openStack[openStack.length - 1];
        if (top === "arith") {
          openStack.pop();
          if (openStack.length > 0) i += 2;
        } else {
          // The first `)` closes the innermost `(` / `$(`; re-examine the second `)`.
          openStack.pop();
          i++;
        }
      } else if (ch === "(") {
        openStack.push("paren");
        i++;
      } else if (ch === ")") {
        if (openStack[openStack.length - 1] === "paren") {
          openStack.pop();
        }
        i++;
      } else {
        i++;
      }
    }

    const exprStr = value.slice(exprStart, i);
    const expression = this.parseArithmeticExpression(exprStr);

    return {
      part: AST.arithmeticExpansion(expression),
      endIndex: i + 2,
    };
  }

  private parseArithmeticCommand(): ArithmeticCommandNode {
    const startToken = this.expect(TokenType.DPAREN_START);

    // Read expression until )) at paren depth 0
    // We need to track single paren depth to handle cases like ((a=1 + (2*3)))
    // where ))) should be parsed as ) + )) not )) + )
    let exprStr = "";
    let dparenDepth = 1;
    let parenDepth = 0;
    let pendingRparen = false; // Track if we have a "virtual" ) from splitting ))

    let foundClosing = false;
    while (dparenDepth > 0 && !this.check(TokenType.EOF)) {
      this.checkIterationLimit();
      // First check if we have a pending ) from a previous )) split
      if (pendingRparen) {
        pendingRparen = false;
        if (parenDepth > 0) {
          parenDepth--;
          exprStr += ")";
          continue;
        }
        // parenDepth is 0, so this pending ) plus next ) closes the outer ((
        // Check if next token is also ) or ))
        if (this.check(TokenType.RPAREN)) {
          dparenDepth--;
          foundClosing = true;
          this.advance();
          continue;
        }
        if (this.check(TokenType.DPAREN_END)) {
          // The )) here is unexpected since we just had a pending ) - treat it as closing
          dparenDepth--;
          foundClosing = true;
          // Don't advance - the )) might be needed for another purpose
          continue;
        }
        // Otherwise just add the ) to exprStr (shouldn't happen in well-formed input)
        exprStr += ")";
        continue;
      }

      if (this.check(TokenType.DPAREN_START)) {
        dparenDepth++;
        exprStr += "((";
        this.advance();
      } else if (this.check(TokenType.DPAREN_END)) {
        // If we have unmatched single parens, the )) should close them first
        if (parenDepth >= 2) {
          // Need both ) from )) to close inner parens
          parenDepth -= 2;
          exprStr += "))";
          this.advance();
        } else if (parenDepth === 1) {
          // First ) closes inner paren, second ) creates pending
          parenDepth--;
          exprStr += ")";
          pendingRparen = true;
          this.advance();
        } else {
          // parenDepth is 0, this )) closes the outer arithmetic
          dparenDepth--;
          foundClosing = true;
          if (dparenDepth > 0) {
            exprStr += "))";
          }
          this.advance();
        }
      } else if (this.check(TokenType.LPAREN)) {
        parenDepth++;
        exprStr += "(";
        this.advance();
      } else if (this.check(TokenType.RPAREN)) {
        if (parenDepth > 0) {
          parenDepth--;
        }
        exprStr += ")";
        this.advance();
      } else {
        const value = this.current().value;
        // Add space between tokens, but not before operators that can form compounds
        // (like | followed by = to form |=) or after operators that form compounds
        const lastChar = exprStr.length > 0 ? exprStr[exprStr.length - 1] : "";
        const needsSpace =
          exprStr.length > 0 &&
          !exprStr.endsWith(" ") &&
          // Don't add space before = after operators that can form compound assignments
          !(value === "=" && /[|&^+\-*/%<>]$/.test(exprStr)) &&
          // Don't add space before second < or > (for << or >>)
          !(value === "<" && lastChar === "<") &&
          !(value === ">" && lastChar === ">");
        if (needsSpace) {
          exprStr += " ";
        }
        exprStr += value;
        this.advance();
      }
    }

    // Only expect DPAREN_END if we didn't already consume the closing via splitting
    if (!foundClosing) {
      this.expect(TokenType.DPAREN_END);
    }

    const expression = this.parseArithmeticExpression(exprStr.trim());
    const redirections = this.parseOptionalRedirections();

    return AST.arithmeticCommand(
      expression,
      redirections,
      this.getSourceLine(startToken),
    );
  }

  private parseConditionalCommand(): ConditionalCommandNode {
    const startToken = this.expect(TokenType.DBRACK_START);

    const expression = CondParser.parseConditionalExpression(this);

    this.expect(TokenType.DBRACK_END);

    const redirections = this.parseOptionalRedirections();

    return AST.conditionalCommand(
      expression,
      redirections,
      this.getSourceLine(startToken),
    );
  }

  private parseFunctionDef(): FunctionDefNode {
    let name: string;

    // function name { ... } or function name () { ... }
    if (this.check(TokenType.FUNCTION)) {
      this.advance();
      // Function names are more permissive than variable names - they can contain
      // hyphens, dots, colons, slashes, etc. Accept both NAME and WORD tokens.
      if (this.check(TokenType.NAME) || this.check(TokenType.WORD)) {
        name = this.advance().value;
      } else {
        const token = this.current();
        throw new ParseException(
          "Expected function name",
          token.line,
          token.column,
          token,
        );
      }

      // Optional ()
      if (this.check(TokenType.LPAREN)) {
        this.advance();
        this.expect(TokenType.RPAREN);
      }
    } else {
      // name () { ... }
      name = this.advance().value;
      // Validate that the name doesn't contain expansion characters
      // bash rejects: $foo() { ... } and foo-$(echo hi)() { ... }
      if (name.includes("$")) {
        this.error(`\`${name}': not a valid identifier`);
      }
      this.expect(TokenType.LPAREN);
      this.expect(TokenType.RPAREN);
    }

    this.skipNewlines();

    // Parse body (must be compound command)
    // For function bodies, redirections are NOT parsed on the body - they go on the function def
    const body = this.parseCompoundCommandBody({ forFunctionBody: true });

    const redirections = this.parseOptionalRedirections();

    return AST.functionDef(name, body, redirections);
  }

  private parseCompoundCommandBody(options?: {
    forFunctionBody?: boolean;
  }): CompoundCommandNode {
    const skipRedirections = options?.forFunctionBody;
    if (this.check(TokenType.LBRACE)) {
      return CompoundParser.parseGroup(this, { skipRedirections });
    }
    if (this.check(TokenType.LPAREN)) {
      return CompoundParser.parseSubshell(this, { skipRedirections });
    }
    if (this.check(TokenType.IF)) {
      return CompoundParser.parseIf(this, { skipRedirections });
    }
    if (this.check(TokenType.FOR)) {
      return CompoundParser.parseFor(this, { skipRedirections });
    }
    if (this.check(TokenType.WHILE)) {
      return CompoundParser.parseWhile(this, { skipRedirections });
    }
    if (this.check(TokenType.UNTIL)) {
      return CompoundParser.parseUntil(this, { skipRedirections });
    }
    if (this.check(TokenType.CASE)) {
      return CompoundParser.parseCase(this, { skipRedirections });
    }

    this.error("Expected compound command for function body");
  }

  // ===========================================================================
  // HELPER PARSING
  // ===========================================================================

  parseCompoundList(): StatementNode[] {
    const exitDepth = this.enterDepth();
    try {
      const statements: StatementNode[] = [];

      this.skipNewlines();

      while (
        (this.currentTokenJoinsProcessSubstitution() ||
          !this.check(
            TokenType.EOF,
            TokenType.FI,
            TokenType.ELSE,
            TokenType.ELIF,
            TokenType.THEN,
            TokenType.DO,
            TokenType.DONE,
            TokenType.ESAC,
            TokenType.RPAREN,
            TokenType.RBRACE,
            TokenType.DSEMI,
            TokenType.SEMI_AND,
            TokenType.SEMI_SEMI_AND,
          )) &&
        this.isCommandStart()
      ) {
        this.checkIterationLimit();
        const posBefore = this.pos;

        const stmt = this.parseStatement();
        if (stmt) {
          statements.push(stmt);
        }
        this.skipSeparators();

        // Safety: if we didn't advance and didn't get a statement, break
        if (this.pos === posBefore && !stmt) {
          break;
        }
      }

      return statements;
    } finally {
      exitDepth();
    }
  }

  parseOptionalRedirections(): RedirectionNode[] {
    const redirections: RedirectionNode[] = [];

    while (CmdParser.isRedirection(this)) {
      this.checkIterationLimit();
      const posBefore = this.pos;

      redirections.push(CmdParser.parseRedirection(this));

      // Safety: if we didn't advance, break
      if (this.pos === posBefore) {
        break;
      }
    }

    return redirections;
  }

  // ===========================================================================
  // ARITHMETIC EXPRESSION PARSING
  // ===========================================================================

  parseArithmeticExpression(input: string): ArithmeticExpressionNode {
    return ArithParser.parseArithmeticExpression(this, input);
  }
}

/**
 * Convenience function to parse a bash script
 */
export function parse(input: string, options?: LexerOptions): ScriptNode {
  const parser = new Parser();
  return parser.parse(input, options);
}
