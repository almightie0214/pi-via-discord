# 09 — Reply & Render

이 문서는 pi job의 출력(text/tool/event)을 Discord 메시지로 변환하고, edit coalescing과 2000자 continuation을 박는 layer다. 설계서 §15 전체와 §12.8 (in-progress snapshot warning)을 커버한다.

## 1. 책임 범위

이 패키지는 다음을 한다.

- Job 1개당 1개의 in-progress reply 구조 관리.
- Tool call/result event를 사용자에게 보여줄 trace로 rendering.
- text_delta accumulation + edit coalescing (rate limit 친화).
- 2000자 한계 도달 시 continuation message 생성.
- requestedBy attribution (메시지 발신자 표시).
- allowed_mentions로 `@everyone`, role mention 차단.
- In-progress 동안의 snapshot warning (read lane이 진행 중 mutate 동안 발신할 때).
- pi의 fire-and-forget UI 메서드 (`notify`, `setStatus`, `setWidget`) 처리.
- Discord native timestamp (`<t:1234:R>`) 변환.
- Final reply finalize (`finalFlushAlways`).
- Outbox 전송 wrapper (kind='approval', 'continuation', 'final', 'system_notice' 등).

이 패키지는 다음을 하지 않는다.

- Discord API 직접 호출 (§10 책임). 본 spec은 *payload 구성*만, 발신은 §10 outbox sender가 처리.
- approval button UI 결정 (§08). 본 spec은 button payload format만 제공.
- redaction (§12에서 호출). 본 spec은 호출자.

## 2. 인터페이스 정의

`packages/core/src/reply/index.ts`:

```typescript
export {
  type ReplyRenderer,
  createReplyRenderer,
} from "./renderer.js";

export {
  type ReplyStructure,
  type ReplyState,
  type ToolTraceEntry,
  type TextSection,
  type ContinuationLink,
  type AttributionInfo,
  type SnapshotWarning,
  type RenderResult,
  type EditCommand,
  type FinalCommand,
} from "./types.js";

export {
  type OutboxService,
  createOutboxService,
} from "./outbox.js";

export {
  buildAllowedMentions,
  type AllowedMentions,
} from "./mentions.js";

export {
  renderToolTrace,
  renderToolArgsSummary,
  renderToolResultSummary,
} from "./tool-trace.js";

export {
  ReplyError,
  ReplyBufferOverflow,
  ContinuationOverflow,
  OutboxSendFailed,
} from "./errors.js";
```

### ReplyRenderer (in-process)

```typescript
export interface ReplyRenderer {
  /**
   * Job 시작 시 호출. 초기 in-progress reply 생성.
   */
  begin(opts: {
    jobId: string;
    workspaceId: string;
    threadId: string;
    requestedBy: string;
    requestedByMention: string;        // discord.js 측에서 mention 텍스트 변환 후 전달
    triggerMessageId: string | null;
    lane: "mutate" | "read";
  }): void;
  
  /** 텍스트 chunk (pi의 text_delta). */
  appendTextDelta(jobId: string, delta: string): void;
  
  /** Tool 시작. */
  appendToolStart(jobId: string, entry: { toolCallId: string; toolName: string; argsSummary: string }): void;
  
  /** Tool 종료. */
  appendToolFinish(jobId: string, entry: { toolCallId: string; toolName: string; durationMs: number; ok: boolean; resultPreview: string }): void;
  
  /** Tool blocked by policy. */
  appendToolBlocked(jobId: string, entry: { toolCallId: string; toolName: string; reason: string }): void;
  
  /** 사고 표시 (default off). */
  appendThinking(jobId: string, delta: string): void;
  
  /** Auto retry 안내. */
  appendAutoRetry(jobId: string, info: { reason: string; attempt: number; ended?: boolean; ok?: boolean }): void;
  
  /** Pi의 fire-and-forget UI 메서드 처리. */
  handleUiFireAndForget(jobId: string, request: RpcExtensionUiRequest): void;
  
  /** Job 종료. final flush. */
  finalize(jobId: string, opts: { status: "success" | "failed" | "cancelled" | "timed_out"; exitCode: number | null }): Promise<void>;
  
  /**
   * Read lane이 mutate 진행 중 발신 시 사용. 현재 mutate state를 스냅샷으로 보여주고
   * "mutate가 진행 중이므로 결과가 변경될 수 있다"는 경고.
   */
  renderReadSnapshot(opts: {
    workspaceId: string;
    threadId: string;
    requestedBy: string;
    contentText: string;
    activeMutateJobId: string | null;
  }): { payload: SystemNoticePayload };
  
  /** §10 OutboxSender가 send 성공 후 Discord message id를 전달할 때 호출. */
  notifySent(outboxRowId: string, sentInfo: SentInfo): void;
  
  /** edit row가 retry limit까지 실패했을 때 새 continuation fallback을 만들기 위해 호출. */
  notifyEditFailed(jobId: string, lastError: string): void;
  
  /** 진행 중 job의 현재 state 조회 (디버그/테스트). */
  getState(jobId: string): ReplyState | null;
}

export interface SentInfo {
  discordMessageId: string;
  threadId: string;
}

export interface ReplyState {
  jobId: string;
  workspaceId: string;
  threadId: string;
  status: "in_progress" | "finalized";
  primaryMessageId: string | null;       // Discord message id (없으면 아직 발신 전)
  continuationMessageIds: string[];      // 이어진 messages
  textSections: TextSection[];
  toolTrace: ToolTraceEntry[];
  attribution: AttributionInfo;
  lane: "mutate" | "read";
  startedAt: number;
  lastEditAt: number | null;
  lastEditSentBuffer: number;            // 마지막 edit에 포함된 buffer index
}

export interface TextSection {
  index: number;
  text: string;
  finalized: boolean;
}

export interface ToolTraceEntry {
  toolCallId: string;
  toolName: string;
  argsSummary: string;
  status: "started" | "finished_ok" | "finished_fail" | "blocked";
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  resultPreview: string | null;
  blockReason: string | null;
}

export interface AttributionInfo {
  requestedBy: string;                   // user id
  requestedByMention: string;            // "<@id>" 형식
  triggerMessageId: string | null;
  triggerMessageLink: string | null;     // optional
}

export type SystemNoticePayload = {
  templateId: string;
  args: Record<string, string>;
};

export function createReplyRenderer(opts: {
  config: Config;
  logger: Logger;
  metrics: MetricsRegistry;
  redaction: CompiledPatternSet;
  outbox: OutboxService;
  jobs: JobRepo;
  workspaces: WorkspaceRepo;
}): ReplyRenderer;
```

