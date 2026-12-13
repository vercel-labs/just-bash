import type {
  ArithExpr,
  CommandNode,
  ConditionalExpressionNode,
  HereDocNode,
  PipelineNode,
  RedirectionNode,
  ScriptNode,
  StatementNode,
  WordNode,
  WordPart,
} from "../../ast/types.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import { parse } from "../../parser/parser.js";
import type {
  TransformContext,
  TransformPlugin,
  TransformResult,
} from "../types.js";

export interface CommandCollectorMetadata {
  commands: string[];
}

export class CommandCollectorPlugin
  implements TransformPlugin<CommandCollectorMetadata>
{
  readonly name = "command-collector";

  transform(
    context: TransformContext,
  ): TransformResult<CommandCollectorMetadata> {
    const commands = new Set<string>();
    this.walkScript(context.ast, commands);
    return {
      ast: context.ast,
      metadata: { commands: [...commands].sort() },
    };
  }

  private walkScript(node: ScriptNode, commands: Set<string>): void {
    for (const stmt of node.statements) {
      this.walkStatement(stmt, commands);
    }
  }

  private walkStatement(node: StatementNode, commands: Set<string>): void {
    for (const pipeline of node.pipelines) {
      this.walkPipeline(pipeline, commands);
    }
  }

  private walkPipeline(node: PipelineNode, commands: Set<string>): void {
    for (const cmd of node.commands) {
      this.walkCommand(cmd, commands);
    }
  }

  private walkRedirections(
    redirections: RedirectionNode[],
    commands: Set<string>,
  ): void {
    for (const redir of redirections) {
      if (redir.target.type === "HereDoc") {
        const heredoc = redir.target as HereDocNode;
        // Quoted heredocs (<<'EOF') do not perform command expansion.
        if (!heredoc.quoted) {
          this.walkWordParts(heredoc.content.parts, commands);
        }
      } else {
        this.walkWordParts(redir.target.parts, commands);
      }
    }
  }

  private walkCommand(node: CommandNode, commands: Set<string>): void {
    switch (node.type) {
      case "SimpleCommand":
        if (node.name) {
          const name = this.extractName(node.name);
          if (name) commands.add(name);
          this.walkWordParts(node.name.parts, commands);
        }
        for (const arg of node.args) {
          this.walkWordParts(arg.parts, commands);
        }
        for (const assign of node.assignments) {
          if (assign.value) this.walkWordParts(assign.value.parts, commands);
          if (assign.array) {
            for (const w of assign.array) {
              this.walkWordParts(w.parts, commands);
            }
          }
        }
        this.walkRedirections(node.redirections, commands);
        break;
      case "If":
        for (const clause of node.clauses) {
          for (const s of clause.condition) this.walkStatement(s, commands);
          for (const s of clause.body) this.walkStatement(s, commands);
        }
        if (node.elseBody) {
          for (const s of node.elseBody) this.walkStatement(s, commands);
        }
        this.walkRedirections(node.redirections, commands);
        break;
      case "For":
        if (node.words) {
          for (const w of node.words) {
            this.walkWordParts(w.parts, commands);
          }
        }
        for (const s of node.body) this.walkStatement(s, commands);
        this.walkRedirections(node.redirections, commands);
        break;
      case "CStyleFor":
        if (node.init) this.walkArithExpr(node.init.expression, commands);
        if (node.condition) {
          this.walkArithExpr(node.condition.expression, commands);
        }
        if (node.update) this.walkArithExpr(node.update.expression, commands);
        for (const s of node.body) this.walkStatement(s, commands);
        this.walkRedirections(node.redirections, commands);
        break;
      case "While":
      case "Until":
        for (const s of node.condition) this.walkStatement(s, commands);
        for (const s of node.body) this.walkStatement(s, commands);
        this.walkRedirections(node.redirections, commands);
        break;
      case "Case":
        this.walkWordParts(node.word.parts, commands);
        for (const item of node.items) {
          for (const pat of item.patterns) {
            this.walkWordParts(pat.parts, commands);
          }
          for (const s of item.body) this.walkStatement(s, commands);
        }
        this.walkRedirections(node.redirections, commands);
        break;
      case "Subshell":
      case "Group":
        for (const s of node.body) this.walkStatement(s, commands);
        this.walkRedirections(node.redirections, commands);
        break;
      case "ArithmeticCommand":
        this.walkArithExpr(node.expression.expression, commands);
        this.walkRedirections(node.redirections, commands);
        break;
      case "ConditionalCommand":
        this.walkCondExpr(node.expression, commands);
        this.walkRedirections(node.redirections, commands);
        break;
      case "FunctionDef":
        this.walkCommand(node.body, commands);
        this.walkRedirections(node.redirections, commands);
        break;
    }
  }

  private walkArithExpr(expr: ArithExpr, commands: Set<string>): void {
    switch (expr.type) {
      case "ArithBinary":
        this.walkArithExpr(expr.left, commands);
        this.walkArithExpr(expr.right, commands);
        break;
      case "ArithUnary":
        this.walkArithExpr(expr.operand, commands);
        break;
      case "ArithTernary":
        this.walkArithExpr(expr.condition, commands);
        this.walkArithExpr(expr.consequent, commands);
        this.walkArithExpr(expr.alternate, commands);
        break;
      case "ArithAssignment":
        if (expr.subscript) this.walkArithExpr(expr.subscript, commands);
        this.walkArithExpr(expr.value, commands);
        break;
      case "ArithDynamicAssignment":
        this.walkArithExpr(expr.target, commands);
        if (expr.subscript) this.walkArithExpr(expr.subscript, commands);
        this.walkArithExpr(expr.value, commands);
        break;
      case "ArithDynamicElement":
        this.walkArithExpr(expr.nameExpr, commands);
        this.walkArithExpr(expr.subscript, commands);
        break;
      case "ArithGroup":
      case "ArithNested":
        this.walkArithExpr(expr.expression, commands);
        break;
      case "ArithArrayElement":
        if (expr.index) this.walkArithExpr(expr.index, commands);
        break;
      case "ArithDoubleSubscript":
        this.walkArithExpr(expr.index, commands);
        break;
      case "ArithConcat":
        for (const p of expr.parts) this.walkArithExpr(p, commands);
        break;
      case "ArithCommandSubst":
        try {
          this.walkScript(parse(expr.command), commands);
        } catch (error) {
          rethrowFatalExecutionError(error);
          // Ignore malformed nested command text
        }
        break;
      case "ArithBracedExpansion":
        try {
          const parsed = parse(`: "\${${expr.content}}"`);
          const stmt = parsed.statements[0];
          const cmd = stmt?.pipelines[0]?.commands[0];
          if (cmd?.type === "SimpleCommand") {
            for (const arg of cmd.args) {
              this.walkWordParts(arg.parts, commands);
            }
          }
        } catch (error) {
          rethrowFatalExecutionError(error);
          // Ignore malformed parameter expansion text
        }
        break;
    }
  }

  private walkCondExpr(
    expr: ConditionalExpressionNode,
    commands: Set<string>,
  ): void {
    switch (expr.type) {
      case "CondBinary":
        this.walkWordParts(expr.left.parts, commands);
        this.walkWordParts(expr.right.parts, commands);
        break;
      case "CondUnary":
        this.walkWordParts(expr.operand.parts, commands);
        break;
      case "CondNot":
        this.walkCondExpr(expr.operand, commands);
        break;
      case "CondAnd":
      case "CondOr":
        this.walkCondExpr(expr.left, commands);
        this.walkCondExpr(expr.right, commands);
        break;
      case "CondGroup":
        this.walkCondExpr(expr.expression, commands);
        break;
      case "CondWord":
        this.walkWordParts(expr.word.parts, commands);
        break;
    }
  }

  private walkWordParts(parts: WordPart[], commands: Set<string>): void {
    for (const part of parts) {
      switch (part.type) {
        case "CommandSubstitution":
          this.walkScript(part.body, commands);
          break;
        case "ProcessSubstitution":
          this.walkScript(part.body, commands);
          break;
        case "DoubleQuoted":
          this.walkWordParts(part.parts, commands);
          break;
        case "ArithmeticExpansion":
          this.walkArithExpr(part.expression.expression, commands);
          break;
        case "BraceExpansion":
          for (const item of part.items) {
            if (item.type === "Word") {
              this.walkWordParts(item.word.parts, commands);
            }
          }
          break;
        case "ParameterExpansion":
          if (part.operation) {
            this.walkParameterOp(part.operation, commands);
          }
          break;
      }
    }
  }

  private walkParameterOp(
    op: NonNullable<
      import("../../ast/types.js").ParameterExpansionPart["operation"]
    >,
    commands: Set<string>,
  ): void {
    switch (op.type) {
      case "DefaultValue":
      case "AssignDefault":
      case "UseAlternative":
        this.walkWordParts(op.word.parts, commands);
        break;
      case "ErrorIfUnset":
        if (op.word) this.walkWordParts(op.word.parts, commands);
        break;
      case "Substring":
        this.walkArithExpr(op.offset.expression, commands);
        if (op.length) this.walkArithExpr(op.length.expression, commands);
        break;
      case "PatternRemoval":
        this.walkWordParts(op.pattern.parts, commands);
        break;
      case "PatternReplacement":
        this.walkWordParts(op.pattern.parts, commands);
        if (op.replacement) this.walkWordParts(op.replacement.parts, commands);
        break;
      case "CaseModification":
        if (op.pattern) this.walkWordParts(op.pattern.parts, commands);
        break;
      case "Indirection":
        if (op.innerOp) this.walkParameterOp(op.innerOp, commands);
        break;
    }
  }

  /**
   * Extract a static command name across literal, single-quoted, escaped,
   * and static-only double-quoted word parts (e.g. `'rm'`, `"rm"`, `\rm`,
   * `r'm'`). Returns null if any part requires runtime expansion.
   */
  private extractName(word: WordNode): string | null {
    if (word.parts.length === 0) return null;
    let name = "";
    for (const part of word.parts) {
      if (
        part.type === "Literal" ||
        part.type === "SingleQuoted" ||
        part.type === "Escaped"
      ) {
        name += part.value;
      } else if (part.type === "DoubleQuoted") {
        for (const inner of part.parts) {
          if (inner.type === "Literal" || inner.type === "Escaped") {
            name += inner.value;
          } else {
            return null;
          }
        }
      } else {
        return null;
      }
    }
    return name.length > 0 ? name : null;
  }
}
