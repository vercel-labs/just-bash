/**
 * Word Expansion with Glob Handling
 *
 * Handles the main word expansion flow including:
 * - Brace expansion
 * - Array and positional parameter expansion
 * - Word splitting
 * - Glob/pathname expansion
 */

import type {
  ArithExpr,
  ParameterExpansionPart,
  WordNode,
  WordPart,
} from "../../ast/types.js";
import { utf8ByteLength } from "../../encoding.js";
import { GlobExpander } from "../../shell/glob.js";
import { ExecutionLimitError, GlobError } from "../errors.js";
import { appendBoundedElements } from "../helpers/bounded-array.js";
import {
  getIfs,
  getIfsSeparator,
  isIfsEmpty,
  splitByIfsForExpansion,
  splitByIfsForExpansionEx,
} from "../helpers/ifs.js";
import {
  getNamerefTarget,
  isNameref,
  resolveNameref,
} from "../helpers/nameref.js";
import type { InterpreterContext } from "../types.js";
import { analyzeWordParts } from "./analysis.js";
import {
  handleArrayPatternRemoval,
  handleArrayPatternReplacement,
} from "./array-pattern-ops.js";
import {
  handleArrayDefaultValue,
  handleArrayPatternWithPrefixSuffix,
  handleArrayWithPrefixSuffix,
} from "./array-prefix-suffix.js";
import {
  handleArraySlicing,
  handleArrayTransform,
} from "./array-slice-transform.js";
import {
  handleNamerefArrayExpansion,
  handleSimpleArrayExpansion,
} from "./array-word-expansion.js";
import {
  escapeGlobChars,
  hasGlobPattern,
  unescapeGlobPattern,
} from "./glob-escape.js";
import {
  handleIndirectArrayExpansion,
  handleIndirectInAlternative,
  handleIndirectionWithInnerAlternative,
} from "./indirect-expansion.js";
import { prepareCaseModification } from "./parameter-ops.js";
import { getVarNamesWithPrefix } from "./pattern-removal.js";
import {
  getPositionalParams,
  handlePositionalPatternRemoval,
  handlePositionalPatternReplacement,
  handlePositionalSlicing,
  handleSimplePositionalExpansion,
} from "./positional-params.js";
import { applyTildeExpansion } from "./tilde.js";
import {
  handleUnquotedArrayKeys,
  handleUnquotedArrayPatternRemoval,
  handleUnquotedArrayPatternReplacement,
  handleUnquotedPositionalPatternRemoval,
  handleUnquotedPositionalSlicing,
  handleUnquotedPositionalWithPrefixSuffix,
  handleUnquotedSimpleArray,
  handleUnquotedSimplePositional,
  handleUnquotedVarNamePrefix,
} from "./unquoted-expansion.js";
import { getArrayElements } from "./variable.js";
import { shouldUseOperationWord } from "./word-split.js";

/**
 * Dependencies injected to avoid circular imports
 */
export interface WordGlobExpansionDeps {
  expandWordAsync: (ctx: InterpreterContext, word: WordNode) => Promise<string>;
  expandWordForGlobbing: (
    ctx: InterpreterContext,
    word: WordNode,
  ) => Promise<string>;
  expandWordWithBracesAsync: (
    ctx: InterpreterContext,
    word: WordNode,
  ) => Promise<string[] | null>;
  expandBracesInPartsAsync: (
    ctx: InterpreterContext,
    parts: WordPart[],
    preserveParts: boolean,
  ) => Promise<(string | WordPart)[][]>;
  expandWordPartsAsync: (
    ctx: InterpreterContext,
    parts: WordPart[],
    inDoubleQuotes?: boolean,
  ) => Promise<string>;
  expandPart: (
    ctx: InterpreterContext,
    part: WordPart,
    inDoubleQuotes?: boolean,
  ) => Promise<string>;
  expandParameterAsync: (
    ctx: InterpreterContext,
    part: ParameterExpansionPart,
    inDoubleQuotes?: boolean,
    expandSelectedWord?: WordGlobExpansionDeps["expandWordPartsAsync"],
  ) => Promise<string>;
  hasBraceExpansion: (parts: WordPart[]) => boolean;
  evaluateArithmetic: (
    ctx: InterpreterContext,
    expr: ArithExpr,
    isExpansionContext?: boolean,
  ) => Promise<number>;
  buildIfsCharClassPattern: (ifsChars: string) => string;
  smartWordSplit: (
    ctx: InterpreterContext,
    wordParts: WordPart[],
    ifsChars: string,
    ifsPattern: string,
    expandPart: (ctx: InterpreterContext, part: WordPart) => Promise<string>,
  ) => Promise<string[]>;
}

/**
 * Main word expansion function that handles all expansion types and glob matching.
 */