### OutboxService

```typescript
export interface OutboxService {
  /**
   * 발신 row를 큐잉. 본 메서드는 단순 INSERT — 실제 발신은 §10 outbox sender가 처리.
   */
  enqueue(opts: {
    id?: string;            // 미지정 시 ULID
    threadId: string;
    kind: OutboxKind;
    refId?: string;
    payload: Record<string, unknown>;
  }): { id: string };
  
  /**
   * 기존 row의 payload update (edit coalescing의 in-place 갱신).
   */
  updatePayload(id: string, payload: Record<string, unknown>): { changed: boolean };
  
  /**
   * 발신 성공 시 callback. §02 schema의 outbox.discord_message_id와 sent_at/status를 저장하고,
   * notifySent callback을 통해 실행 중 ReplyState에도 message id를 전달한다.
   */
  markSent(id: string, sentInfo: { discordMessageId: string; sentAt?: string }): void;
  
  /**
   * 발신 실패 시 callback. attempts++, last_error 기록.
   * retry limit 미만이면 status는 pending 유지, limit 도달 시 failed로 전이한다.
   */
  markFailed(id: string, error: string): { attempts: number; terminal: boolean };
  
  /**
   * Pending row enumeration (§10 sender가 사용).
   */
  findPending(opts?: { limit?: number; threadId?: string }): OutboxRow[];
  
  /**
   * Cancel pending row (예: approval이 expired/superseded됐을 때).
   */
  cancel(id: string, reason: string): void;
  
  // ── adopt_confirm helpers ──────────────────────────────
  findExistingAdoptConfirm(threadId: string): OutboxRow | null;
  findByRefId(threadId: string, kind: OutboxKind, refId: string): OutboxRow | null;
  findLastReminder(refId: string): OutboxRow | null;
}

export type OutboxKind = "approval" | "continuation" | "final" | "adopt_confirm" | "reminder" | "system_notice";

export interface OutboxRow {
  id: string;
  threadId: string;
  kind: OutboxKind;
  refId: string | null;
  payloadJson: string;
  status: "pending" | "sent" | "failed" | "cancelled";
  attempts: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}
```

### AllowedMentions

```typescript
export interface AllowedMentions {
  parse: ("users" | "roles" | "everyone")[];
  users?: string[];
  roles?: string[];
  repliedUser?: boolean;
}

export function buildAllowedMentions(opts: {
  /** mention 허용할 user id (보통 requestedBy). */
  allowedUsers?: string[];
  /** role mention 허용 여부. default false. */
  allowRoles?: boolean;
  /** @everyone 허용. default false (절대 사용 안 함). */
  allowEveryone?: boolean;
  /** reply 대상 사용자를 ping할지. default false. */
  pingRepliedUser?: boolean;
}): AllowedMentions;
```

## 3. 데이터 모델

### 3.1 outbox 테이블

§02 §3.2에 정의된 그대로. 핵심:

- `payload_json`은 JSON serialize된 발신 payload. §10이 parse 후 발신.
- 현재 §02 schema에는 `outbox.discord_message_id` 컬럼이 있다. 발신 성공 후 message id는 `notifySent()` callback으로 DB와 in-memory `ReplyState`에 모두 반영한다.

### 3.2 ReplyState (in-memory)

`Map<jobId, ReplyState>`. process restart 시 사라짐. recovery 시 outbox row만으로 Discord message id를 복원할 수 없으므로 재구성하지 않는다. recovery 후 새 메시지로 recovery/final notice를 보낸다.

### 3.3 EditCommand / FinalCommand 형식

```typescript
export interface EditCommand {
  kind: "edit";
  messageId: string;       // Discord message id
  threadId: string;
  newContent: string;
  embeds?: unknown[];
  components?: unknown[];
  allowedMentions: AllowedMentions;
}

export interface FinalCommand {
  kind: "send_continuation" | "send_final";
  threadId: string;
  refMessageId: string | null;     // reply_to_message
  content: string;
  embeds?: unknown[];
  components?: unknown[];
  allowedMentions: AllowedMentions;
}
```

§10 outbox sender가 이 command를 받아 discord.js로 변환.

### 3.4 Coalescing 정책

```typescript
interface CoalesceConfig {
  // edit 호출 사이의 최소 간격. Discord rate limit 친화.
  minIntervalMs: number;      // default 1000
  // 마지막 edit 이후 N ms가 지났으면 강제 flush.
  maxBufferMs: number;        // default 1500
  // continuation 만들 임계 (글자수). 2000 - safety margin.
  continuationThreshold: number;  // default 1900
  // job 종료 시 항상 final flush.
  finalFlushAlways: boolean;  // default true
}
```

