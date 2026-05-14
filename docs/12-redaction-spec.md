# 12 — Redaction

이 문서는 모든 외부 출력(Discord reply, 로그, audit, attachment content)이 통과하는 stream-aware secret redactor를 박는다.

## 1. 책임 범위

이 패키지는 다음을 한다.

- byte/char stream 단위의 secret 탐지와 마스킹 (chunk 경계에 강건).
- multi-line 패턴(PEM blocks, JWT 등)을 lookahead로 안전하게 다룬다.
- 패턴 카테고리(`safe`, `high`, `critical`) 분류와 critical 시 출력 자체 차단.
- 패턴 매치 카운트를 metric으로 노출.
- one-shot string 변환 API (logger, audit 용도).

이 패키지는 다음을 하지 않는다.

- redaction 결과를 어디로 보낼지 결정 (호출자 책임).
- 사용자 메시지 인풋 sanitize (별도 layer; spec §06).
- attachment file 내부 binary 스캔 (text/code attachment에 한해 통과).
- Discord mention escaping / allowed_mentions 정책 결정 (§09/§10 책임).

## 2. 인터페이스 정의

`packages/redaction/src/index.ts`:

```typescript
export {
  createStreamRedactor,
  type StreamRedactor,
  type StreamRedactorOptions,
  type RedactionEvent,
} from "./stream.js";

export {
  redactString,
  redactStringDetailed,
  type RedactionResult,
} from "./oneshot.js";

export {
  type RedactionPattern,
  type PatternCategory,
  type PatternId,
  builtinPatterns,
  compilePatterns,
  type CompiledPatternSet,
} from "./patterns.js";

export {
  RedactionError,
  CriticalRedactionBlocked,
} from "./errors.js";
```

### StreamRedactor

```typescript
import { Transform } from "node:stream";

export interface StreamRedactorOptions {
  patterns: CompiledPatternSet;
  /** lookahead 버퍼 최대 byte 수. default 16384로 고정. */
  maxLookaheadBytes?: number;
  /**
   * chunk가 들어왔는데 아직 LF가 없을 때 hold할 최대 ms.
   * default 0은 timer 기반 flush를 쓰지 않고 maxLookaheadBytes 또는 _flush까지 hold한다는 뜻.
   */
  maxHoldMs?: number;
  /** critical 패턴이 발견됐을 때 어떻게 할지. */
  onCritical?: "redact" | "block";    // default 'block'
  /** redact 시 사용할 placeholder. default `[REDACTED:<id>]`. */
  placeholder?: (pattern: RedactionPattern) => string;
  /** metric 또는 audit용 콜백 (sync). */
  onEvent?: (event: RedactionEvent) => void;
}

export interface StreamRedactor extends Transform {
  readonly stats: () => RedactionStats;
}

export interface RedactionEvent {
  ts: number;
  patternId: PatternId;
  category: PatternCategory;
  matchedBytes: number;
  /** 일부 패턴은 매치 위치 정보를 제공 (line-level). 없으면 undefined. */
  location?: { line: number; column: number };
}

export interface RedactionStats {
  totalIn: number;       // input bytes 누적
  totalOut: number;      // output bytes 누적
  matchCount: number;
  byCategory: Record<PatternCategory, number>;
  blockedCount: number;  // critical block 발생 수
}

export function createStreamRedactor(opts: StreamRedactorOptions): StreamRedactor;
```

### one-shot

```typescript
export interface RedactionResult {
  output: string;
  matches: RedactionEvent[];
  blocked: boolean;
}

/** 단순 변환. critical 시 throw CriticalRedactionBlocked. */
export function redactString(
  input: string,
  patterns: CompiledPatternSet,
): string;

/** match 정보까지 반환. block 정책은 호출자가 결정. */
export function redactStringDetailed(
  input: string,
  patterns: CompiledPatternSet,
  opts?: { onCritical?: "redact" | "passThrough" | "throw" },
): RedactionResult;
```

### 패턴 정의