export async function expandWordWithGlobImpl(
  ctx: InterpreterContext,
  word: WordNode,
  deps: WordGlobExpansionDeps,
): Promise<{ values: string[]; quoted: boolean }> {
  ctx.coverage?.hit("bash:expansion:word_glob");
  const wordParts = word.parts;
  const {
    hasQuoted,
    hasCommandSub,
    hasArrayVar,
    hasArrayAtExpansion,
    hasParamExpansion,
    hasVarNamePrefixExpansion,
    hasIndirection,
  } = analyzeWordParts(wordParts);

  if (hasQuotedCaseModification(ctx, wordParts)) {
    const hasBraces = deps.hasBraceExpansion(wordParts);
    const alternatives = hasBraces
      ? await deps.expandBracesInPartsAsync(ctx, wordParts, true)
      : [wordParts];
    const values: string[] = [];
    for (const alternative of alternatives) {
      const parts = alternative.map(
        (part): WordPart =>
          typeof part === "string" ? { type: "Literal", value: part } : part,
      );
      appendBoundedElements(
        values,
        await expandQuotedCaseModification(
          ctx,
          hasBraces ? expandBraceTildePrefix(ctx, parts) : parts,
          deps,
        ),
        ctx.limits.maxArrayElements,
        "word expansion",
      );
    }
    return { values, quoted: true };
  }

  // Handle brace expansion first (produces multiple values)
  const hasBraces = deps.hasBraceExpansion(wordParts);
  const braceExpanded = hasBraces
    ? await deps.expandWordWithBracesAsync(ctx, word)
    : null;

  if (braceExpanded && braceExpanded.length > 1) {
    return handleBraceExpansionResults(ctx, braceExpanded, hasQuoted);
  }

  // Handle array expansion special cases
  const arrayResult = await handleArrayExpansionCases(
    ctx,
    wordParts,
    hasArrayAtExpansion,
    hasVarNamePrefixExpansion,
    hasIndirection,
    deps,
  );
  if (arrayResult !== null) {
    return arrayResult;
  }

  // Handle positional parameter expansion special cases
  const positionalResult = await handlePositionalExpansionCases(
    ctx,
    wordParts,
    deps,
  );
  if (positionalResult !== null) {
    return positionalResult;
  }

  // Handle unquoted expansion special cases
  const unquotedResult = await handleUnquotedExpansionCases(
    ctx,
    wordParts,
    deps,
  );
  if (unquotedResult !== null) {
    return unquotedResult;
  }

  // Handle mixed word parts with word-producing expansions
  const mixedWordResult = await expandMixedWordParts(
    ctx,
    wordParts,
    deps.expandPart,
  );
  if (mixedWordResult !== null) {
    return applyGlobToValues(ctx, mixedWordResult);
  }

  // Word splitting based on IFS
  if (
    (hasCommandSub || hasArrayVar || hasParamExpansion) &&
    !isIfsEmpty(ctx.state.env)
  ) {
    const ifsChars = getIfs(ctx.state.env);
    const ifsPattern = deps.buildIfsCharClassPattern(ifsChars);
    const splitResult = await deps.smartWordSplit(
      ctx,
      wordParts,
      ifsChars,
      ifsPattern,
      deps.expandPart,
    );
    return applyGlobToValues(ctx, splitResult);
  }

  const value = await deps.expandWordAsync(ctx, word);
  return handleFinalGlobExpansion(
    ctx,
    word,
    wordParts,
    value,
    hasQuoted,
    deps.expandWordForGlobbing,
  );
}

/**
 * Handle brace expansion results with glob expansion
 */
async function handleBraceExpansionResults(
  ctx: InterpreterContext,
  braceExpanded: string[],
  hasQuoted: boolean,
): Promise<{ values: string[]; quoted: boolean }> {
  const allValues: string[] = [];
  for (const value of braceExpanded) {
    if (!hasQuoted && value === "") {
      continue;
    }
    if (
      !hasQuoted &&
      !ctx.state.options.noglob &&
      hasGlobPattern(value, ctx.state.shoptOptions.extglob)
    ) {
      const matches = await expandGlobPattern(ctx, value);
      appendBoundedElements(
        allValues,
        matches,
        ctx.limits.maxArrayElements,
        "brace/glob expansion",
      );
    } else {
      allValues.push(value);
    }
  }
  return { values: allValues, quoted: false };
}

/**
 * Handle array expansion special cases
 */