### 3.5 Storage compatibility

§02 schema의 `outbox.discord_message_id`는 발신 성공 후 저장된다. ReplyRenderer는 정상 실행 중에는 §10 outbox sender의 `notifySent(outboxRowId, sentInfo)` callback으로 ReplyState를 갱신하고, restart recovery에서는 이 컬럼을 audit/fallback 근거로 사용할 수 있다.

정책:

- process lifetime 중 edit/continuation은 in-memory `ReplyState.primaryMessageId`를 사용한다.
- parent restart 후에는 과거 in-progress stream buffer를 재구성하지 않는다. 대신 DB에 저장된 job/outbox 상태로 deterministic recovery notice 또는 final notice를 보낸다.
- `outbox.discord_message_id`가 있는 경우 기존 메시지 edit을 우선 시도한다. edit 대상이 없거나 Discord가 거절하면 bounded fallback message를 생성하고, 모든 fallback은 outbox row로 감사 가능해야 한다.

### 3.6 Outbox failure semantics

`markFailed()`는 attempts를 증가시킨다. attempts가 retry limit 미만이면 status는 `pending`으로 유지해 §10 sender가 재시도한다. retry limit에 도달했을 때만 status=`failed`로 전이한다. `findPending()`은 status=`pending`만 반환한다.

## 4. 알고리즘

### 4.1 begin

```typescript
begin(opts) {
  const state: ReplyState = {
    jobId: opts.jobId,
    workspaceId: opts.workspaceId,
    threadId: opts.threadId,
    status: "in_progress",
    primaryMessageId: null,
    continuationMessageIds: [],
    textSections: [{ index: 0, text: "", finalized: false }],
    toolTrace: [],
    attribution: {
      requestedBy: opts.requestedBy,
      requestedByMention: opts.requestedByMention,
      triggerMessageId: opts.triggerMessageId,
      triggerMessageLink: opts.triggerMessageId ? this.buildMessageLink(opts.threadId, opts.triggerMessageId) : null,
    },
    lane: opts.lane,
    startedAt: Date.now(),
    lastEditAt: null,
    lastEditSentBuffer: 0,
  };
  this.states.set(opts.jobId, state);
  
  // 즉시 send (in-progress placeholder).
  // payload는 단순한 "Starting..." 메시지로.
  const payload = this.buildInitialPayload(state);
  this.outbox.enqueue({
    threadId: opts.threadId,
    kind: "system_notice",
    refId: opts.jobId,
    payload,
  });
  // outbox sender가 send 후 notifySent(row.id, { discordMessageId }) 콜백을 호출한다.
  // DB schema는 sent_at만 저장하고, Discord message id는 in-memory ReplyState에 보존한다.
}

private buildInitialPayload(state: ReplyState): Record<string, unknown> {
  return {
    refKind: "in_progress_initial",
    jobId: state.jobId,
    workspaceId: state.workspaceId,
    text: this.formatInProgressText(state, ""),
    attribution: state.attribution,
    embeds: [],
    components: [],
    allowedMentions: buildAllowedMentions({ allowedUsers: [state.attribution.requestedBy] }),
  };
}

private formatInProgressText(state: ReplyState, accumulated: string): string {
  // 표준 format:
  //   ▶ <requested_by_mention> requested at <native_timestamp>
  //   <accumulated text>
  //   <tool trace>
  //   <status footer>
  const parts: string[] = [];
  parts.push(`▶ ${state.attribution.requestedByMention} · ${this.toNativeTimestamp(state.startedAt, "R")}`);
  
  if (accumulated.trim()) {
    parts.push("");
    parts.push(accumulated);
  }
  
  if (state.toolTrace.length > 0) {
    parts.push("");
    parts.push(this.formatToolTrace(state.toolTrace));
  }
  
  parts.push("");
  parts.push(`_in progress · <a:dot:placeholder> ${this.toNativeTimestamp(state.startedAt, "R")}_`);
  
  const joined = parts.join("\n");
  return this.applyRedaction(joined);
}

private toNativeTimestamp(epochMs: number, style: "R" | "f" | "F" | "D" | "t" | "T" = "R"): string {
  return `<t:${Math.floor(epochMs / 1000)}:${style}>`;
}
```

### 4.2 Text delta accumulation

