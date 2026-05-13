import { CriticalRedactionBlocked } from "./errors.js";
import {
  type CompiledPatternSet,
  type PatternCategory,
  type PatternId,
  type RedactionPattern,
  shannonEntropy,
} from "./patterns.js";

export interface RedactionEvent {
  ts: number;
  patternId: PatternId;
  category: PatternCategory;
  matchedBytes: number;
  location?: { line: number; column: number };
}

export type CriticalPolicy = "redact" | "block" | "throw" | "passThrough";

export interface ProcessContext {
  readonly regexPatterns: readonly RedactionPattern[];
  readonly multilinePatterns: readonly RedactionPattern[];
  readonly entropyPatterns: readonly RedactionPattern[];
  readonly placeholder: (p: RedactionPattern) => string;
  readonly onCritical: CriticalPolicy;
  readonly recordEvent: (event: RedactionEvent) => void;
}

export type MultilineState =
  | { kind: "idle" }
  | { kind: "in-multiline"; pattern: RedactionPattern; lines: string[] };

export function partitionPatterns(set: CompiledPatternSet): {
  regexPatterns: readonly RedactionPattern[];
  multilinePatterns: readonly RedactionPattern[];
  entropyPatterns: readonly RedactionPattern[];
} {
  const regexPatterns: RedactionPattern[] = [];
  const multilinePatterns: RedactionPattern[] = [];
  const entropyPatterns: RedactionPattern[] = [];
  for (const p of set.patterns) {
    if (p.kind === "regex") regexPatterns.push(p);
    else if (p.kind === "multiline") multilinePatterns.push(p);
    else entropyPatterns.push(p);
  }
  return { regexPatterns, multilinePatterns, entropyPatterns };
}

/**
 * Process a single line through the redaction state machine.
 *
 * Returns `output: null` while a multi-line block is being accumulated; the
 * placeholder is emitted on the same call that closes the block (either by
 * matching `endMarker` or hitting `maxLines`).
 */
export function processLine(
  line: string,
  state: MultilineState,
  ctx: ProcessContext,
): { output: string | null; newState: MultilineState } {
  if (state.kind === "in-multiline") {
    state.lines.push(line);
    const endRe = state.pattern.endMarker;
    if (endRe?.test(line)) {
      const totalBytes = state.lines.reduce((acc, l) => acc + Buffer.byteLength(l, "utf8") + 1, 0);
      ctx.recordEvent({
        ts: Date.now(),
        patternId: state.pattern.id,
        category: state.pattern.category,
        matchedBytes: totalBytes,
      });
      if (state.pattern.category === "critical") {
        applyCriticalPolicy(ctx, state.pattern);
      }
      return {
        output: ctx.placeholder(state.pattern),
        newState: { kind: "idle" },
      };
    }
    const maxLines = state.pattern.maxLines ?? 200;
    if (state.lines.length >= maxLines) {
      return {
        output: `${ctx.placeholder(state.pattern)} (truncated)`,
        newState: { kind: "idle" },
      };
    }
    return { output: null, newState: state };
  }

  for (const p of ctx.multilinePatterns) {
    if (p.startMarker?.test(line) === true) {
      return {
        output: null,
        newState: { kind: "in-multiline", pattern: p, lines: [line] },
      };
    }
  }

  return {
    output: processSingleLine(line, ctx),
    newState: state,
  };
}

function processSingleLine(line: string, ctx: ProcessContext): string {
  let out = line;

  for (const p of ctx.regexPatterns) {
    const regex = p.regex;
    if (regex === undefined) continue;
    regex.lastIndex = 0;
    out = out.replace(regex, (...args: unknown[]) => {
      const match = String(args[0]);
      // Extract capture groups from the trailing args before the offset
      // (offset is the first non-string arg).
      const groups: string[] = [];
      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (typeof a === "string") groups.push(a);
        else break;
      }

      ctx.recordEvent({
        ts: Date.now(),
        patternId: p.id,
        category: p.category,
        matchedBytes: Buffer.byteLength(match, "utf8"),
      });

      if (p.category === "safe") return match;
      if (p.category === "critical") applyCriticalPolicy(ctx, p);

      const group = p.redactGroup;
      if (group !== undefined && groups.length >= group && typeof groups[group - 1] === "string") {
        const captured = groups[group - 1] ?? "";
        return match.replace(captured, ctx.placeholder(p));
      }
      return ctx.placeholder(p);
    });
  }

  for (const p of ctx.entropyPatterns) {
    if (p.contextRegex === undefined || p.valueRegex === undefined) continue;
    const ctxRe = new RegExp(p.contextRegex.source, p.contextRegex.flags);
    if (!ctxRe.test(out)) continue;
    const valueRe = new RegExp(p.valueRegex.source, p.valueRegex.flags);
    const match = valueRe.exec(out);
    if (match === null) continue;
    const value = match[1];
    if (value === undefined) continue;
    if (value.length < (p.minLength ?? 20)) continue;
    const ent = shannonEntropy(value);
    if (ent < (p.minEntropy ?? 4.5)) continue;

    ctx.recordEvent({
      ts: Date.now(),
      patternId: p.id,
      category: p.category,
      matchedBytes: Buffer.byteLength(value, "utf8"),
    });
    if (p.category === "safe") continue;
    if (p.category === "critical") applyCriticalPolicy(ctx, p);
    out = out.replace(value, ctx.placeholder(p));
  }

  return out;
}

function applyCriticalPolicy(ctx: ProcessContext, pattern: RedactionPattern): void {
  if (ctx.onCritical === "block" || ctx.onCritical === "throw") {
    throw new CriticalRedactionBlocked(pattern);
  }
}
