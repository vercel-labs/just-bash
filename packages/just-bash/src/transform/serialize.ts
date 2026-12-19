import type {
  ArithExpr,
  ArithmeticCommandNode,
  AssignmentNode,
  BraceExpansionPart,
  BraceItem,
  CaseItemNode,
  CaseNode,
  CommandNode,
  ConditionalCommandNode,
  ConditionalExpressionNode,
  CStyleForNode,
  ForNode,
  FunctionDefNode,
  GroupNode,
  HereDocNode,
  IfNode,
  ParameterExpansionPart,
  ParameterOperation,
  PipelineNode,
  RedirectionNode,
  ScriptNode,
  SimpleCommandNode,
  StatementNode,
  SubshellNode,
  UntilNode,
  WhileNode,
  WordNode,
  WordPart,
} from "../ast/types.js";

export function serialize(node: ScriptNode): string {
  return serializeScript(node);
}

export { serializeWord };

function serializeScript(node: ScriptNode): string {
  return serializeBody(node.statements).text;
}

function serializeStatement(node: StatementNode): {
  text: string;
  endsWithHeredoc: boolean;
} {
  const pendingHeredocs: string[] = [];
  const parts: string[] = [];
  for (let i = 0; i < node.pipelines.length; i++) {
    parts.push(serializePipeline(node.pipelines[i], pendingHeredocs));
    if (i < node.operators.length) {
      parts.push(node.operators[i]);
    }
  }
  let result = parts.join(" ");
  if (node.background) {
    result += " &";
  }
  if (pendingHeredocs.length > 0) {
    result += `\n${pendingHeredocs.join("\n")}`;
    return { text: result, endsWithHeredoc: true };
  }
  return { text: result, endsWithHeredoc: false };
}

function serializePipeline(
  node: PipelineNode,
  pendingHeredocs: string[],
): string {
  const prefix: string[] = [];
  if (node.timed) {
    prefix.push(node.timePosix ? "time -p" : "time");
  }
  if (node.negated) {
    prefix.push("!");
  }

  const cmdParts: string[] = [];
  for (let i = 0; i < node.commands.length; i++) {
    cmdParts.push(serializeCommand(node.commands[i], pendingHeredocs));
    if (i < node.commands.length - 1) {
      const pipeStderr = node.pipeStderr?.[i];
      cmdParts.push(pipeStderr ? "|&" : "|");
    }
  }

  const prefixStr = prefix.length > 0 ? `${prefix.join(" ")} ` : "";
  return prefixStr + cmdParts.join(" ");
}

function serializeCommand(
  node: CommandNode,
  pendingHeredocs: string[],
): string {
  switch (node.type) {
    case "SimpleCommand":
      return serializeSimpleCommand(node, pendingHeredocs);
    case "If":
      return serializeIf(node, pendingHeredocs);
    case "For":
      return serializeFor(node, pendingHeredocs);
    case "CStyleFor":
      return serializeCStyleFor(node, pendingHeredocs);
    case "While":
      return serializeWhile(node, pendingHeredocs);
    case "Until":
      return serializeUntil(node, pendingHeredocs);
    case "Case":
      return serializeCase(node, pendingHeredocs);
    case "Subshell":
      return serializeSubshell(node, pendingHeredocs);
    case "Group":
      return serializeGroup(node, pendingHeredocs);
    case "ArithmeticCommand":
      return serializeArithmeticCommand(node, pendingHeredocs);
    case "ConditionalCommand":
      return serializeConditionalCommand(node, pendingHeredocs);
    case "FunctionDef":
      return serializeFunctionDef(node, pendingHeredocs);
    default: {
      const _exhaustive: never = node;
      throw new Error(
        `Unsupported command type: ${(_exhaustive as CommandNode).type}`,
      );
    }
  }
}

function serializeSimpleCommand(
  node: SimpleCommandNode,
  pendingHeredocs: string[],
): string {
  const parts: string[] = [];

  for (const assign of node.assignments) {
    parts.push(serializeAssignment(assign));
  }

  if (node.name) {
    parts.push(serializeWord(node.name));
  }

  for (const arg of node.args) {
    parts.push(serializeWord(arg));
  }

  for (const redir of node.redirections) {
    parts.push(serializeRedirection(redir, pendingHeredocs));
  }

  return parts.join(" ");
}