```typescript
appendTextDelta(jobId: string, delta: string): void {
  const state = this.states.get(jobId);
  if (!state) return;
  
  // 마지막 section에 append.
  const lastSection = state.textSections[state.textSections.length - 1];
  if (lastSection.finalized) {
    state.textSections.push({ index: state.textSections.length, text: delta, finalized: false });
  } else {
    lastSection.text += delta;
  }
  
  this.scheduleCoalesceFlush(jobId);
}

private scheduleCoalesceFlush(jobId: string): void {
  // Coalesce timer가 이미 있으면 갱신.
  const existing = this.coalesceTimers.get(jobId);
  if (existing) clearTimeout(existing);
  
  const cfg = this.config.reply.coalesce;
  const timer = setTimeout(() => this.flushCoalesce(jobId).catch((err) => this.logger.error({ err, jobId }, "coalesce flush failed")), cfg.maxBufferMs);
  this.coalesceTimers.set(jobId, timer);
  
  // 즉시 flush 가능한지 (minInterval 경과)?
  const state = this.states.get(jobId);
  if (!state || !state.primaryMessageId) return;     // primary 발신 전엔 flush 안 함.
  
  const now = Date.now();
  if (state.lastEditAt === null || now - state.lastEditAt >= cfg.minIntervalMs) {
    // 즉시 flush.
    this.flushCoalesce(jobId).catch((err) => this.logger.error({ err, jobId }, "coalesce immediate flush failed"));
  }
}

private async flushCoalesce(jobId: string): Promise<void> {
  const state = this.states.get(jobId);
  if (!state || state.status === "finalized") return;
  
  const cfg = this.config.reply.coalesce;
  
  // 1) primaryMessageId 없으면 send 대기 — 아직 초기 메시지가 발신 안 됨.
  if (!state.primaryMessageId) {
    return;
  }
  
  // 2) 현재 accumulated text + tool trace의 총 길이 계산.
  const fullText = this.formatInProgressText(state, this.allText(state));
  
  // 3) 2000자 임계 도달?
  if (fullText.length >= cfg.continuationThreshold) {
    await this.splitToContinuation(state, fullText);
    return;
  }
  
  // 4) Edit primary message.
  this.outbox.enqueue({
    // edit row는 매번 새 ULID를 사용한다. 같은 deterministic id를 재사용하면
    // 이미 sent 된 outbox row와 충돌하므로 금지.
    threadId: state.threadId,
    kind: "continuation",
    refId: state.jobId,
    payload: {
      refKind: "edit_in_progress",
      targetMessageId: state.primaryMessageId,
      jobId: state.jobId,
      text: fullText,
      attribution: state.attribution,
      allowedMentions: buildAllowedMentions({ allowedUsers: [state.attribution.requestedBy] }),
    },
  });
  
  state.lastEditAt = Date.now();
}

private allText(state: ReplyState): string {
  // 모든 section 합쳐서 반환.
  return state.textSections.map((s) => s.text).join("\n\n");
}
```

### 4.3 Continuation 처리

2000자 한계 도달 시:

```typescript
private async splitToContinuation(state: ReplyState, fullText: string): Promise<void> {
  // 1) primary message에 들어갈 부분과 continuation으로 넘길 부분 분리.
  // 가능한 경계 (우선순위): 끝에서부터 가까운 paragraph break > 줄바꿈 > 단어 경계.
  const cfg = this.config.reply.coalesce;
  const splitAt = this.findSplitPoint(fullText, cfg.continuationThreshold);
  
  const primaryPart = fullText.slice(0, splitAt);
  const continuationPart = fullText.slice(splitAt);
  
  // 2) primary message edit (final form, status footer 제거 + "continued ↓" indicator).
  const finalizedPrimary = primaryPart.replace(/_in progress.*$/m, "").trim() + "\n\n_↓ continued_";
  
  this.outbox.enqueue({
    threadId: state.threadId,
    kind: "continuation",
    refId: state.jobId,
    payload: {
      refKind: "edit_finalize_primary",
      targetMessageId: state.primaryMessageId,
      jobId: state.jobId,
      text: finalizedPrimary,
      attribution: state.attribution,
      allowedMentions: buildAllowedMentions({ allowedUsers: [state.attribution.requestedBy] }),
    },
  });
  
  // 3) 새 continuation message 발신.
  const continuationPayload: Record<string, unknown> = {
    refKind: "send_continuation",
    jobId: state.jobId,
    text: this.formatInProgressText(state, continuationPart),
    attribution: state.attribution,
    allowedMentions: buildAllowedMentions({ allowedUsers: [state.attribution.requestedBy] }),
  };
  this.outbox.enqueue({
    threadId: state.threadId,
    kind: "continuation",
    refId: state.jobId,
    payload: continuationPayload,
  });
  
  // 4) Primary가 'finalized' 됐다 표시. 이후 추가 text는 continuation에 쌓임.
  // 단순화: primary section을 finalized로, 새 section 시작.
  state.textSections.forEach((s) => { s.finalized = true; });
  state.textSections.push({ index: state.textSections.length, text: "", finalized: false });
  
  // primaryMessageId는 edit 대상이었던 과거 메시지를 가리킨다. 새 continuation 발신 성공 시
  // notifySent callback이 state.continuationMessageIds에 추가하고 state.primaryMessageId를
  // 최신 in-progress message id로 교체한다.
  
  state.lastEditAt = Date.now();
}

private findSplitPoint(text: string, hardLimit: number): number {
  // 1) hardLimit 이하의 마지막 paragraph break (\n\n) 찾기.
  const para = text.lastIndexOf("\n\n", hardLimit);
  if (para > hardLimit * 0.5) return para;
  
  // 2) 마지막 줄바꿈.
  const lf = text.lastIndexOf("\n", hardLimit);
  if (lf > hardLimit * 0.5) return lf;
  
  // 3) 마지막 단어 경계.
  const space = text.lastIndexOf(" ", hardLimit);
  if (space > hardLimit * 0.5) return space;
  
  // 4) 강제 단순 자르기.
  return hardLimit;
}
```

#### 추가 continuation 발생 시

continuation message 자체도 2000자에 도달하면 또 새 continuation. 이는 위 알고리즘이 자연 재귀적용:

- `state.primaryMessageId`가 최근 continuation message로 교체됨.
- 다음 `flushCoalesce` 또는 `splitToContinuation`이 같은 처리.

### 4.4 Tool trace rendering