async function handleArrayExpansionCases(
  ctx: InterpreterContext,
  wordParts: WordPart[],
  hasArrayAtExpansion: boolean,
  hasVarNamePrefixExpansion: boolean,
  hasIndirection: boolean,
  deps: WordGlobExpansionDeps,
): Promise<{ values: string[]; quoted: boolean } | null> {
  // Simple array expansion "${a[@]}"
  if (hasArrayAtExpansion) {
    const simpleArrayResult = handleSimpleArrayExpansion(ctx, wordParts);
    if (simpleArrayResult !== null) {
      return simpleArrayResult;
    }
  }

  // Nameref pointing to array[@]
  {
    const namerefArrayResult = handleNamerefArrayExpansion(ctx, wordParts);
    if (namerefArrayResult !== null) {
      return namerefArrayResult;
    }
  }

  // Array default/alternative values
  {
    const arrayDefaultResult = await handleArrayDefaultValue(ctx, wordParts);
    if (arrayDefaultResult !== null) {
      return arrayDefaultResult;
    }
  }

  // Array pattern with prefix/suffix
  {
    const arrayPatternPrefixSuffixResult =
      await handleArrayPatternWithPrefixSuffix(
        ctx,
        wordParts,
        hasArrayAtExpansion,
        deps.expandPart,
        deps.expandWordPartsAsync,
      );
    if (arrayPatternPrefixSuffixResult !== null) {
      return arrayPatternPrefixSuffixResult;
    }
  }

  // Array with prefix/suffix
  {
    const arrayPrefixSuffixResult = await handleArrayWithPrefixSuffix(
      ctx,
      wordParts,
      hasArrayAtExpansion,
      deps.expandPart,
    );
    if (arrayPrefixSuffixResult !== null) {
      return arrayPrefixSuffixResult;
    }
  }

  // Array slicing
  {
    const arraySlicingResult = await handleArraySlicing(
      ctx,
      wordParts,
      deps.evaluateArithmetic,
    );
    if (arraySlicingResult !== null) {
      return arraySlicingResult;
    }
  }

  // Array transform operations
  {
    const arrayTransformResult = handleArrayTransform(ctx, wordParts);
    if (arrayTransformResult !== null) {
      return arrayTransformResult;
    }
  }

  // Array pattern replacement
  {
    const arrayPatReplResult = await handleArrayPatternReplacement(
      ctx,
      wordParts,
      deps.expandWordPartsAsync,
      deps.expandPart,
    );
    if (arrayPatReplResult !== null) {
      return arrayPatReplResult;
    }
  }

  // Array pattern removal
  {
    const arrayPatRemResult = await handleArrayPatternRemoval(
      ctx,
      wordParts,
      deps.expandWordPartsAsync,
      deps.expandPart,
    );
    if (arrayPatRemResult !== null) {
      return arrayPatRemResult;
    }
  }

  // Variable name prefix expansion
  if (
    hasVarNamePrefixExpansion &&
    wordParts.length === 1 &&
    wordParts[0].type === "DoubleQuoted"
  ) {
    const result = handleVarNamePrefixExpansion(ctx, wordParts);
    if (result !== null) {
      return result;
    }
  }

  // Indirect array expansion
  {
    const indirectArrayResult = await handleIndirectArrayExpansion(
      ctx,
      wordParts,
      hasIndirection,
      deps.expandParameterAsync,
      deps.expandWordPartsAsync,
    );
    if (indirectArrayResult !== null) {
      return indirectArrayResult;
    }
  }

  // Indirect in alternative
  {
    const indirectInAltResult = await handleIndirectInAlternative(
      ctx,
      wordParts,
    );
    if (indirectInAltResult !== null) {
      return indirectInAltResult;
    }
  }

  // Indirection with inner alternative
  {
    const indirectionWithInnerResult =
      await handleIndirectionWithInnerAlternative(ctx, wordParts);
    if (indirectionWithInnerResult !== null) {
      return indirectionWithInnerResult;
    }
  }

  return null;
}

/**
 * Handle variable name prefix expansion inside double quotes
 */
function handleVarNamePrefixExpansion(
  ctx: InterpreterContext,
  wordParts: WordPart[],
): { values: string[]; quoted: boolean } | null {
  const dqPart = wordParts[0];
  if (dqPart.type !== "DoubleQuoted") return null;

  // Handle "${!prefix@}" and "${!prefix*}"
  if (
    dqPart.parts.length === 1 &&
    dqPart.parts[0].type === "ParameterExpansion" &&
    dqPart.parts[0].operation?.type === "VarNamePrefix"
  ) {
    const op = dqPart.parts[0].operation;
    const matchingVars = getVarNamesWithPrefix(ctx, op.prefix);

    if (op.star) {
      return {
        values: [matchingVars.join(getIfsSeparator(ctx.state.env))],
        quoted: true,
      };
    }
    return { values: matchingVars, quoted: true };
  }

  // Handle "${!arr[@]}" and "${!arr[*]}"
  if (
    dqPart.parts.length === 1 &&
    dqPart.parts[0].type === "ParameterExpansion" &&
    dqPart.parts[0].operation?.type === "ArrayKeys"
  ) {
    const op = dqPart.parts[0].operation;
    const elements = getArrayElements(ctx, op.array);
    const keys = elements.map(([k]) => String(k));

    if (op.star) {
      return {
        values: [keys.join(getIfsSeparator(ctx.state.env))],
        quoted: true,
      };
    }
    return { values: keys, quoted: true };
  }

  return null;
}

/**
 * Handle positional parameter expansion special cases
 */