function serializeAssignment(node: AssignmentNode): string {
  const op = node.append ? "+=" : "=";
  if (node.array) {
    const items = node.array.map(serializeWord).join(" ");
    return `${node.name}${op}(${items})`;
  }
  if (node.value) {
    return `${node.name}${op}${serializeWord(node.value)}`;
  }
  return `${node.name}${op}`;
}

function serializeWord(node: WordNode): string {
  return serializeWordParts(node.parts, false);
}

/**
 * Serialize a word in a "raw" context where shell metacharacters don't
 * need escaping (e.g., inside ${...} parameter expansions).
 */
function serializeWordRaw(node: WordNode): string {
  return serializeWordParts(node.parts, true);
}

/**
 * Serialize a sequence of WordParts, forcing `${VAR}` braces on a bare
 * parameter expansion whenever the next serialized part begins with an
 * identifier character (`[A-Za-z0-9_]`) that would otherwise merge into
 * the variable name (e.g. `"${foo}bar"` must not become `"$foobar"`).
 */
function serializeWordParts(
  parts: WordPart[],
  inDoubleQuotes: boolean,
): string {
  if (parts.length === 0) return "";
  // Track whether an unclosed `Glob` `[` bracket is open in this word so that
  // a matching closing `Literal("]")` (e.g. `[[ -v assoc["empty"] ]]`) is not
  // backslash-escaped into `\]`, which breaks conditional bracket parsing.
  const closesOpenBracket: boolean[] = new Array(parts.length).fill(false);
  if (!inDoubleQuotes) {
    let bracketDepth = 0;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p.type === "Glob") {
        for (const ch of p.pattern) {
          if (ch === "[") bracketDepth++;
          else if (ch === "]" && bracketDepth > 0) bracketDepth--;
        }
      } else if (p.type === "Literal" && bracketDepth > 0 && p.value === "]") {
        closesOpenBracket[i] = true;
        bracketDepth--;
      }
    }
  }

  const rendered: string[] = new Array(parts.length);
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (closesOpenBracket[i]) {
      rendered[i] = "]";
    } else if (
      part.type === "ParameterExpansion" &&
      !part.operation &&
      i + 1 < parts.length &&
      /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(part.parameter) &&
      /^[a-zA-Z0-9_]/.test(rendered[i + 1])
    ) {
      rendered[i] = `\${${part.parameter}}`;
    } else {
      rendered[i] = serializeWordPart(part, inDoubleQuotes);
    }
  }
  return rendered.join("");
}

function serializeWordPart(part: WordPart, inDoubleQuotes: boolean): string {
  switch (part.type) {
    case "Literal":
      return inDoubleQuotes
        ? escapeDoubleQuoted(part.value)
        : escapeLiteral(part.value);
    case "SingleQuoted":
      if (part.value.includes("'")) {
        return `'${part.value.replace(/'/g, "'\\''")}'`;
      }
      return `'${part.value}'`;
    case "DoubleQuoted":
      return `"${serializeWordParts(part.parts, true)}"`;
    case "Escaped":
      return `\\${part.value}`;
    case "ParameterExpansion":
      return serializeParameterExpansion(part);
    case "CommandSubstitution":
      return serializeCommandSubstitution(part, inDoubleQuotes);
    case "ArithmeticExpansion":
      return `$((${serializeArithExpr(part.expression.expression)}))`;
    case "ProcessSubstitution": {
      const inner = serializeBody(part.body.statements);
      const bodyStr = inner.endsWithHeredoc ? `${inner.text}\n` : inner.text;
      return part.direction === "input" ? `<(${bodyStr})` : `>(${bodyStr})`;
    }
    case "BraceExpansion":
      return serializeBraceExpansion(part);
    case "TildeExpansion":
      return part.user !== null ? `~${part.user}` : "~";
    case "Glob":
      return part.pattern;
    default: {
      const _exhaustive: never = part;
      throw new Error(
        `Unsupported word part type: ${(_exhaustive as WordPart).type}`,
      );
    }
  }
}

