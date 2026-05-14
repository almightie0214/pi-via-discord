import type { Config } from "@pi-via-discord/config";
import type { Lane, NLClassification, NLCommandAlias, NLFallback, NLReason } from "./types.js";

export interface NLPattern {
  readonly id: string;
  readonly lane: Lane;
  readonly regex: RegExp;
  readonly destructive?: boolean;
  readonly alias?: { command: string };
  readonly baseConfidence?: number;
}

export interface NLClassifier {
  classify(text: string, opts?: { allowAmbiguous?: boolean }): NLClassification;
}

export const builtinNLPatterns: readonly NLPattern[] = [
  // ── control lane: lifecycle commands ─────────────────────
  {
    id: "control:cancel",
    lane: "control",
    regex: /(?:취소|중단|멈춰|\bstop\b|\bcancel\b|\babort\b)/iu,
    alias: { command: "pi.cancel" },
    baseConfidence: 0.9,
  },
  {
    id: "control:mode",
    lane: "control",
    regex: /(?:모드|\bmode\b)\s*(?:바꿔|변경|change|switch)/iu,
    alias: { command: "pi.mode" },
    baseConfidence: 0.85,
  },
  {
    id: "control:task-close",
    lane: "control",
    regex:
      /(?:이\s*)?(?:작업|task)\s*(?:닫아(?:줘|주세요)?|종료해(?:줘|주세요)?|close)|\bclose\s+(?:this\s+)?task\b/iu,
    alias: { command: "task.close" },
    baseConfidence: 0.9,
  },

  // ── read lane ─────────────────────────────────────────────
  {
    id: "read:diff",
    lane: "read",
    regex: /\b(?:diff|변경(?:사항)?(?:\s*보여줘?)?|뭐\s*바뀌었|what\s+changed)\b/iu,
    alias: { command: "git.diff" },
    baseConfidence: 0.85,
  },
  {
    id: "read:status",
    lane: "read",
    regex: /\b(?:상태|status|뭐\s*하고\s*있)\b/iu,
    alias: { command: "git.status" },
    baseConfidence: 0.8,
  },
  {
    id: "read:log",
    lane: "read",
    regex: /\b(?:로그|log|history|로그\s*보여)/iu,
    alias: { command: "logs" },
    baseConfidence: 0.8,
  },
  {
    id: "read:explain",
    lane: "read",
    regex: /(?:왜|원인|설명해(?:줘|주세요)?|explain|why|analy[sz]e)/iu,
    baseConfidence: 0.75,
  },

  // ── mutate lane (action verbs) ────────────────────────────
  {
    id: "mutate:commit",
    lane: "mutate",
    regex: /(?:커밋(?:\s*해(?:줘)?|\s*해주세요)?|\bcommit(?:\s+(?:the\s+)?changes)?\b)/iu,
    destructive: false,
    alias: { command: "git.commit" },
    baseConfidence: 0.85,
  },
  {
    id: "mutate:push",
    lane: "mutate",
    regex: /\bpush(?:\s*해(?:줘)?|\s*해주세요)?\b/iu,
    destructive: true,
    alias: { command: "git.push" },
    baseConfidence: 0.9,
  },
  {
    id: "mutate:force-push",
    lane: "mutate",
    regex: /\b(?:force[\s-]push|강제\s*push|--force)/iu,
    destructive: true,
    alias: { command: "git.force_push" },
    baseConfidence: 0.95,
  },
  {
    id: "mutate:reset",
    lane: "mutate",
    // Match only clear `git reset` intent. The previous regex included
    // bare "초기화" which is too ambiguous in Korean — it matches
    // legitimate conversation about initializing a wiki, a database, a
    // fresh project, etc., and the bot would block those with an
    // ambiguity-explanation instead of forwarding to pi (low confidence
    // 0.8 < destructive threshold 0.85 → `explain_only` fallback).
    // Now we require either the English token `reset` (with optional
    // git suffixes), the Korean `리셋` / `되돌려`, or explicit `git`
    // prefix. Confidence raised to 0.85 so a clean match routes to the
    // mutate lane directly rather than hitting the ambiguous path.
    regex:
      /(?:\bgit\s+reset\b|\breset(?:\s+(?:hard|soft|HEAD|--))?\b|\b리셋(?:\s*해(?:줘)?)?\b|되돌려)/iu,
    destructive: true,
    alias: { command: "git.reset" },
    baseConfidence: 0.85,
  },
  {
    id: "mutate:delete",
    lane: "mutate",
    regex: /(?:삭제|지워(?:줘)?|\bdelete\b|\bremove\b)/iu,
    destructive: true,
    baseConfidence: 0.85,
  },
];

// docs/06-message-pipeline-spec.md §4.3 — Negation marker list.
const NEGATION_MARKERS = [
  // 한국어
  "안",
  "말고",
  "마",
  "마라",
  "말아",
  "않을",
  "않는",
  "않고",
  "하지",
  "없이",
  "빼고",
  // 영어 — 기본 부정 + 부정 quantifier
  "don't",
  "do not",
  "don’t",
  "without",
  "skip",
  "not",
  "no",
  "nothing",
  "none",
  "never",
  "nobody",
  "nowhere",
  // 일본어 marker — 공식 지원 언어는 ko/en, ja text는 no-op.
  "ない",
  "ません",
];