```typescript
export type PatternCategory = "safe" | "high" | "critical";

/** 빌트인 + 사용자 정의 ID 공간. 빌트인은 'builtin:' prefix. */
export type PatternId = string;

export interface RedactionPattern {
  id: PatternId;
  category: PatternCategory;
  /** human-readable description (placeholder 생성용). */
  description: string;
  /** matcher type. */
  kind: "regex" | "multiline" | "entropy";
  
  // kind === "regex"
  regex?: RegExp;             // sticky-free, anchorless. compilePatterns가 clone하며 'g' flag를 강제.
  /**
   * capture group만 redact할 때 사용. 예: DB URL의 password group.
   * undefined이면 전체 match를 placeholder로 대체.
   */
  redactGroup?: number;
  
  // kind === "multiline"
  startMarker?: RegExp;       // 한 줄 매치
  endMarker?: RegExp;         // 한 줄 매치
  maxLines?: number;          // 안전장치. default 200.
  
  // kind === "entropy"
  /** context keyword (assignment LHS, "token", "key", "secret" 등). */
  contextRegex?: RegExp;
  /** 값 추출 부분. capture group 1을 사용. */
  valueRegex?: RegExp;
  /** Shannon entropy 임계. 통과해야 매치. default 4.5. */
  minEntropy?: number;
  /** 최소 길이. default 20. */
  minLength?: number;
}

export interface CompiledPatternSet {
  patterns: readonly RedactionPattern[];
  /** 매치 순서 결정 (category 우선순위 + 정의 순서). */
  resolvedOrder: readonly PatternId[];
  /** id -> compiled pattern lookup. regex는 global clone이며 lastIndex reset 가능해야 함. */
  byId: ReadonlyMap<PatternId, RedactionPattern>;
  /** 패턴 정의에 명시된 maxMatchBytes 중 최댓값. lookahead window 산정용. */
  maxKnownPatternBytes: number;
}

export function compilePatterns(input: readonly RedactionPattern[]): CompiledPatternSet;
export const builtinPatterns: readonly RedactionPattern[];
```

## 3. 데이터 모델

### 3.1 빌트인 패턴 목록

`packages/redaction/src/patterns.builtin.ts`:

```typescript
export const builtinPatterns: readonly RedactionPattern[] = [
  // ── critical: token / API key 자체. 발견 시 차단(block) ─────────────────
  {
    id: "builtin:discord-bot-token",
    category: "critical",
    description: "Discord bot token",
    kind: "regex",
    // Discord bot token: <user_id_base64>.<timestamp_base64>.<hmac_base64>
    // 패턴: 24+ char base64 . 6 char . 27+ char base64
    regex: /[MN][A-Za-z\d]{23}\.[\w-]{6}\.[\w-]{27,}/,
  },
  {
    id: "builtin:anthropic-api-key",
    category: "critical",
    description: "Anthropic API key",
    kind: "regex",
    regex: /sk-ant-[a-zA-Z0-9_-]{20,}/,
  },
  {
    id: "builtin:openai-api-key",
    category: "critical",
    description: "OpenAI API key",
    kind: "regex",
    // sk-... 형식. 신규 형식은 sk-proj-, sk-svcacct- 등. legacy 51자, 신규 가변.
    regex: /sk-(?:proj-|svcacct-|admin-|None-)?[A-Za-z0-9_-]{20,}/,
  },
  {
    id: "builtin:google-api-key",
    category: "critical",
    description: "Google API key",
    kind: "regex",
    regex: /AIza[0-9A-Za-z_-]{35}/,
  },
  {
    id: "builtin:aws-access-key-id",
    category: "critical",
    description: "AWS access key ID",
    kind: "regex",
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA|ANPA|ANVA|AROA|APKA|AIDA)[0-9A-Z]{16}\b/,
  },
  {
    id: "builtin:aws-secret-access-key",
    category: "critical",
    description: "AWS secret access key (context-required)",
    kind: "entropy",
    contextRegex: /aws[_-]?secret[_-]?access[_-]?key/i,
    valueRegex: /['"]?([A-Za-z0-9/+=]{40})['"]?/,
    minEntropy: 4.5,
    minLength: 40,
  },
  {
    id: "builtin:github-pat",
    category: "critical",
    description: "GitHub personal access token",
    kind: "regex",
    // classic: ghp_36char, fine-grained: github_pat_36char_82char
    regex: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59})\b/,
  },
  {
    id: "builtin:github-app-token",
    category: "critical",
    description: "GitHub app installation token",
    kind: "regex",
    regex: /\bghs_[A-Za-z0-9]{36}\b/,
  },
  {
    id: "builtin:slack-bot-token",
    category: "critical",
    description: "Slack bot token",
    kind: "regex",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  
  // ── multi-line: PEM blocks ─────────────────────────────────────────
  {
    id: "builtin:pem-private-key",
    category: "critical",
    description: "PEM-encoded private key",
    kind: "multiline",
    startMarker: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
    endMarker: /-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
    maxLines: 200,
  },
  {
    id: "builtin:pem-certificate-with-key",
    category: "high",
    description: "PEM certificate (potentially sensitive)",
    kind: "multiline",
    startMarker: /-----BEGIN CERTIFICATE-----/,
    endMarker: /-----END CERTIFICATE-----/,
    maxLines: 200,
  },
  
  // ── high: 토큰 형태이지만 단정 어려운 ────────────────────────────────
  {
    id: "builtin:jwt",
    category: "high",
    description: "JWT (header.payload.signature)",
    kind: "regex",
    // eyJ로 시작하는 base64 header + 두 개의 base64 segment
    regex: /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/,
  },
  {
    id: "builtin:db-connection-string",
    category: "high",
    description: "DB connection string with embedded credentials",
    kind: "regex",
    // scheme://user:password@host... — password 부분만 매치.
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb|redis|rediss|amqp|amqps):\/\/[^:\s]+:([^@\s]+)@/,
  },
  {
    id: "builtin:basic-auth-url",
    category: "high",
    description: "URL with embedded credentials",
    kind: "regex",
    regex: /\bhttps?:\/\/[^:\s/]+:([^@\s]+)@[^\s]+/,
  },
  {
    id: "builtin:env-style-secret",
    category: "high",
    description: "ENV-style secret assignment",
    kind: "entropy",
    contextRegex: /(?:PASSWORD|TOKEN|SECRET|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY)[\s]*=[\s]*/i,
    valueRegex: /['"]?([A-Za-z0-9/+=_.-]{20,})['"]?/,
    minEntropy: 3.8,
    minLength: 20,
  },
  
  // ── safe: 알려진 placeholder 패턴 (탐지만, redact 안 함) ──────────────
  // 실제 빌트인에는 두지 않음. 외부 호출자가 필요시 add.
];
```

### 3.2 카테고리 정의

```typescript
// safe:     매치되어도 표시만, 출력은 그대로 통과 (현재 빌트인에는 없음)
// high:     매치 시 [REDACTED:<id>]로 마스킹. 일반 케이스.
// critical: 매치 시 onCritical 정책에 따라 'redact' 또는 'block'
//           block 시 stream에서 CriticalRedactionBlocked emit, 전체 output 차단.
//           logger도 critical 발견 시 그 line 자체를 통째로 [REDACTED LINE]으로 대체.
```

### 3.3 patterns.json (외부 옵션)

사용자가 추가 패턴을 yaml/json으로 정의할 수 있음. 단, 빌트인을 덮어쓰진 못함 (id 충돌 시 빌트인 우선). config schema (zod):

```typescript
const userPatternSchema = z.object({
  id: z.string().regex(/^user:[a-z0-9-]+$/),    // 'user:' prefix 강제
  category: z.enum(["high", "critical"]),       // safe는 빌트인 전용
  description: z.string().min(1),
  kind: z.literal("regex"),                     // multiline/entropy는 사용자 정의 금지
  regex: z.string().transform((s) => new RegExp(s, "g")),
});
```

## 4. 알고리즘

### 4.0 Pattern compile invariants