async function handlePositionalExpansionCases(
  ctx: InterpreterContext,
  wordParts: WordPart[],
  deps: WordGlobExpansionDeps,
): Promise<{ values: string[]; quoted: boolean } | null> {
  // Positional slicing
  {
    const positionalSlicingResult = await handlePositionalSlicing(
      ctx,
      wordParts,
      deps.evaluateArithmetic,
      deps.expandPart,
    );
    if (positionalSlicingResult !== null) {
      return positionalSlicingResult;
    }
  }

  // Positional pattern replacement
  {
    const positionalPatReplResult = await handlePositionalPatternReplacement(
      ctx,
      wordParts,
      deps.expandPart,
      deps.expandWordPartsAsync,
    );
    if (positionalPatReplResult !== null) {
      return positionalPatReplResult;
    }
  }

  // Positional pattern removal
  {
    const positionalPatRemResult = await handlePositionalPatternRemoval(
      ctx,
      wordParts,
      deps.expandPart,
      deps.expandWordPartsAsync,
    );
    if (positionalPatRemResult !== null) {
      return positionalPatRemResult;
    }
  }

  // Simple positional expansion
  {
    const simplePositionalResult = await handleSimplePositionalExpansion(
      ctx,
      wordParts,
      deps.expandPart,
    );
    if (simplePositionalResult !== null) {
      return simplePositionalResult;
    }
  }

  return null;
}

const arrayListParameter = /^([a-zA-Z_][a-zA-Z0-9_]*)\[([@*])\]$/;

function isQuotedListParameter(part: WordPart): part is ParameterExpansionPart {
  return (
    part.type === "ParameterExpansion" &&
    (part.operation?.type === "ArrayKeys" ||
      part.operation?.type === "Indirection" ||
      part.operation?.type === "VarNamePrefix" ||
      part.parameter === "@" ||
      part.parameter === "*" ||
      arrayListParameter.test(part.parameter))
  );
}

// Leave scalar references and indirection on a nameref to the normal handlers.
function resolveQuotedList(ctx: InterpreterContext, part: WordPart): WordPart {
  if (part.type !== "ParameterExpansion") return part;
  const { parameter, operation } = part;
  if (!operation) {
    const target = getNamerefTarget(ctx, parameter);
    if (target && arrayListParameter.test(target)) {
      return { type: "ParameterExpansion", parameter: target, operation };
    }
  } else if (
    operation.type === "Indirection" &&
    operation.innerOp?.type === "CaseModification" &&
    !isNameref(ctx, parameter)
  ) {
    const target = ctx.state.env.get(parameter);
    if (
      target &&
      (target === "@" || target === "*" || arrayListParameter.test(target))
    ) {
      return {
        type: "ParameterExpansion",
        parameter: target,
        operation: operation.innerOp,
      };
    }
  }
  return part;
}

async function expandQuotedListParameter(
  ctx: InterpreterContext,
  part: ParameterExpansionPart,
  deps: WordGlobExpansionDeps,
  maxBytes: number,
): Promise<string[]> {
  if (part.operation && part.operation.type !== "CaseModification") {
    // Reuse standalone quoted expansion to preserve the adjacent operation's words.
    const quoted: WordNode = {
      type: "Word",
      parts: [{ type: "DoubleQuoted", parts: [part] }],
    };
    return (await expandWordWithGlobImpl(ctx, quoted, deps)).values;
  }

  const array = arrayListParameter.exec(part.parameter);
  let values: string[];
  if (array) {
    const name = resolveNameref(ctx, array[1]) ?? array[1];
    if (name.includes("[")) {
      values = [];
    } else {
      values = getArrayElements(ctx, name).map(([, value]) => value);
      const scalar = ctx.state.env.get(name);
      if (values.length === 0 && scalar !== undefined) values = [scalar];
    }
  } else {
    values = getPositionalParams(ctx);
  }

  if (values.length > ctx.limits.maxArrayElements) {
    throw new ExecutionLimitError(
      `case modification: array element limit exceeded (${ctx.limits.maxArrayElements})`,
      "array_elements",
    );
  }

  const transform =
    part.operation?.type === "CaseModification"
      ? await prepareCaseModification(
          ctx,
          part.operation,
          deps.expandWordPartsAsync,
          deps.expandParameterAsync,
          true,
        )
      : undefined;
  const join = (array?.[2] ?? part.parameter) === "*";
  const separator = join ? getIfsSeparator(ctx.state.env) : "";
  let bytes = utf8ByteLength(separator) * Math.max(0, values.length - 1);
  for (let i = 0; i < values.length; i++) {
    if (transform) values[i] = transform(values[i]);
    bytes += utf8ByteLength(values[i]);
    checkCaseExpansionLength(ctx, bytes, maxBytes);
  }
  return join ? [values.join(separator)] : values;
}

function checkCaseExpansionLength(
  ctx: InterpreterContext,
  bytes: number,
  maxBytes = ctx.limits.maxStringLength,
): void {
  if (bytes > maxBytes) {
    throw new ExecutionLimitError(
      `case modification: string length limit exceeded (${ctx.limits.maxStringLength} bytes)`,
      "string_length",
    );
  }
}