const HANGUL_RE = /[ㄱ-ㆎ가-힣]/;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasHangul(s: string): boolean {
  return HANGUL_RE.test(s);
}

function hasNegationNear(content: string, destructiveMatch: RegExpExecArray): boolean {
  const matchStart = destructiveMatch.index;
  const matchEnd = matchStart + destructiveMatch[0].length;
  const before = content.slice(Math.max(0, matchStart - 30), matchStart);
  const after = content.slice(matchEnd, Math.min(content.length, matchEnd + 30));
  for (const marker of NEGATION_MARKERS) {
    const escaped = escapeRegex(marker);
    const isHangulMarker = hasHangul(marker);
    const pattern = isHangulMarker
      ? new RegExp(escaped, "iu")
      : new RegExp(`(?:^|\\W)${escaped}(?:\\W|$)`, "iu");
    if (pattern.test(before) || pattern.test(after)) return true;
  }
  return false;
}

function isQuestion(content: string): boolean {
  const t = content.trim();
  if (/[?？]$/.test(t)) return true;
  if (/(?:까|나요|될까|되나|할까)\s*$/u.test(t)) return true;
  if (/^\s*(?:would|will|can|could|should|may|might)\b/iu.test(t)) return true;
  return false;
}

function isHypothetical(content: string, actionMatch: RegExpExecArray | null): boolean {
  const t = content.trim();
  if (/^\s*(?:in\s+case|if|when)\b/iu.test(t)) return true;
  if (actionMatch === null) {
    return /(?:다면|할\s*경우)/u.test(t);
  }
  const tail = content.slice(
    actionMatch.index + actionMatch[0].length,
    actionMatch.index + actionMatch[0].length + 12,
  );
  return /(?:면|다면|할\s*경우)/u.test(tail);
}

export interface CreateNLClassifierOptions {
  readonly patterns?: readonly NLPattern[];
  readonly config: Config;
}

export function createNLClassifier(opts: CreateNLClassifierOptions): NLClassifier {
  const patterns = opts.patterns ?? builtinNLPatterns;
  const minConfDestructive = opts.config.nl.destructiveConfidenceMin;
  const fallbackPolicy = opts.config.nl.ambiguousFallback;

  function classify(text: string): NLClassification {
    const content = text.trim();

    let best: { p: NLPattern; conf: number; m: RegExpExecArray } | null = null;
    for (const p of patterns) {
      const cloned = new RegExp(p.regex.source, p.regex.flags);
      const m = cloned.exec(content);
      if (m === null) continue;
      const conf = p.baseConfidence ?? 0.7;
      if (best === null || conf > best.conf) best = { p, conf, m };
    }

    if (best === null) {
      return {
        lane: "mutate",
        matched: null,
        affirmative: true,
        hasNegation: false,
        containsDestructiveVerb: false,
        fallback: "none",
        reason: "affirmative",
      };
    }

    const { p, conf, m } = best;
    const alias: NLCommandAlias | undefined = p.alias
      ? { command: p.alias.command, args: {} }
      : undefined;
    const containsDestructive = p.destructive === true;
    const isActionPattern = p.lane === "mutate" || p.alias !== undefined;
    const negated = isActionPattern && hasNegationNear(content, m);
    const question = isQuestion(content);
    const hypothetical = isHypothetical(content, m);

    const matchInfo: { p: NLPattern; conf: number; alias?: NLCommandAlias } = {
      p,
      conf,
      ...(alias ? { alias } : {}),
    };

    if (isActionPattern && negated) {
      return classification(
        "ignored",
        false,
        true,
        containsDestructive,
        "none",
        "negation",
        matchInfo,
      );
    }

    if (isActionPattern && (question || hypothetical)) {
      const fallback: NLFallback = fallbackPolicy === "reject" ? "reject" : "explain_only";
      const reason: NLReason = hypothetical ? "hypothetical" : "question";
      return classification(
        "ambiguous",
        false,
        false,
        containsDestructive,
        fallback,
        reason,
        matchInfo,
      );
    }

    if (containsDestructive && conf < minConfDestructive) {
      const fb: NLFallback =
        fallbackPolicy === "raise_risk"
          ? "raise_risk"
          : fallbackPolicy === "reject"
            ? "reject"
            : "explain_only";
      const lane: Lane = fb === "raise_risk" ? p.lane : "ambiguous";
      return classification(
        lane,
        fb === "raise_risk",
        false,
        true,
        fb,
        "low_confidence",
        matchInfo,
      );
    }

    return classification(
      p.lane,
      true,
      false,
      containsDestructive,
      "none",
      "affirmative",
      matchInfo,
    );
  }

  return { classify };
}

function classification(
  lane: Lane,
  affirmative: boolean,
  hasNegation: boolean,
  containsDestructiveVerb: boolean,
  fallback: NLFallback,
  reason: NLReason,
  match: { p: NLPattern; conf: number; alias?: NLCommandAlias },
): NLClassification {
  const base: NLClassification = {
    lane,
    matched: { patternId: match.p.id, confidence: match.conf },
    affirmative,
    hasNegation,
    containsDestructiveVerb,
    fallback,
    reason,
    ...(match.alias ? { commandAlias: match.alias } : {}),
  };
  return base;
}