```typescript
export function compilePatterns(input: readonly RedactionPattern[]): CompiledPatternSet {
  const ids = new Set<string>();
  const compiled: RedactionPattern[] = [];

  for (const p of input) {
    if (ids.has(p.id)) {
      // builtin id 충돌은 허용하지 않는다. user pattern은 사전 validation에서 막는다.
      throw new PatternCompileError(`duplicate redaction pattern id: ${p.id}`);
    }
    ids.add(p.id);

    if (p.kind === "regex" && p.regex) {
      const flags = new Set(p.regex.flags.split(""));
      flags.add("g");
      flags.delete("y");       // sticky 금지
      compiled.push({ ...p, regex: new RegExp(p.regex.source, [...flags].join("")) });
    } else {
      compiled.push(p);
    }
  }

  const categoryOrder: Record<PatternCategory, number> = { critical: 0, high: 1, safe: 2 };
  const sorted = compiled
    .map((p, index) => ({ p, index }))
    .sort((a, b) => categoryOrder[a.p.category] - categoryOrder[b.p.category] || a.index - b.index)
    .map((x) => x.p);

  return {
    patterns: sorted,
    resolvedOrder: sorted.map((p) => p.id),
    byId: new Map(sorted.map((p) => [p.id, p])),
    maxKnownPatternBytes: 16 * 1024,
  };
}
```

`safe` category는 detection/metric만 수행하고 출력은 그대로 통과한다. `high`는 redact, `critical`은 `onCritical` 정책에 따른다.

### 4.1 Stream redactor — UTF-8 line-buffered with lookahead

Transform stream은 chunk 단위로 들어온다. 패턴이 chunk 경계를 가로지를 위험을 막기 위해 **line-buffered** 처리 + **lookahead window**.

```
chunk arrives → append to buffer
              │
              ▼
        split into complete lines + tail
              │
        ┌─────┴─────┐
        ▼           ▼
   complete       tail (remaining)
   lines (each)
        │
        ▼
   process each line:
     - run regex patterns (line-local)
     - run multiline lookahead:
         · if 현재 line이 startMarker 매치 → state="in-multiline"
         · if state==="in-multiline" → endMarker 찾을 때까지 buffer
         · maxLines 초과 시 강제 종료(미완성으로 처리)
     - run entropy patterns (contextRegex 우선 + 다음 valueRegex)
        │
        ▼
   emit redacted line
```

핵심 invariant:

- **하나의 line은 atomic하게 처리** — line 중간에서 매치하면 그 line 안에서 결정.
- **Multi-line 패턴**은 state machine 보유. PEM 시작 발견하면 모든 후속 line을 buffer하고 endMarker 까지 redact.
- **chunk 경계**가 line 중간에 떨어지면 그 line 뒷부분이 도착할 때까지 tail에 hold. `_flush()` 호출 시 tail의 남은 부분도 처리.

### 4.2 Multi-line state machine

```typescript
type MultilineState =
  | { state: "idle" }
  | { state: "in-multiline"; pattern: RedactionPattern; lines: string[]; startedAt: number };

function processLine(line: string, state: MultilineState, ctx: Ctx): { output: string; newState: MultilineState } {
  if (state.state === "in-multiline") {
    state.lines.push(line);
    if (state.pattern.endMarker!.test(line)) {
      // 종료. 전체 block을 placeholder로 대체.
      const placeholder = ctx.placeholder(state.pattern);
      ctx.events.push({ ts: Date.now(), patternId: state.pattern.id, category: state.pattern.category, matchedBytes: state.lines.join("\n").length });
      if (state.pattern.category === "critical" && ctx.onCritical === "block") {
        throw new CriticalRedactionBlocked(state.pattern);
      }
      return { output: placeholder, newState: { state: "idle" } };
    }
    if (state.lines.length >= (state.pattern.maxLines ?? 200)) {
      // 완성되지 않은 multi-line block. 안전을 위해 그 block 전체를 그대로 redact 처리.
      const placeholder = ctx.placeholder(state.pattern) + " (truncated)";
      return { output: placeholder, newState: { state: "idle" } };
    }
    // 계속 buffer (output은 빈 문자열, 줄 자체는 후에 placeholder로 대체)
    return { output: "", newState: state };
  }
  
  // state.state === "idle"
  // 1) multiline startMarker 먼저 검사
  for (const p of ctx.multilinePatterns) {
    if (p.startMarker!.test(line)) {
      return { output: "", newState: { state: "in-multiline", pattern: p, lines: [line], startedAt: Date.now() } };
    }
  }
  
  // 2) regex 및 entropy 패턴은 single-line 처리
  return { output: processSingleLine(line, ctx), newState: state };
}
```

