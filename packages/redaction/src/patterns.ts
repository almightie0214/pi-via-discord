import { PatternCompileError } from "./errors.js";

export type PatternCategory = "safe" | "high" | "critical";

/** Built-in patterns use `builtin:` prefix; user patterns use `user:`. */
export type PatternId = string;

export interface RedactionPattern {
  readonly id: PatternId;
  readonly category: PatternCategory;
  readonly description: string;
  readonly kind: "regex" | "multiline" | "entropy";

  /** kind === "regex": case-sensitivity left to the regex itself; flags `g` is forced, `y` (sticky) is stripped at compile time. */
  readonly regex?: RegExp;
  /** Optional capture group to redact instead of the full match (e.g. password segment of a DB URL). */
  readonly redactGroup?: number;

  /** kind === "multiline": line-anchored start/end markers. */
  readonly startMarker?: RegExp;
  readonly endMarker?: RegExp;
  /** Safety cap on multi-line block length (default 200). */
  readonly maxLines?: number;

  /** kind === "entropy": context keyword, then value extraction, then entropy threshold. */
  readonly contextRegex?: RegExp;
  /** Capture group 1 is the candidate secret value. */
  readonly valueRegex?: RegExp;
  /** Default 4.5. */
  readonly minEntropy?: number;
  /** Default 20. */
  readonly minLength?: number;
}

export interface CompiledPatternSet {
  readonly patterns: readonly RedactionPattern[];
  /** Iteration order: category critical → high → safe, then definition order. */
  readonly resolvedOrder: readonly PatternId[];
  readonly byId: ReadonlyMap<PatternId, RedactionPattern>;
  /** Upper bound on bytes a single match could span. Used to size lookahead. */
  readonly maxKnownPatternBytes: number;
}

const CATEGORY_ORDER: Record<PatternCategory, number> = {
  critical: 0,
  high: 1,
  safe: 2,
};

export function compilePatterns(input: readonly RedactionPattern[]): CompiledPatternSet {
  const ids = new Set<string>();
  const compiled: RedactionPattern[] = [];

  for (const p of input) {
    if (ids.has(p.id)) {
      throw new PatternCompileError(`duplicate redaction pattern id: ${p.id}`);
    }
    ids.add(p.id);

    if (p.kind === "regex") {
      if (p.regex === undefined) {
        throw new PatternCompileError(`pattern ${p.id} is kind=regex but has no regex`);
      }
      const flags = new Set(p.regex.flags.split(""));
      flags.add("g");
      flags.delete("y");
      compiled.push({
        ...p,
        regex: new RegExp(p.regex.source, [...flags].join("")),
      });
    } else if (p.kind === "multiline") {
      if (p.startMarker === undefined || p.endMarker === undefined) {
        throw new PatternCompileError(
          `pattern ${p.id} is kind=multiline but is missing startMarker or endMarker`,
        );
      }
      compiled.push(p);
    } else {
      if (p.contextRegex === undefined || p.valueRegex === undefined) {
        throw new PatternCompileError(
          `pattern ${p.id} is kind=entropy but is missing contextRegex or valueRegex`,
        );
      }
      compiled.push(p);
    }
  }

  const sorted = [...compiled]
    .map((p, index) => ({ p, index }))
    .sort(
      (a, b) => CATEGORY_ORDER[a.p.category] - CATEGORY_ORDER[b.p.category] || a.index - b.index,
    )
    .map((x) => x.p);

  return {
    patterns: sorted,
    resolvedOrder: sorted.map((p) => p.id),
    byId: new Map(sorted.map((p) => [p.id, p])),
    maxKnownPatternBytes: 16 * 1024,
  };
}

/**
 * Shannon entropy in bits per character. Used to gate entropy-kind patterns
 * against false positives like deterministic hashes / placeholder strings.
 */
export function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const ch of value) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  const n = value.length;
  for (const count of freq.values()) {
    const p = count / n;
    h -= p * Math.log2(p);
  }
  return h;
}