/** Expand a tilde prefix assembled by braces while preserving later quoting. */
function expandBraceTildePrefix(
  ctx: InterpreterContext,
  parts: WordPart[],
): WordPart[] {
  const first = parts[0];
  if (first?.type !== "Literal" || !first.value.startsWith("~")) return parts;

  let prefix = "";
  for (const [index, part] of parts.entries()) {
    if (part.type !== "Literal") return parts;
    const slash = part.value.indexOf("/");
    if (slash === -1) {
      prefix += part.value;
      continue;
    }
    prefix += part.value.slice(0, slash);
    const home = applyTildeExpansion(ctx, prefix);
    if (home === prefix) return parts;
    return [
      { type: "SingleQuoted", value: home },
      { type: "Literal", value: part.value.slice(slash) },
      ...parts.slice(index + 1),
    ];
  }
  const home = applyTildeExpansion(ctx, prefix);
  return home === prefix ? parts : [{ type: "SingleQuoted", value: home }];
}

export function hasQuotedCaseModification(
  ctx: InterpreterContext,
  parts: WordPart[],
  quoted = false,
): boolean {
  return parts.some((part) => {
    if (part.type === "BraceExpansion") {
      return part.items.some(
        (item) =>
          item.type === "Word" &&
          hasQuotedCaseModification(ctx, item.word.parts, quoted),
      );
    }
    if (part.type === "DoubleQuoted") {
      return hasQuotedCaseModification(ctx, part.parts, true);
    }
    if (part.type !== "ParameterExpansion") return false;
    const op = part.operation;
    if (
      (op?.type === "DefaultValue" || op?.type === "UseAlternative") &&
      op.word
    ) {
      return hasQuotedCaseModification(ctx, op.word.parts, quoted);
    }
    if (!quoted) return false;
    const list = resolveQuotedList(ctx, part);
    return (
      isQuotedListParameter(list) && list.operation?.type === "CaseModification"
    );
  });
}

/** Stitch neighboring expansions by joining the last word to the next first word. */
async function expandQuotedCaseModification(
  ctx: InterpreterContext,
  wordParts: WordPart[],
  deps: WordGlobExpansionDeps,
): Promise<string[]> {
  const words: { value: string; globPattern: string; hasGlob: boolean }[] = [];
  let bytes = 0;
  let startsNewWord = false;
  const append = (
    values: string[],
    quoted: boolean,
    patternOverride?: string,
  ) => {
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      bytes += utf8ByteLength(value);
      checkCaseExpansionLength(ctx, bytes);
      const globPattern =
        patternOverride ?? (quoted ? escapeGlobChars(value) : value);
      const hasGlob =
        !quoted && hasGlobPattern(globPattern, ctx.state.shoptOptions.extglob);
      const last = words[words.length - 1];
      if (i === 0 && last && !startsNewWord) {
        last.value += value;
        last.globPattern += globPattern;
        last.hasGlob ||= hasGlob;
      } else {
        appendBoundedElements(
          words,
          [{ value, globPattern, hasGlob }],
          ctx.limits.maxArrayElements,
          "word expansion",
        );
      }
    }
    if (values.length > 0) startsNewWord = false;
  };

  const appendUnquoted = (value: string) => {
    const split = splitByIfsForExpansionEx(
      value,
      getIfs(ctx.state.env),
      ctx.limits.maxArrayElements,
    );
    // In a composed word, leading IFS whitespace and the adjacent
    // non-whitespace delimiter form a single boundary.
    if (split.hadLeadingDelimiter && split.words[0] === "") split.words.shift();
    startsNewWord ||= split.hadLeadingDelimiter;
    append(split.words, false);
    startsNewWord ||= split.hadTrailingDelimiter;
  };

  const appendPart = async (
    part: WordPart,
    quoted = false,
  ): Promise<"emptyList" | undefined> => {
    if (part.type === "DoubleQuoted" && part.parts.length) {
      // Only a list that actually produced zero arguments suppresses an empty field.
      let emptyList = false;
      for (const inner of part.parts) {
        if ((await appendPart(inner, true)) === "emptyList") emptyList = true;
      }
      if (!emptyList && (startsNewWord || words.length === 0)) {
        append([""], true);
      }
      return;
    }

    // Let the parameter handler choose the operand, but keep its parts
    // so a selected list or quoted string is never flattened into one scalar.
    if (
      part.type === "ParameterExpansion" &&
      (part.operation?.type === "DefaultValue" ||
        part.operation?.type === "UseAlternative")
    ) {
      if (quoted && isQuotedListParameter(part)) {
        // Test the joined value of a quoted star, including a single empty argument.
        const selected = await shouldUseOperationWord(ctx, part);
        if (!selected) return appendPart({ ...part, operation: null }, true);
        for (const inner of selected) await appendPart(inner, true);
        return;
      }
      let selected: WordPart[] | undefined;
      const value = await deps.expandParameterAsync(
        ctx,
        part,
        quoted,
        async (_, parts) => {
          selected = parts;
          return "";
        },
      );
      if (selected) {
        for (const inner of selected) {
          if (!quoted && inner.type === "Literal") appendUnquoted(inner.value);
          else await appendPart(inner, quoted);
        }
      } else if (isQuotedListParameter(part)) {
        if (part.operation.type === "DefaultValue") {
          await appendPart({ ...part, operation: null }, quoted);
        }
      } else if (quoted) {
        if (value) append([value], true);
      } else {
        appendUnquoted(value);
      }
      return;
    }

    if (quoted) {
      const list = resolveQuotedList(ctx, part);
      if (isQuotedListParameter(list)) {
        const values = await expandQuotedListParameter(
          ctx,
          list,
          deps,
          ctx.limits.maxStringLength - bytes,
        );
        if (!values.length) return "emptyList";
        // An empty joined string behaves like a scalar within this quote.
        if (
          values.length === 1 &&
          values[0] === "" &&
          (list.parameter === "*" || list.parameter.endsWith("[*]"))
        ) {
          return;
        }
        append(values, true);
      } else {
        const value = await deps.expandPart(ctx, part, true);
        if (value) append([value], true);
      }
    } else if (part.type === "Glob") {
      const pattern = await deps.expandWordForGlobbing(ctx, {
        type: "Word",
        parts: [part],
      });
      append([unescapeGlobPattern(pattern)], false, pattern);
    } else if (
      isQuotedListParameter(part) &&
      !part.operation &&
      (part.parameter === "@" || part.parameter.endsWith("[@]"))
    ) {
      const values = await expandQuotedListParameter(
        ctx,
        part,
        deps,
        ctx.limits.maxStringLength - bytes,
      );
      for (let i = 0; i < values.length; i++) {
        if (i > 0) startsNewWord = true;
        appendUnquoted(values[i]);
      }
    } else {
      const value = await deps.expandPart(ctx, part);
      if (
        part.type === "DoubleQuoted" ||
        part.type === "SingleQuoted" ||
        part.type === "Escaped" ||
        part.type === "TildeExpansion"
      ) {
        append([value], true);
      } else if (part.type === "Literal") {
        append([value], false);
      } else {
        appendUnquoted(value);
      }
    }
  };
  for (const part of wordParts) await appendPart(part);

  const expanded: string[] = [];
  for (const { value, globPattern, hasGlob } of words) {
    if (!hasGlob || ctx.state.options.noglob) {
      appendBoundedElements(
        expanded,
        [value],
        ctx.limits.maxArrayElements,
        "glob expansion",
      );
      continue;
    }
    const matches = await expandGlobPattern(ctx, globPattern);
    appendBoundedElements(
      expanded,
      matches.length === 1 && matches[0] === globPattern ? [value] : matches,
      ctx.limits.maxArrayElements,
      "glob expansion",
    );
  }
  return expanded;
}