이 단순화에서 한 line 안에 여러 패턴이 매치될 수 있다. 우선순위는 `resolvedOrder` (category critical → high → safe, 같은 category 내에서는 정의 순서). overlap 시 critical이 이긴다.

### 4.3 Single-line처리: regex + entropy

```typescript
function processSingleLine(line: string, ctx: Ctx): string {
  let out = line;

  // 1) regex 패턴들을 우선순위 순으로 substitute.
  // replace callback의 trailing args(offset, string, groups)를 capture group으로 오인하지 않는다.
  for (const p of ctx.regexPatterns) {
    const regex = p.regex!;
    regex.lastIndex = 0;
    out = out.replace(regex, (...args: any[]) => {
      const match = String(args[0]);
      const hasNamedGroups = typeof args[args.length - 1] === "object" && typeof args[args.length - 2] === "string";
      const stringArgIndex = hasNamedGroups ? args.length - 2 : args.length - 1;
      const captures = args.slice(1, stringArgIndex - 1);

      ctx.events.push({
        ts: Date.now(),
        patternId: p.id,
        category: p.category,
        matchedBytes: Buffer.byteLength(match, "utf8"),
      });

      if (p.category === "safe") return match;
      if (p.category === "critical" && ctx.onCritical === "block") {
        throw new CriticalRedactionBlocked(p);
      }

      const groupIndex = p.redactGroup;
      if (groupIndex && typeof captures[groupIndex - 1] === "string") {
        return match.replace(captures[groupIndex - 1], ctx.placeholder(p));
      }
      return ctx.placeholder(p);
    });
  }

  // 2) entropy 패턴. contextRegex/valueRegex가 global일 수 있으므로 매 line마다 lastIndex를 reset.
  for (const p of ctx.entropyPatterns) {
    p.contextRegex!.lastIndex = 0;
    if (!p.contextRegex!.test(out)) continue;
    p.valueRegex!.lastIndex = 0;
    const valueMatch = p.valueRegex!.exec(out);
    if (!valueMatch) continue;
    const value = valueMatch[1];
    if (value.length < (p.minLength ?? 20)) continue;
    const ent = shannonEntropy(value);
    if (ent < (p.minEntropy ?? 4.5)) continue;

    ctx.events.push({ ts: Date.now(), patternId: p.id, category: p.category, matchedBytes: Buffer.byteLength(value, "utf8") });
    if (p.category === "safe") continue;
    if (p.category === "critical" && ctx.onCritical === "block") {
      throw new CriticalRedactionBlocked(p);
    }
    out = out.replace(value, ctx.placeholder(p));
  }

  return out;
}

function shannonEntropy(s: string): number {
  const freq: Record<string, number> = {};
  for (const c of s) freq[c] = (freq[c] ?? 0) + 1;
  let h = 0;
  const n = s.length;
  for (const c of Object.values(freq)) {
    const p = c / n;
    h -= p * Math.log2(p);
  }
  return h;
}
```

### 4.4 Chunk 경계 처리

Transform `_transform(chunk, encoding, cb)`:

```typescript
class StreamRedactor extends Transform {
  private decoder = new StringDecoder("utf8");
  private buf = "";
  private state: MultilineState = { state: "idle" };
  
  _transform(chunk: Buffer | string, enc, cb) {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.buf += text;
    
    // 마지막 LF 위치까지 잘라서 처리
    const lastLf = this.buf.lastIndexOf("\n");
    if (lastLf === -1) {
      // 한 줄도 완성 안 됨. 더 기다림. 단, buf이 maxLookaheadBytes 초과면 강제 flush.
      if (this.buf.length > this.opts.maxLookaheadBytes!) {
        // 강제로 처리. 안전을 위해 전체를 한 줄로 취급.
        try {
          const out = this.processBlock(this.buf);
          this.buf = "";
          cb(null, out);
        } catch (err) {
          cb(err);
        }
        return;
      }
      cb();
      return;
    }
    
    const ready = this.buf.slice(0, lastLf + 1);   // 완성된 줄들 (LF 포함)
    this.buf = this.buf.slice(lastLf + 1);
    
    try {
      const out = this.processBlock(ready);
      cb(null, out);
    } catch (err) {
      cb(err);
    }
  }
  
  _flush(cb) {
    if (this.buf.length === 0 && this.state.state === "idle") {
      cb();
      return;
    }
    try {
      // 남은 buf의 trailing newline 없는 줄도 처리
      const remaining = this.buf + this.decoder.end();
      this.buf = "";
      const out = this.processBlock(remaining + (remaining.endsWith("\n") ? "" : "\n"));
      // multi-line 안 끝난 채로 끝났으면 보수적으로 redact 처리
      if (this.state.state === "in-multiline") {
        const placeholder = this.opts.placeholder!(this.state.pattern) + " (unclosed)";
        this.state = { state: "idle" };
        cb(null, out + placeholder + "\n");
        return;
      }
      cb(null, out);
    } catch (err) {
      cb(err);
    }
  }
  
  private processBlock(block: string): string {
    const lines = block.split("\n");
    const outLines: string[] = [];
    // 마지막 element는 LF 뒤의 빈 string ('\n'으로 끝났을 때)
    for (let i = 0; i < lines.length; i++) {
      const isLast = i === lines.length - 1;
      const line = lines[i];
      if (isLast && line === "") {
        outLines.push("");
        continue;
      }
      const result = processLine(line, this.state, this.ctx);
      this.state = result.newState;
      if (this.state.state === "in-multiline" && result.output === "") {
        // 줄을 buffer 중. output에 아무것도 추가하지 않음
        continue;
      }
      outLines.push(result.output);
    }
    return outLines.join("\n");
  }
}
```

이 알고리즘은:

- LF로 분할된 line만 emit. partial line은 buf에 hold.
- multi-line state에서는 line이 buffer되어 endMarker 도착 시 한꺼번에 placeholder로 emit. 그 동안 stream output에 아무것도 안 나감 (사용자가 PEM 첫 줄을 보기 전에 전체 block이 결정됨).
- `_flush()`에서 남은 buf과 미완 multi-line block을 안전하게 정리.

### 4.5 Critical block 정책

`onCritical: 'block'`인 경우 critical 패턴 발견 시 stream이 `error` event를 emit한다. 호출자(logger, reply renderer)는 error를 catch하고:

- **logger**: 그 line을 `[REDACTED LINE: critical pattern detected]`로 대체 후 로그.
- **reply renderer**: 진행 중 reply를 중단하고 `[OUTPUT BLOCKED]` 메시지로 종료. 사용자에게 알림. degraded 상태 표시.
- **audit**: critical match는 항상 audit에 카운트 (자체 secret도 audit raw에는 절대 안 들어감).

`onCritical: 'redact'`인 경우 placeholder로 대체하고 진행. metric의 `blockedCount`는 증가하지 않음.

### 4.6 One-shot redactString

```typescript
export function redactString(input: string, patterns: CompiledPatternSet): string {
  let lines = input.split("\n");
  let state: MultilineState = { state: "idle" };
  const ctx: Ctx = { /* ... onCritical: 'throw' ... */ };
  const out: string[] = [];
  
  for (const line of lines) {
    const r = processLine(line, state, ctx);
    state = r.newState;
    if (state.state === "in-multiline") continue;
    out.push(r.output);
  }
  if (state.state === "in-multiline") {
    out.push(ctx.placeholder(state.pattern) + " (unclosed)");
  }
  return out.join("\n");
}
```

throw 시: `CriticalRedactionBlocked` → 호출자가 fallback 텍스트로 대체. 결과 string은 partial이므로 일관성 위해 throw가 명시적이다.

## 5. 외부 의존성