```typescript
appendToolStart(jobId: string, entry: { toolCallId: string; toolName: string; argsSummary: string }): void {
  const state = this.states.get(jobId);
  if (!state) return;
  
  state.toolTrace.push({
    toolCallId: entry.toolCallId,
    toolName: entry.toolName,
    argsSummary: entry.argsSummary,
    status: "started",
    startedAt: Date.now(),
    finishedAt: null,
    durationMs: null,
    resultPreview: null,
    blockReason: null,
  });
  
  this.scheduleCoalesceFlush(jobId);
}

appendToolFinish(jobId: string, entry): void {
  const state = this.states.get(jobId);
  if (!state) return;
  
  const trace = state.toolTrace.find((t) => t.toolCallId === entry.toolCallId);
  if (!trace) {
    // started를 못 받음 — orphan finish. trace를 새로 추가.
    state.toolTrace.push({
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      argsSummary: "",
      status: entry.ok ? "finished_ok" : "finished_fail",
      startedAt: Date.now() - entry.durationMs,
      finishedAt: Date.now(),
      durationMs: entry.durationMs,
      resultPreview: entry.resultPreview,
      blockReason: null,
    });
  } else {
    trace.status = entry.ok ? "finished_ok" : "finished_fail";
    trace.finishedAt = Date.now();
    trace.durationMs = entry.durationMs;
    trace.resultPreview = entry.resultPreview;
  }
  
  this.scheduleCoalesceFlush(jobId);
}

appendToolBlocked(jobId: string, entry): void {
  const state = this.states.get(jobId);
  if (!state) return;
  
  let trace = state.toolTrace.find((t) => t.toolCallId === entry.toolCallId);
  if (!trace) {
    trace = {
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      argsSummary: "",
      status: "blocked",
      startedAt: Date.now(),
      finishedAt: Date.now(),
      durationMs: 0,
      resultPreview: null,
      blockReason: entry.reason,
    };
    state.toolTrace.push(trace);
  } else {
    trace.status = "blocked";
    trace.finishedAt = Date.now();
    trace.blockReason = entry.reason;
  }
  
  this.scheduleCoalesceFlush(jobId);
}
```

#### Trace rendering

```typescript
private formatToolTrace(trace: ToolTraceEntry[]): string {
  const lines: string[] = ["**Tools used:**"];
  for (const t of trace) {
    const statusGlyph = this.toolStatusGlyph(t);
    const duration = t.durationMs !== null ? ` (${Math.round(t.durationMs)}ms)` : "";
    let line = `${statusGlyph} \`${t.toolName}\`${duration}`;
    if (t.argsSummary) line += ` — ${t.argsSummary}`;
    if (t.status === "blocked" && t.blockReason) line += `\n  └ blocked: ${t.blockReason}`;
    if (t.status === "finished_fail" && t.resultPreview) line += `\n  └ ${t.resultPreview.slice(0, 100)}`;
    lines.push(line);
  }
  return lines.join("\n");
}

private toolStatusGlyph(t: ToolTraceEntry): string {
  switch (t.status) {
    case "started": return "⏳";
    case "finished_ok": return "✓";
    case "finished_fail": return "✗";
    case "blocked": return "🛑";
  }
}
```

#### Args summary

```typescript
export function renderToolArgsSummary(toolName: string, args: any): string {
  switch (toolName) {
    case "bash":
      return typeof args?.command === "string" ? truncate(args.command, 80) : "";
    case "edit":
    case "write":
      return typeof args?.path === "string" ? args.path : (typeof args?.file === "string" ? args.file : "");
    case "read":
      return typeof args?.path === "string" ? args.path : "";
    case "grep":
      return typeof args?.pattern === "string" ? truncate(args.pattern, 60) : "";
    case "find":
    case "ls":
      return typeof args?.path === "string" ? args.path : "";
    default:
      return truncate(JSON.stringify(args ?? {}), 80);
  }
}

function truncate(s: string, limit: number): string {
  if (s.length <= limit) return s;
  return s.slice(0, limit - 1) + "…";
}
```

#### Result summary

```typescript
export function renderToolResultSummary(toolName: string, result: any): string {
  // pi의 tool_result 의 content를 단순 텍스트로 변환.
  if (typeof result === "string") return truncate(result, 200);
  
  if (Array.isArray(result?.content)) {
    const text = result.content
      .map((c: any) => typeof c?.text === "string" ? c.text : "")
      .filter(Boolean)
      .join(" ");
    return truncate(text, 200);
  }
  
  if (typeof result?.text === "string") return truncate(result.text, 200);
  
  return "";
}
```

### 4.5 Attribution

```typescript
// requestedBy mention 변환은 §10에서 사전 처리 후 begin()에 전달.
// 본 spec은 string 그대로 사용.

