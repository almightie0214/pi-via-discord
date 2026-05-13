import {
  type MultilineState,
  type ProcessContext,
  type RedactionEvent,
  partitionPatterns,
  processLine,
} from "./core.js";
import { CriticalRedactionBlocked } from "./errors.js";
import type { CompiledPatternSet, RedactionPattern } from "./patterns.js";

const DEFAULT_PLACEHOLDER = (p: RedactionPattern): string => `[REDACTED:${p.id}]`;

export interface RedactionResult {
  output: string;
  matches: readonly RedactionEvent[];
  blocked: boolean;
}

/**
 * One-shot redaction. Critical matches throw `CriticalRedactionBlocked`.
 * For non-throwing behavior use `redactStringDetailed`.
 */
export function redactString(input: string, patterns: CompiledPatternSet): string {
  return runOneshot(input, patterns, "throw", DEFAULT_PLACEHOLDER).output;
}

export interface RedactStringDetailedOptions {
  readonly onCritical?: "redact" | "passThrough" | "throw";
  readonly placeholder?: (p: RedactionPattern) => string;
}

export function redactStringDetailed(
  input: string,
  patterns: CompiledPatternSet,
  opts: RedactStringDetailedOptions = {},
): RedactionResult {
  return runOneshot(
    input,
    patterns,
    opts.onCritical ?? "redact",
    opts.placeholder ?? DEFAULT_PLACEHOLDER,
  );
}

function runOneshot(
  input: string,
  patterns: CompiledPatternSet,
  onCritical: "redact" | "passThrough" | "throw",
  placeholder: (p: RedactionPattern) => string,
): RedactionResult {
  const matches: RedactionEvent[] = [];
  const parts = partitionPatterns(patterns);
  const ctx: ProcessContext = {
    ...parts,
    placeholder,
    onCritical,
    recordEvent: (event) => matches.push(event),
  };

  const lines = input.split("\n");
  let state: MultilineState = { kind: "idle" };
  const out: string[] = [];
  let blocked = false;

  for (const line of lines) {
    try {
      const result = processLine(line, state, ctx);
      state = result.newState;
      if (result.output !== null) out.push(result.output);
    } catch (err) {
      if (err instanceof CriticalRedactionBlocked) {
        if (onCritical === "throw") throw err;
        blocked = true;
        break;
      }
      throw err;
    }
  }

  if (state.kind === "in-multiline") {
    out.push(`${placeholder(state.pattern)} (unclosed)`);
  }

  return {
    output: out.join("\n"),
    matches,
    blocked,
  };
}