- 없음. node built-in (`node:stream`)만 사용.
- 빌드 시 zod (사용자 패턴 입력 validation)와 `@pi-via-discord/types`만.

## 6. 에러 처리

```typescript
export class RedactionError extends BaseError {}

export class CriticalRedactionBlocked extends RedactionError {
  constructor(public readonly pattern: RedactionPattern) {
    super(`Output blocked by critical pattern: ${pattern.id}`);
  }
}

export class PatternCompileError extends RedactionError {}
```

`CriticalRedactionBlocked`는 호출자가 반드시 catch해야 한다. 정책 결정 권한은 호출자(logger / reply renderer)에 있다.

## 7. 동시성 정책

- StreamRedactor instance는 single-consumer (Transform stream의 일반 규칙).
- 여러 stream을 동시에 만들어도 패턴 set은 공유 가능 (`CompiledPatternSet`은 immutable).
- in-multiline state는 instance-local이므로 stream간 간섭 없음.
- one-shot `redactString`은 stateless.

## 8. 테스트 전략

### Unit

- 각 빌트인 패턴의 positive / negative 케이스 fixture.
- chunk 경계 테스트: 매치 가능한 token을 1byte씩 split하여 stream에 feed → 같은 결과.
- UTF-8 multi-byte boundary 테스트: 한글/이모지가 byte 중간에서 split되어도 깨지지 않음.
- safe category는 metric만 남기고 output을 변경하지 않음.
- PEM block의 startMarker만 있고 endMarker 없는 케이스: `_flush()`에서 unclosed placeholder.
- entropy 패턴이 contextRegex 매치되지만 entropy 낮은 값에 false-positive 안 함.
- critical 'block' 모드에서 stream emit error.

### Property-based

- `fast-check`로 임의 string + 임의 chunk 분할 → 분할 무관하게 결과 동일성 보장.

### Fixtures

```
test/fixtures/redaction/
├─ discord-token.in.txt
├─ discord-token.out.txt
├─ pem-block.in.txt
├─ pem-block.out.txt
├─ entropy-env.in.txt
├─ entropy-env.out.txt
├─ unicode-mixed.in.txt   # 한글, 이모지, surrogate pair 안에 token 끼어 있는 케이스
└─ ...
```

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- placeholder 텍스트 형식 (`[REDACTED:builtin:discord-bot-token]` vs `***DISCORD-TOKEN***`).
- buffer 자료구조 (string vs Buffer accumulator).
- entropy 계산의 character set 처리 (ASCII vs Unicode).
- 빌트인 패턴 regex의 *내부 표현* (functional equivalence가 유지되면).
- 새 빌트인 high 카테고리 패턴 추가 (예: 새 LLM provider의 key 형식).

### 설계 변경 필수

- 빌트인 critical 카테고리 패턴의 제거 또는 약화.
- 빌트인 critical 패턴을 'high' 또는 'safe'로 격하.
- `onCritical: 'block'` 의 default 변경.
- multi-line 패턴의 maxLines 대폭 축소 (안전장치 약화).
- entropy 임계 대폭 완화 (false-negative 증가).
- chunk 경계 처리에서 line-buffered 모델 변경 (다른 모델로 가는 결정).
- `onCritical: 'passThrough'` 옵션 신설.

## 10. 설계서 cross-ref

- 설계서 §27.2 (Stream-aware secret redaction): §2, §4 전반.
- 설계서 §27.3 (Defense in depth): §4.5 critical block.
- 설계서 §27.4 (Log redaction): §15 (observability)에서 이 패키지 호출.
- 설계서 §27.6 (Token leak alert): §3.1 critical 카테고리 + §15.

## 11. 변경 영향

이 문서가 변경되면:

- 빌트인 패턴 변경: spec §15 (logger) + §09 (reply renderer)의 redaction 통합 부분 확인.
- placeholder 형식 변경: spec §15에서 사용자 보이는 텍스트 형식 검토.
- StreamRedactor 인터페이스 변경: 모든 호출자 spec (§15, §09, §07) 갱신.
- Critical block 정책 변경: 설계서 §27.3 + spec §09 (reply UX) 같이 봐야 함.