/**
 * Handle unquoted expansion special cases
 */
async function handleUnquotedExpansionCases(
  ctx: InterpreterContext,
  wordParts: WordPart[],
  deps: WordGlobExpansionDeps,
): Promise<{ values: string[]; quoted: boolean } | null> {
  // Unquoted array pattern replacement
  {
    const unquotedArrayPatReplResult =
      await handleUnquotedArrayPatternReplacement(
        ctx,
        wordParts,
        deps.expandWordPartsAsync,
        deps.expandPart,
      );
    if (unquotedArrayPatReplResult !== null) {
      return unquotedArrayPatReplResult;
    }
  }

  // Unquoted array pattern removal
  {
    const unquotedArrayPatRemResult = await handleUnquotedArrayPatternRemoval(
      ctx,
      wordParts,
      deps.expandWordPartsAsync,
      deps.expandPart,
    );
    if (unquotedArrayPatRemResult !== null) {
      return unquotedArrayPatRemResult;
    }
  }

  // Unquoted positional pattern removal
  {
    const unquotedPosPatRemResult =
      await handleUnquotedPositionalPatternRemoval(
        ctx,
        wordParts,
        deps.expandWordPartsAsync,
        deps.expandPart,
      );
    if (unquotedPosPatRemResult !== null) {
      return unquotedPosPatRemResult;
    }
  }

  // Unquoted positional slicing
  {
    const unquotedSliceResult = await handleUnquotedPositionalSlicing(
      ctx,
      wordParts,
      deps.evaluateArithmetic,
      deps.expandPart,
    );
    if (unquotedSliceResult !== null) {
      return unquotedSliceResult;
    }
  }

  // Unquoted simple positional
  {
    const unquotedSimplePositionalResult = await handleUnquotedSimplePositional(
      ctx,
      wordParts,
    );
    if (unquotedSimplePositionalResult !== null) {
      return unquotedSimplePositionalResult;
    }
  }

  // Unquoted simple array
  {
    const unquotedSimpleArrayResult = await handleUnquotedSimpleArray(
      ctx,
      wordParts,
    );
    if (unquotedSimpleArrayResult !== null) {
      return unquotedSimpleArrayResult;
    }
  }

  // Unquoted variable name prefix
  {
    const unquotedVarNamePrefixResult = handleUnquotedVarNamePrefix(
      ctx,
      wordParts,
    );
    if (unquotedVarNamePrefixResult !== null) {
      return unquotedVarNamePrefixResult;
    }
  }

  // Unquoted array keys
  {
    const unquotedArrayKeysResult = handleUnquotedArrayKeys(ctx, wordParts);
    if (unquotedArrayKeysResult !== null) {
      return unquotedArrayKeysResult;
    }
  }

  // Unquoted positional with prefix/suffix
  {
    const unquotedPrefixSuffixResult =
      await handleUnquotedPositionalWithPrefixSuffix(
        ctx,
        wordParts,
        deps.expandPart,
      );
    if (unquotedPrefixSuffixResult !== null) {
      return unquotedPrefixSuffixResult;
    }
  }

  return null;
}