private buildMessageLink(threadId: string, messageId: string): string | null {
  // Discord message link에는 guild id가 필요하다. ReplyRenderer는 guild id를 소유하지 않으므로
  // 여기서 임의 scheme을 만들지 않는다. §10 Discord layer가 guild/channel/thread 정보를 갖고
  // https://discord.com/channels/<guild>/<thread>/<message> 형태로 채운다.
  return null;
}
```

attribution은 메시지 본문 상단 한 줄로 표시 (§4.1 formatInProgressText 참고).

```
▶ <@222...> · <t:1715000000:R>
```

Discord 클라이언트에서 `<@222...>`는 사용자 mention으로 자동 변환되며, `<t:1715000000:R>`는 "5 minutes ago" 같은 native timestamp.

### 4.6 Allowed mentions

```typescript
export function buildAllowedMentions(opts): AllowedMentions {
  const parse: AllowedMentions["parse"] = [];
  
  // users는 명시 user id만 허용 — parse는 빈 채로 두고 users 배열로 명시.
  // (parse에 'users'를 넣으면 임의 user mention이 모두 통과됨)
  
  if (opts.allowEveryone === true) {
    parse.push("everyone");
  }
  if (opts.allowRoles === true) {
    parse.push("roles");
  }
  
  return {
    parse,
    users: opts.allowedUsers ?? [],
    roles: [],
    repliedUser: opts.pingRepliedUser ?? false,
  };
}
```

기본: 명시한 user만 ping, role/everyone은 절대 ping 안 함, reply에 ping 안 함.

이 설정은 모든 outbox 발신에 적용. discord.js의 `MessageOptions.allowedMentions`에 그대로 매핑.

### 4.7 In-progress snapshot warning

설계서 §12.8.

```typescript
renderReadSnapshot(opts): { payload: SystemNoticePayload } {
  // mutate 진행 중에 read가 들어왔다.
  // 빠른 답을 주되, "현재 state는 변경 중"이라는 경고를 첨부.
  
  if (opts.activeMutateJobId === null) {
    // mutate 진행 중이 아님 — 일반 read response.
    return {
      payload: {
        templateId: "read.snapshot",
        args: { content: opts.contentText },
      },
    };
  }
  
  return {
    payload: {
      templateId: "read.snapshot_with_warning",
      args: {
        content: opts.contentText,
        warning: `⚠ Mutate job in progress (jobId=${opts.activeMutateJobId}). This snapshot may be stale.`,
      },
    },
  };
}
```

이는 §07 (job-runtime)의 read job runner가 호출. read의 결과를 보여줄 때 mutate가 진행 중이면 자동 첨부.

### 4.8 Pi fire-and-forget UI 처리

```typescript
handleUiFireAndForget(jobId: string, request: RpcExtensionUiRequest): void {
  const state = this.states.get(jobId);
  if (!state) return;
  
  switch (request.method) {
    case "notify": {
      const text = String(request.message ?? "");
      const kind = String(request.kind ?? "info");
      // 사용자에게 표시되는 short notice. tool trace 안에 별도 entry로.
      this.appendNotification(jobId, { text, kind });
      break;
    }
    case "setStatus": {
      // pi가 footer status를 set. 우리는 in-progress footer에 mirror.
      const text = String(request.text ?? "");
      const id = String(request.id ?? "default");
      state.pendingStatuses ??= new Map();
      state.pendingStatuses.set(id, text);
      this.scheduleCoalesceFlush(jobId);
      break;
    }
    case "setWidget": {
      // setWidget은 TUI 전용. 우리는 무시 (또는 가벼운 안내).
      this.logger.debug({ jobId, request }, "setWidget ignored");
      break;
    }
    case "setTitle": {
      // pi의 title 변경. 우리는 무시.
      break;
    }
    default:
      this.logger.warn({ jobId, method: request.method }, "unknown ui fire-and-forget");
  }
}

private appendNotification(jobId: string, n: { text: string; kind: string }): void {
  const state = this.states.get(jobId);
  if (!state) return;
  
  // 토스트 식 텍스트.
  state.notifications ??= [];
  state.notifications.push({
    ts: Date.now(),
    text: n.text,
    kind: n.kind,
  });
  
  // notification은 in-progress 메시지 footer 위에 표시.
  this.scheduleCoalesceFlush(jobId);
}
```

#### 형식 (in-progress)

```
▶ <@222...> · <t:...:R>

(tool trace)

<notifications joined by newline, with [ⓘ] glyph>

(status text 1줄)

_in progress · <t:...:R>_
```

### 4.9 finalize

```typescript
async finalize(jobId: string, opts: { status: ...; exitCode: number | null }): Promise<void> {
  const state = this.states.get(jobId);
  if (!state) return;
  
  // 1) 진행 중 timer cleanup.
  const timer = this.coalesceTimers.get(jobId);
  if (timer) clearTimeout(timer);
  this.coalesceTimers.delete(jobId);
  
  state.status = "finalized";
  
  // 2) Final text 생성 — status footer를 결과 표시로 교체.
  const summary = this.buildFinalSummary(state, opts);
  const finalText = this.formatFinalText(state, summary);
  
  // 3) 마지막 message가 primary이면 edit, 아니면 continuation을 edit.
  const targetMessageId = state.continuationMessageIds.length > 0
    ? state.continuationMessageIds[state.continuationMessageIds.length - 1]
    : state.primaryMessageId;
  
  if (!targetMessageId) {
    // 첫 발신도 안 됨 — 새 메시지 발신.
    this.outbox.enqueue({
      threadId: state.threadId,
      kind: "final",
      refId: state.jobId,
      payload: {
        refKind: "send_final_new",
        text: finalText,
        attribution: state.attribution,
        allowedMentions: buildAllowedMentions({ allowedUsers: [state.attribution.requestedBy] }),
      },
    });
    return;
  }
  
  // 4) Edit 형태로 final.
  this.outbox.enqueue({
    threadId: state.threadId,
    kind: "final",
    refId: state.jobId,
    payload: {
      refKind: "edit_final",
      targetMessageId,
      text: finalText,
      attribution: state.attribution,
      allowedMentions: buildAllowedMentions({ allowedUsers: [state.attribution.requestedBy] }),
    },
  });
  
  // 5) Metric.
  this.metrics.histogram("job.duration_ms", Date.now() - state.startedAt, { status: opts.status });
}

private buildFinalSummary(state: ReplyState, opts: { status: ...; exitCode: number | null }): string {
  // status별 글러프 + 텍스트.
  switch (opts.status) {
    case "success": return `✅ Done · ${this.toNativeTimestamp(Date.now(), "R")}`;
    case "failed": return `❌ Failed (exit ${opts.exitCode ?? "?"}) · ${this.toNativeTimestamp(Date.now(), "R")}`;
    case "cancelled": return `🚫 Cancelled · ${this.toNativeTimestamp(Date.now(), "R")}`;
    case "timed_out": return `⏱ Timed out · ${this.toNativeTimestamp(Date.now(), "R")}`;
  }
}