const LITERAL_CONTROL_RE = /[\n\r\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

/**
 * Format a string using ANSI-C `$'...'` quoting so newlines and control bytes
 * survive round-tripping (backslash-newline in bash is line continuation,
 * which strips the newline rather than preserving it).
 */
function formatAnsiCQuoted(value: string): string {
  let out = "$'";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const code = value.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === "'") out += "\\'";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
    } else {
      out += ch;
    }
  }
  return `${out}'`;
}

/**
 * Escape shell metacharacters in literal values that appear outside of quotes.
 * These characters would otherwise cause word splitting, globbing, or be
 * interpreted as operators.
 *
 * Note: `$` is intentionally NOT escaped. The parser only creates Literal
 * parts with `$` when it's in a non-expansion position (e.g., trailing `$`,
 * `$` before a non-variable char). Escaping it would change the AST type
 * from Literal to Escaped without functional benefit.
 */
function escapeLiteral(value: string): string {
  if (LITERAL_CONTROL_RE.test(value)) {
    return formatAnsiCQuoted(value);
  }
  return value.replace(/[\s\\'"`!|&;()<>{}[\]*?~#]/g, "\\$&");
}

/**
 * Escape characters that have special meaning inside double quotes.
 * In bash double quotes, $, `, ", and \ are special and must be
 * backslash-escaped to appear literally.
 *
 * The parser's parseDoubleQuotedContent folds escaped sequences like
 * \$, \`, \", \\ into plain Literal parts (stripping the backslash).
 * The serializer must re-add the backslash for these characters.
 */
function escapeDoubleQuoted(value: string): string {
  return value.replace(/[$`"\\]/g, "\\$&");
}

/**
 * Serialize heredoc content without escaping, since heredoc bodies
 * are delimited by the heredoc delimiter, not by shell metacharacters.
 * Uses a dedicated serializer that emits literals as-is (no double-quote
 * escaping) while still handling expansions and other word parts.
 */
function serializeHeredocContent(node: WordNode, quoted: boolean): string {
  if (quoted) {
    return node.parts.map((p) => serializeHeredocPart(p, true)).join("");
  }
  const rendered: string[] = new Array(node.parts.length);
  for (let i = node.parts.length - 1; i >= 0; i--) {
    const part = node.parts[i];
    if (
      part.type === "ParameterExpansion" &&
      !part.operation &&
      i + 1 < node.parts.length &&
      /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(part.parameter) &&
      /^[a-zA-Z0-9_]/.test(rendered[i + 1])
    ) {
      rendered[i] = `\${${part.parameter}}`;
    } else {
      rendered[i] = serializeHeredocPart(part, false);
    }
  }
  return rendered.join("");
}

function serializeHeredocPart(part: WordPart, quoted: boolean): string {
  switch (part.type) {
    case "Literal":
      // In quoted heredocs (<<'EOF'), nothing is expanded — emit as-is.
      // In unquoted heredocs, $ and ` trigger expansion (like double quotes),
      // so escaped chars folded into literals by the parser need re-escaping.
      // Unlike double quotes, " and \ are NOT special in heredoc bodies.
      return quoted ? part.value : part.value.replace(/[$`]/g, "\\$&");
    case "Escaped":
      return `\\${part.value}`;
    case "ParameterExpansion":
      return serializeParameterExpansion(part);
    case "CommandSubstitution":
      return serializeCommandSubstitution(part, false);
    case "ArithmeticExpansion":
      return `$((${serializeArithExpr(part.expression.expression)}))`;
    default:
      // Heredoc bodies typically only contain literals, escaped chars,
      // and expansions. For any other part type, fall back to unquoted.
      return serializeWordPart(part, false);
  }
}

function serializeCommandSubstitution(
  part: Extract<WordPart, { type: "CommandSubstitution" }>,
  inDoubleQuotes: boolean,
): string {
  const inner = serializeBody(part.body.statements);
  const bodyStr = inner.endsWithHeredoc ? `${inner.text}\n` : inner.text;
  if (part.legacy) {
    // Legacy backticks unescape `\\`, `` \` ``, `\$`, and (inside double
    // quotes) `\"` before parsing the inner command. Re-escape `\` and `` ` ``
    // (plus `"` in double quotes) so round-tripping preserves the exact AST.
    const escaped = inDoubleQuotes
      ? bodyStr.replace(/[\\`"]/g, "\\$&")
      : bodyStr.replace(/[\\`]/g, "\\$&");
    return `\`${escaped}\``;
  }
  // Separate `$(` from a leading `(` (e.g. a nested subshell) so it is not
  // reparsed as an arithmetic expansion `$((...))`.
  if (bodyStr.startsWith("(")) {
    return `$( ${bodyStr} )`;
  }
  return `$(${bodyStr})`;
}

function serializeParameterExpansion(node: ParameterExpansionPart): string {
  if (!node.operation) {
    // Simple $VAR or ${VAR}
    // Use braces if parameter contains special chars or is positional > 9
    if (needsBraces(node.parameter)) {
      return `\${${node.parameter}}`;
    }
    return `$${node.parameter}`;
  }
  return `\${${serializeParameterOp(node.parameter, node.operation)}}`;
}

function needsBraces(parameter: string): boolean {
  // Special parameters like $?, $#, $@, $*, $$, $!, $-, $0-$9 don't need braces
  if (/^[?#@*$!\-0-9]$/.test(parameter)) {
    return false;
  }
  // Simple variable names don't need braces
  if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(parameter)) {
    return false;
  }
  // Positional params > 9, array subscripts, etc. need braces
  return true;
}

function serializeParameterOp(param: string, op: ParameterOperation): string {
  switch (op.type) {
    case "Length":
      return `#${param}`;
    case "LengthSliceError":
      return `#${param}:`;
    case "BadSubstitution":
      return op.text;
    case "DefaultValue":
      return `${param}${op.checkEmpty ? ":" : ""}-${serializeWordRaw(op.word)}`;
    case "AssignDefault":
      return `${param}${op.checkEmpty ? ":" : ""}=${serializeWordRaw(op.word)}`;
    case "ErrorIfUnset":
      return `${param}${op.checkEmpty ? ":" : ""}?${op.word ? serializeWordRaw(op.word) : ""}`;
    case "UseAlternative":
      return `${param}${op.checkEmpty ? ":" : ""}+${serializeWordRaw(op.word)}`;
    case "Substring": {
      const offset = serializeArithExpr(op.offset.expression);
      if (op.length) {
        return `${param}:${offset}:${serializeArithExpr(op.length.expression)}`;
      }
      return `${param}:${offset}`;
    }
    case "PatternRemoval": {
      const opChar = op.side === "prefix" ? "#" : "%";
      const opStr = op.greedy ? `${opChar}${opChar}` : opChar;
      return `${param}${opStr}${serializeWordRaw(op.pattern)}`;
    }
    case "PatternReplacement": {
      let prefix = "/";
      if (op.all) prefix = "//";
      else if (op.anchor === "start") prefix = "/#";
      else if (op.anchor === "end") prefix = "/%";
      const repl = op.replacement ? `/${serializeWordRaw(op.replacement)}` : "";
      return `${param}${prefix}${serializeWordRaw(op.pattern)}${repl}`;
    }
    case "CaseModification": {
      const opChar = op.direction === "upper" ? "^" : ",";
      const opStr = op.all ? `${opChar}${opChar}` : opChar;
      const pat = op.pattern ? serializeWordRaw(op.pattern) : "";
      return `${param}${opStr}${pat}`;
    }
    case "Transform":
      return `${param}@${op.operator}`;
    case "Indirection": {
      if (op.innerOp) {
        return `!${serializeParameterOp(param, op.innerOp)}`;
      }
      return `!${param}`;
    }
    case "ArrayKeys":
      return `!${op.array}[${op.star ? "*" : "@"}]`;
    case "VarNamePrefix":
      return `!${op.prefix}${op.star ? "*" : "@"}`;
    default: {
      const _exhaustive: never = op;
      throw new Error(
        `Unsupported parameter operation type: ${(_exhaustive as ParameterOperation).type}`,
      );
    }
  }
}

function serializeBraceExpansion(node: BraceExpansionPart): string {
  const items = node.items.map(serializeBraceItem).join(",");
  return `{${items}}`;
}

function serializeBraceItem(item: BraceItem): string {
  if (item.type === "Word") {
    return serializeWord(item.word);
  }
  // Range: {start..end} or {start..end..step}
  const startStr = item.startStr ?? String(item.start);
  const endStr = item.endStr ?? String(item.end);
  if (item.step !== undefined) {
    return `${startStr}..${endStr}..${item.step}`;
  }
  return `${startStr}..${endStr}`;
}

function serializeRedirection(
  node: RedirectionNode,
  pendingHeredocs: string[],
): string {
  const fdStr = node.fdVariable
    ? `{${node.fdVariable}}`
    : node.fd !== null
      ? String(node.fd)
      : "";

  if (node.operator === "<<" || node.operator === "<<-") {
    const heredoc = node.target as HereDocNode;
    if (heredoc.terminated === false) {
      throw new Error("Cannot serialize an unterminated here-document");
    }
    const delimStr = heredoc.quoted
      ? heredoc.delimiter.includes("'")
        ? `"${escapeDoubleQuoted(heredoc.delimiter)}"`
        : `'${heredoc.delimiter}'`
      : heredoc.delimiter;
    const content = serializeHeredocContent(heredoc.content, heredoc.quoted);
    const body =
      content.length > 0 && !content.endsWith("\n") ? `${content}\n` : content;
    pendingHeredocs.push(`${body}${heredoc.delimiter}`);
    return `${fdStr}${node.operator}${delimStr}`;
  }

  if (node.operator === "<<<") {
    return `${fdStr}<<< ${serializeWord(node.target as WordNode)}`;
  }

  // For &> and &>>, no fd prefix (the & is part of the operator)
  if (node.operator === "&>" || node.operator === "&>>") {
    return `${node.operator} ${serializeWord(node.target as WordNode)}`;
  }

  return `${fdStr}${node.operator} ${serializeWord(node.target as WordNode)}`;
}

function serializeRedirections(
  redirections: RedirectionNode[],
  pendingHeredocs: string[],
): string {
  if (redirections.length === 0) return "";
  return ` ${redirections.map((r) => serializeRedirection(r, pendingHeredocs)).join(" ")}`;
}

// Compound commands

function serializeBody(statements: StatementNode[]): {
  text: string;
  endsWithHeredoc: boolean;
} {
  if (statements.length === 0) {
    return { text: "", endsWithHeredoc: false };
  }
  const lines: string[] = [];
  let lastEndedWithHeredoc = false;
  for (const stmt of statements) {
    const res = serializeStatement(stmt);
    lines.push(res.text);
    lastEndedWithHeredoc = res.endsWithHeredoc;
  }
  return { text: lines.join("\n"), endsWithHeredoc: lastEndedWithHeredoc };
}

function serializeIf(node: IfNode, pendingHeredocs: string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < node.clauses.length; i++) {
    const clause = node.clauses[i];
    const keyword = i === 0 ? "if" : "elif";
    const cond = serializeBody(clause.condition);
    const sep = cond.endsWithHeredoc ? "\n" : "; ";
    const body = serializeBody(clause.body).text;
    parts.push(`${keyword} ${cond.text}${sep}then\n${body}`);
  }
  if (node.elseBody) {
    parts.push(`else\n${serializeBody(node.elseBody).text}`);
  }
  return `${parts.join("\n")}${"\n"}fi${serializeRedirections(node.redirections, pendingHeredocs)}`;
}

function serializeFor(node: ForNode, pendingHeredocs: string[]): string {
  let header: string;
  if (node.words === null) {
    header = `for ${node.variable}`;
  } else {
    const words = node.words.map(serializeWord).join(" ");
    header = `for ${node.variable} in ${words}`;
  }
  return `${header}; do\n${serializeBody(node.body).text}\ndone${serializeRedirections(node.redirections, pendingHeredocs)}`;
}

function serializeCStyleFor(
  node: CStyleForNode,
  pendingHeredocs: string[],
): string {
  const init = node.init ? serializeArithExpr(node.init.expression) : "";
  const cond = node.condition
    ? serializeArithExpr(node.condition.expression)
    : "";
  const update = node.update ? serializeArithExpr(node.update.expression) : "";
  return `for ((${init}; ${cond}; ${update})); do\n${serializeBody(node.body).text}\ndone${serializeRedirections(node.redirections, pendingHeredocs)}`;
}

function serializeWhile(node: WhileNode, pendingHeredocs: string[]): string {
  const cond = serializeBody(node.condition);
  const sep = cond.endsWithHeredoc ? "\n" : "; ";
  return `while ${cond.text}${sep}do\n${serializeBody(node.body).text}\ndone${serializeRedirections(node.redirections, pendingHeredocs)}`;
}

function serializeUntil(node: UntilNode, pendingHeredocs: string[]): string {
  const cond = serializeBody(node.condition);
  const sep = cond.endsWithHeredoc ? "\n" : "; ";
  return `until ${cond.text}${sep}do\n${serializeBody(node.body).text}\ndone${serializeRedirections(node.redirections, pendingHeredocs)}`;
}

function serializeCase(node: CaseNode, pendingHeredocs: string[]): string {
  const items = node.items.map(serializeCaseItem).join("\n");
  return `case ${serializeWord(node.word)} in\n${items}\nesac${serializeRedirections(node.redirections, pendingHeredocs)}`;
}

function serializeCaseItem(node: CaseItemNode): string {
  const patterns = node.patterns.map(serializeWord).join(" | ");
  const body = serializeBody(node.body).text;
  if (body) {
    return `${patterns})\n${body}\n${node.terminator}`;
  }
  return `${patterns})\n${node.terminator}`;
}

function serializeSubshell(
  node: SubshellNode,
  pendingHeredocs: string[],
): string {
  const inner = serializeBody(node.body);
  const bodyStr = inner.endsWithHeredoc ? `${inner.text}\n` : inner.text;
  // Separate nested subshells `( ( ... ) )` with spaces so they are not
  // reparsed as arithmetic commands `(( ... ))`.
  const wrapped = bodyStr.startsWith("(") ? `( ${bodyStr} )` : `(${bodyStr})`;
  return `${wrapped}${serializeRedirections(node.redirections, pendingHeredocs)}`;
}

function serializeGroup(node: GroupNode, pendingHeredocs: string[]): string {
  const inner = serializeBody(node.body);
  const closing = inner.endsWithHeredoc ? "\n}" : "; }";
  return `{ ${inner.text}${closing}${serializeRedirections(node.redirections, pendingHeredocs)}`;
}

function serializeArithmeticCommand(
  node: ArithmeticCommandNode,
  pendingHeredocs: string[],
): string {
  return `((${serializeArithExpr(node.expression.expression)}))${serializeRedirections(node.redirections, pendingHeredocs)}`;
}

function serializeConditionalCommand(
  node: ConditionalCommandNode,
  pendingHeredocs: string[],
): string {
  return `[[ ${serializeCondExpr(node.expression)} ]]${serializeRedirections(node.redirections, pendingHeredocs)}`;
}

function serializeFunctionDef(
  node: FunctionDefNode,
  pendingHeredocs: string[],
): string {
  const body = serializeCommand(node.body, pendingHeredocs);
  return `${node.name}() ${body}${serializeRedirections(node.redirections, pendingHeredocs)}`;
}

// Arithmetic expressions

function serializeArithExpr(expr: ArithExpr): string {
  switch (expr.type) {
    case "ArithNumber":
      return String(expr.value);
    case "ArithVariable":
      return expr.hasDollarPrefix ? `$${expr.name}` : expr.name;
    case "ArithSpecialVar":
      return `$${expr.name}`;
    case "ArithBinary":
      return `${serializeArithExpr(expr.left)} ${expr.operator} ${serializeArithExpr(expr.right)}`;
    case "ArithUnary": {
      const operandStr = serializeArithExpr(expr.operand);
      if (expr.prefix) {
        if (
          (expr.operator === "-" || expr.operator === "+") &&
          operandStr.startsWith(expr.operator)
        ) {
          return `${expr.operator} ${operandStr}`;
        }
        return `${expr.operator}${operandStr}`;
      }
      return `${operandStr}${expr.operator}`;
    }
    case "ArithTernary":
      return `${serializeArithExpr(expr.condition)} ? ${serializeArithExpr(expr.consequent)} : ${serializeArithExpr(expr.alternate)}`;
    case "ArithAssignment": {
      const target = expr.subscript
        ? `${expr.variable}[${serializeArithExpr(expr.subscript)}]`
        : expr.stringKey !== undefined
          ? `${expr.variable}[${expr.stringKey}]`
          : expr.variable;
      return `${target} ${expr.operator} ${serializeArithExpr(expr.value)}`;
    }
    case "ArithDynamicAssignment": {
      const dynTarget = expr.subscript
        ? `${serializeArithExpr(expr.target)}[${serializeArithExpr(expr.subscript)}]`
        : serializeArithExpr(expr.target);
      return `${dynTarget} ${expr.operator} ${serializeArithExpr(expr.value)}`;
    }
    case "ArithDynamicElement":
      return `${serializeArithExpr(expr.nameExpr)}[${serializeArithExpr(expr.subscript)}]`;
    case "ArithGroup":
      return `(${serializeArithExpr(expr.expression)})`;
    case "ArithNested":
      return `$((${serializeArithExpr(expr.expression)}))`;
    case "ArithCommandSubst":
      return `$(${expr.command})`;
    case "ArithBracedExpansion":
      return `\${${expr.content}}`;
    case "ArithArrayElement": {
      if (expr.stringKey !== undefined) {
        return `${expr.array}[${expr.stringKey}]`;
      }
      if (expr.index) {
        return `${expr.array}[${serializeArithExpr(expr.index)}]`;
      }
      return expr.array;
    }
    case "ArithDynamicBase":
      return `\${${expr.baseExpr}}#${expr.value}`;
    case "ArithDynamicNumber":
      return `\${${expr.prefix}}${expr.suffix}`;
    case "ArithConcat":
      return expr.parts.map(serializeArithExpr).join("");
    case "ArithDoubleSubscript":
      return `${expr.array}[${serializeArithExpr(expr.index)}]`;
    case "ArithNumberSubscript":
      return expr.errorToken.startsWith("[")
        ? `${expr.number}${expr.errorToken}`
        : `${expr.number}[${expr.errorToken}]`;
    case "ArithSyntaxError":
      return expr.errorToken;
    case "ArithSingleQuote":
      return `'${expr.content}'`;
    default: {
      const _exhaustive: never = expr;
      throw new Error(
        `Unsupported arithmetic expression type: ${(_exhaustive as ArithExpr).type}`,
      );
    }
  }
}

// Conditional expressions ([[ ]])

function serializeCondExpr(expr: ConditionalExpressionNode): string {
  switch (expr.type) {
    case "CondBinary":
      return `${serializeWord(expr.left)} ${expr.operator} ${serializeWord(expr.right)}`;
    case "CondUnary":
      return `${expr.operator} ${serializeWord(expr.operand)}`;
    case "CondNot":
      return `! ${serializeCondExpr(expr.operand)}`;
    case "CondAnd":
      return `${serializeCondExpr(expr.left)} && ${serializeCondExpr(expr.right)}`;
    case "CondOr":
      return `${serializeCondExpr(expr.left)} || ${serializeCondExpr(expr.right)}`;
    case "CondGroup":
      return `( ${serializeCondExpr(expr.expression)} )`;
    case "CondWord":
      return serializeWord(expr.word);
    default: {
      const _exhaustive: never = expr;
      throw new Error(
        `Unsupported conditional expression type: ${(_exhaustive as ConditionalExpressionNode).type}`,
      );
    }
  }
}