/**
 * Find word-producing expansion in a part
 */
function findWordProducingExpansion(
  part: WordPart,
):
  | { type: "array"; name: string; atIndex: number; isStar: boolean }
  | { type: "positional"; atIndex: number; isStar: boolean }
  | null {
  if (part.type !== "DoubleQuoted") return null;

  for (let i = 0; i < part.parts.length; i++) {
    const inner = part.parts[i];
    if (inner.type !== "ParameterExpansion") continue;
    if (inner.operation) continue;

    const arrayMatch = inner.parameter.match(
      /^([a-zA-Z_][a-zA-Z0-9_]*)\[([@*])\]$/,
    );
    if (arrayMatch) {
      return {
        type: "array",
        name: arrayMatch[1],
        atIndex: i,
        isStar: arrayMatch[2] === "*",
      };
    }

    if (inner.parameter === "@" || inner.parameter === "*") {
      return {
        type: "positional",
        atIndex: i,
        isStar: inner.parameter === "*",
      };
    }
  }
  return null;
}

/**
 * Expand a DoubleQuoted part with word-producing expansion
 */
async function expandDoubleQuotedWithWordProducing(
  ctx: InterpreterContext,
  part: WordPart & { type: "DoubleQuoted" },
  info:
    | { type: "array"; name: string; atIndex: number; isStar: boolean }
    | { type: "positional"; atIndex: number; isStar: boolean },
  expandPart: (ctx: InterpreterContext, part: WordPart) => Promise<string>,
): Promise<string[]> {
  let prefix = "";
  for (let i = 0; i < info.atIndex; i++) {
    prefix += await expandPart(ctx, part.parts[i]);
  }

  let suffix = "";
  for (let i = info.atIndex + 1; i < part.parts.length; i++) {
    suffix += await expandPart(ctx, part.parts[i]);
  }

  let values: string[];
  if (info.type === "array") {
    const elements = getArrayElements(ctx, info.name);
    values = elements.map(([, v]) => v);
    if (values.length === 0) {
      const scalarValue = ctx.state.env.get(info.name);
      if (scalarValue !== undefined) {
        values = [scalarValue];
      }
    }
  } else {
    const numParams = Number.parseInt(ctx.state.env.get("#") || "0", 10);
    values = [];
    for (let i = 1; i <= numParams; i++) {
      values.push(ctx.state.env.get(String(i)) || "");
    }
  }

  if (info.isStar) {
    const ifsSep = getIfsSeparator(ctx.state.env);
    const joined = values.join(ifsSep);
    return [prefix + joined + suffix];
  }

  if (values.length === 0) {
    const combined = prefix + suffix;
    return combined ? [combined] : [];
  }

  if (values.length === 1) {
    return [prefix + values[0] + suffix];
  }

  return [
    prefix + values[0],
    ...values.slice(1, -1),
    values[values.length - 1] + suffix,
  ];
}

/**
 * Expand mixed word parts with word-producing expansions
 */
async function expandMixedWordParts(
  ctx: InterpreterContext,
  wordParts: WordPart[],
  expandPart: (ctx: InterpreterContext, part: WordPart) => Promise<string>,
): Promise<string[] | null> {
  if (wordParts.length < 2) return null;

  let hasWordProducing = false;
  for (const part of wordParts) {
    if (findWordProducingExpansion(part)) {
      hasWordProducing = true;
      break;
    }
  }
  if (!hasWordProducing) return null;

  const ifsChars = getIfs(ctx.state.env);
  const ifsEmpty = isIfsEmpty(ctx.state.env);

  const partWords: string[][] = [];

  for (const part of wordParts) {
    const wpInfo = findWordProducingExpansion(part);

    if (wpInfo && part.type === "DoubleQuoted") {
      const words = await expandDoubleQuotedWithWordProducing(
        ctx,
        part,
        wpInfo,
        expandPart,
      );
      partWords.push(words);
    } else if (part.type === "DoubleQuoted" || part.type === "SingleQuoted") {
      const value = await expandPart(ctx, part);
      partWords.push([value]);
    } else if (part.type === "Literal") {
      partWords.push([part.value]);
    } else if (part.type === "ParameterExpansion") {
      const value = await expandPart(ctx, part);
      if (ifsEmpty) {
        partWords.push(value ? [value] : []);
      } else {
        const split = splitByIfsForExpansion(
          value,
          ifsChars,
          ctx.limits.maxArrayElements,
        );
        partWords.push(split);
      }
    } else {
      const value = await expandPart(ctx, part);
      if (ifsEmpty) {
        partWords.push(value ? [value] : []);
      } else {
        const split = splitByIfsForExpansion(
          value,
          ifsChars,
          ctx.limits.maxArrayElements,
        );
        partWords.push(split);
      }
    }
  }

  const result: string[] = [];

  for (const words of partWords) {
    if (words.length === 0) {
      continue;
    }

    if (result.length === 0) {
      appendBoundedElements(
        result,
        words,
        ctx.limits.maxArrayElements,
        "word expansion",
      );
    } else {
      const lastIdx = result.length - 1;
      result[lastIdx] = result[lastIdx] + words[0];
      for (let j = 1; j < words.length; j++) {
        result.push(words[j]);
      }
    }
  }

  return result;
}