private formatFinalText(state: ReplyState, summary: string): string {
  const parts: string[] = [];
  parts.push(`▶ ${state.attribution.requestedByMention} · ${this.toNativeTimestamp(state.startedAt, "R")}`);
  
  const accumulated = this.allText(state).trim();
  if (accumulated) {
    parts.push("");
    parts.push(accumulated);
  }
  
  if (state.toolTrace.length > 0) {
    parts.push("");
    parts.push(this.formatToolTrace(state.toolTrace));
  }
  
  if (state.notifications && state.notifications.length > 0) {
    parts.push("");
    parts.push(state.notifications.map((n) => `ⓘ ${n.text}`).join("\n"));
  }
  
  parts.push("");
  parts.push(`_${summary}_`);
  
  const joined = parts.join("\n");
  
  // 최종도 길이 검증. 2000자 초과 시 continuation으로 또 분리.
  // 단, finalize는 호출자가 await하므로 enqueue가 async가 아니어도 OK.
  // 단순화: 마지막 message가 너무 길면 footer만 따로.
  if (joined.length <= 2000) {
    return this.applyRedaction(joined);
  }
  
  // 분리. final edit payload가 2000자를 넘으면 앞부분을 현재 메시지에 edit하고,
  // 나머지는 새 continuation으로 보낸다. outbox sender는 created_at 순서대로 보내므로
  // edit row를 먼저 enqueue한 뒤 continuation row를 enqueue해야 한다.
  const splitAt = this.findSplitPoint(joined, 1900);
  const last = joined.slice(splitAt);
  // 나머지는 새 continuation으로 발신.
  this.outbox.enqueue({
    threadId: state.threadId,
    kind: "continuation",
    refId: state.jobId,
    payload: {
      refKind: "send_continuation",
      jobId: state.jobId,
      text: this.applyRedaction(last),
      attribution: state.attribution,
      allowedMentions: buildAllowedMentions({ allowedUsers: [state.attribution.requestedBy] }),
    },
  });
  return this.applyRedaction(joined.slice(0, splitAt) + "\n\n_↓ continued_");
}

private applyRedaction(text: string): string {
  try {
    return redactString(text, this.redaction);
  } catch (err) {
    if (err instanceof CriticalRedactionBlocked) {
      // critical redaction. 전체 text를 mask로 대체.
      this.logger.warn({ patternId: err.pattern.id }, "critical redaction in final text");
      return `[OUTPUT BLOCKED: critical pattern detected (${err.pattern.id})]`;
    }
    throw err;
  }
}
```

`finalFlushAlways = true`인 한 finalize는 항상 호출되어 최소 하나의 final 메시지를 보장.

### 4.10 Discord native timestamp

`<t:<unix-seconds>:<style>>` 형식. style:

- `t` — short time (16:45)
- `T` — long time (16:45:00)
- `d` — short date (2026/5/11)
- `D` — long date (2026년 5월 11일)
- `f` — short date/time (2026년 5월 11일 16:45)
- `F` — long date/time (월요일, 2026년 5월 11일 16:45)
- `R` — relative ("5분 전", "in 2 hours")

기본 우리 사용:

- attribution: `<t:...:R>` (시작 시각 기준 상대)
- finalize footer: `<t:...:R>` (종료 시각)
- approval timeout 표시: `<t:...:F>` (특정 시각)

discord의 자체 i18n으로 사용자 locale에 맞게 자동 표시.

### 4.11 Outbox sender callback integration

Outbox sender (§10)는 row를 발신 후 callback으로 `state.primaryMessageId` 또는 `continuationMessageIds` 갱신해야 한다. 패턴:

```typescript
export interface SentInfo {
  discordMessageId: string;
  threadId: string;
  createdAt: string;
}

// 본 spec이 outbox sender에 노출하는 callback registry.
private replyStateUpdaters = new Map<string, (sentInfo: SentInfo) => void>();

registerSentCallback(outboxRowId: string, callback: (sentInfo: SentInfo) => void): void {
  this.replyStateUpdaters.set(outboxRowId, callback);
}

// outbox sender가 markSent 시점에 호출.
notifySent(outboxRowId: string, sentInfo: SentInfo): void {
  const cb = this.replyStateUpdaters.get(outboxRowId);
  if (cb) {
    try { cb(sentInfo); } catch (err) { this.logger.error({ err, outboxRowId }, "sent callback failed"); }
    this.replyStateUpdaters.delete(outboxRowId);
  }
}
```

`enqueue` 시 우리가 `replyStateUpdaters.set(...)`. callback이 `state.primaryMessageId = sentInfo.discordMessageId` 같은 식.

```typescript
// renderer 안에서:
const row = this.outbox.enqueue({...});
this.outboxIntegration.registerSentCallback(row.id, (info) => {
  if (state.primaryMessageId === null) {
    state.primaryMessageId = info.discordMessageId;
  } else {
    state.continuationMessageIds.push(info.discordMessageId);
  }
});
```

### 4.12 Edit 실패 → 새 message fallback

Discord API가 가끔 edit을 거부 (메시지 너무 오래됨, 권한 변경 등). 우리 정책:

- edit이 attempts >= 3 실패하면 outbox sender가 본 spec에 통보.
- 본 spec은 같은 내용을 새 continuation message로 발신 + 기존 메시지에는 "(edit failed; continued below)" 표시 시도 (실패 시 그냥 무시).

```typescript
notifyEditFailed(jobId: string, lastError: string): void {
  const state = this.states.get(jobId);
  if (!state) return;
  
  this.logger.warn({ jobId, lastError }, "edit failed, fallback to new continuation");
  
  // 새 continuation으로 그냥 발신.
  const fullText = this.formatInProgressText(state, this.allText(state));
  this.outbox.enqueue({
    threadId: state.threadId,
    kind: "continuation",
    refId: state.jobId,
    payload: {
      refKind: "send_continuation_after_edit_failure",
      jobId,
      text: fullText,
      attribution: state.attribution,
      allowedMentions: buildAllowedMentions({ allowedUsers: [state.attribution.requestedBy] }),
    },
  });
}
```

### 4.13 Status naming compatibility

Job final status는 §02/§07과 동일하게 `success | failed | cancelled | timed_out`를 사용한다. 이 문서에서는 과거 `succeeded` 표현을 쓰지 않는다. Approval timeout은 §08 기준 `expired`이고, job timeout과 구분한다.

### 4.14 Approval / attachment warning payloads

ReplyRenderer는 다음 system notice template도 렌더링해야 한다. 실제 문구/i18n은 §10 또는 renderer template catalog에서 관리한다.

- `attachment.rejected` / `attachment.truncated` — §06 AttachmentProcessor 결과 표시.
- `approval.requested` / `approval.decided` / `approval.expired` — §08 approval outbox payload 표시.
- `policy.fail_closed` — §08/§07 policy extension load verification 실패 표시.
- `read.snapshot_with_warning` — active mutate job 중 read 결과 표시.

## 5. 외부 의존성

- `@pi-via-discord/storage` — OutboxRepo.
- `@pi-via-discord/redaction` — redactString.
- `@pi-via-discord/observability` — Logger, MetricsRegistry.
- `@pi-via-discord/config` — Config.
- 내부: JobRepo, WorkspaceRepo.
- npm: 없음 (Node 내장만).

## 6. 에러 처리

```typescript
export class ReplyError extends BaseError {}
export class ReplyBufferOverflow extends ReplyError {}
export class ContinuationOverflow extends ReplyError {}
export class OutboxSendFailed extends ReplyError {}
```

- 작은 에러 (redaction critical 등): 안내 텍스트로 대체 + 진행.
- 큰 에러 (state 없음): debug log + skip.
- 매우 큰 에러: 호출자에게 throw.

## 7. 동시성 정책

- ReplyState는 jobId당 1개. 같은 job에서 concurrent append (text_delta + tool_*)가 동시 도착해도 Map 접근이 atomic.
- coalesce timer는 jobId별 1개. 새 timer 생성 전 기존 cancel.
- outbox enqueue는 single SQLite write로 atomic.
- 같은 job에 대해 finalize와 append가 race하면 state.status='finalized' 이후 append는 무시.

## 8. 테스트 전략

### Unit

- formatInProgressText의 attribution + tool trace + footer 합.
- findSplitPoint의 paragraph break 우선순위.
- 2000자 임계 도달 시 continuation 발생.
- toolStatusGlyph의 4가지 상태.
- renderToolArgsSummary의 known tools (bash/edit/write/grep).
- buildAllowedMentions의 default (everyone/roles 차단).
- toNativeTimestamp format.
- finalize 시 status별 footer.

### Integration

- mock outbox + 100 text_delta 이벤트 → 적절한 coalesce 횟수.
- 2000자 임계: 정확한 splitPoint에서 분리.
- tool_started → tool_finished + ok 표시.
- read snapshot warning이 active mutate 시.
- critical redaction 발생 시 placeholder 대체.

### Fixtures

```
test/fixtures/reply/
├─ in-progress-with-tools.expected.md
├─ continuation-split.expected.md
├─ final-failed.expected.md
└─ ...
```

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- attribution prefix 형식 ("▶" 대신 다른 글리프).
- tool status glyph 변경.
- coalesce timer 정밀도.
- continuation warning 문구. `continuationThreshold=1900`은 고정한다.
- in-progress footer 텍스트.
- finalize summary 텍스트.
- thinking display 표시 방식 (현재 default off).
- notifications 표시 위치 (footer 위 vs trace 안).

### 설계 변경 필수

- allowed_mentions의 `everyone` / `roles` default 허용.
- attribution 표시 제거 (감사 추적성 약화).
- 2000자 continuation 정책 제거 (Discord error 위험).
- finalFlushAlways default 변경 (final 누락 위험).
- redaction critical 시 stream 통과 (output에 token leak).
- in-progress snapshot warning 제거.
- Discord native timestamp 대신 우리가 직접 변환 (사용자 locale 정보 누락).
- coalesce minInterval 1초 단축 (rate limit 위험).

## 10. 설계서 cross-ref

- 설계서 §15.1 (Reply 구조): §3.
- 설계서 §15.2 (Tool trace): §4.4.
- 설계서 §15.3 (Continuation): §4.3.
- 설계서 §15.4 (Edit coalescing): §4.2, §4.3.
- 설계서 §15.5 (Attribution): §4.5.
- 설계서 §15.6 (allowed_mentions): §4.6.
- 설계서 §15.7 (final flush): §4.9.
- 설계서 §12.8 (Read snapshot warning): §4.7.

## 11. 변경 영향

- ReplyRenderer 인터페이스 변경: §07 (job-runtime), §06 (read snapshot 호출자) wiring.
- outbox payload 형식 변경: §10 outbox sender 점검.
- attribution 형식 변경: 사용자 가이드.
- redaction 통합 변경: §12 spec 동시 검토.