/**
 * Apply glob expansion to values
 */
async function applyGlobToValues(
  ctx: InterpreterContext,
  values: string[],
): Promise<{ values: string[]; quoted: boolean }> {
  if (ctx.state.options.noglob) {
    return { values, quoted: false };
  }

  const expandedValues: string[] = [];
  for (const v of values) {
    if (hasGlobPattern(v, ctx.state.shoptOptions.extglob)) {
      const matches = await expandGlobPattern(ctx, v);
      appendBoundedElements(
        expandedValues,
        matches,
        ctx.limits.maxArrayElements,
        "glob expansion",
      );
    } else {
      expandedValues.push(v);
    }
  }
  return { values: expandedValues, quoted: false };
}

/**
 * Expand a glob pattern
 */
async function expandGlobPattern(
  ctx: InterpreterContext,
  pattern: string,
): Promise<string[]> {
  const globExpander = new GlobExpander(ctx.fs, ctx.state.cwd, ctx.state.env, {
    globstar: ctx.state.shoptOptions.globstar,
    nullglob: ctx.state.shoptOptions.nullglob,
    failglob: ctx.state.shoptOptions.failglob,
    dotglob: ctx.state.shoptOptions.dotglob,
    extglob: ctx.state.shoptOptions.extglob,
    globskipdots: ctx.state.shoptOptions.globskipdots,
    maxGlobOperations: ctx.limits.maxGlobOperations,
    consumeOperation: () =>
      ctx.executionScope.consumeLimited(
        "glob_operations",
        1,
        ctx.limits.maxGlobOperations,
        "glob expansion",
      ),
  });
  const matches = await globExpander.expand(pattern);
  if (matches.length > 0) {
    return matches;
  }
  if (globExpander.hasFailglob()) {
    throw new GlobError(pattern);
  }
  if (globExpander.hasNullglob()) {
    return [];
  }
  return [pattern];
}

/**
 * Handle final glob expansion after word expansion
 */
async function handleFinalGlobExpansion(
  ctx: InterpreterContext,
  word: WordNode,
  wordParts: WordPart[],
  value: string,
  hasQuoted: boolean,
  expandWordForGlobbing: (
    ctx: InterpreterContext,
    word: WordNode,
  ) => Promise<string>,
): Promise<{ values: string[]; quoted: boolean }> {
  const hasGlobParts = wordParts.some((p) => p.type === "Glob");

  if (!ctx.state.options.noglob && hasGlobParts) {
    const globPattern = await expandWordForGlobbing(ctx, word);

    if (hasGlobPattern(globPattern, ctx.state.shoptOptions.extglob)) {
      const matches = await expandGlobPattern(ctx, globPattern);
      if (matches.length > 0 && matches[0] !== globPattern) {
        return { values: matches, quoted: false };
      }
      if (matches.length === 0) {
        return { values: [], quoted: false };
      }
    }

    const unescapedValue = unescapeGlobPattern(value);
    if (!isIfsEmpty(ctx.state.env)) {
      const ifsChars = getIfs(ctx.state.env);
      const splitValues = splitByIfsForExpansion(
        unescapedValue,
        ifsChars,
        ctx.limits.maxArrayElements,
      );
      return { values: splitValues, quoted: false };
    }
    return { values: [unescapedValue], quoted: false };
  }

  if (
    !hasQuoted &&
    !ctx.state.options.noglob &&
    hasGlobPattern(value, ctx.state.shoptOptions.extglob)
  ) {
    const globPattern = await expandWordForGlobbing(ctx, word);

    if (hasGlobPattern(globPattern, ctx.state.shoptOptions.extglob)) {
      const matches = await expandGlobPattern(ctx, globPattern);
      if (matches.length > 0 && matches[0] !== globPattern) {
        return { values: matches, quoted: false };
      }
    }
  }

  if (value === "" && !hasQuoted) {
    return { values: [], quoted: false };
  }

  if (hasGlobParts && !hasQuoted) {
    const unescapedValue = unescapeGlobPattern(value);
    if (!isIfsEmpty(ctx.state.env)) {
      const ifsChars = getIfs(ctx.state.env);
      const splitValues = splitByIfsForExpansion(
        unescapedValue,
        ifsChars,
        ctx.limits.maxArrayElements,
      );
      return { values: splitValues, quoted: false };
    }
    return { values: [unescapedValue], quoted: false };
  }

  return { values: [value], quoted: hasQuoted };
}
