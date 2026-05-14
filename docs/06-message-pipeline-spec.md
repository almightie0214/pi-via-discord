# 06 — Message Pipeline

이 문서는 Discord 메시지가 도착해서 lane이 결정되고 inbox에 적재되어 처리 파이프라인에 들어갈 때까지의 명세다. 설계서 §13 전체와 §12.5 ~ §12.7 (lane / NL safety)을 커버한다.

## 1. 책임 범위

이 패키지는 다음을 한다.

- Discord MESSAGE_CREATE / MESSAGE_UPDATE event를 받아 첫 단계 필터링 (bot/webhook/empty).
- 사용자 권한 검사 (§03 authorize) 적용.
- Message Content Intent fallback mode 처리 (`required` / `mention_only` / `slash_only`).
- inbox에 row INSERT (idempotent via PRIMARY KEY).
- Lane 결정 (control / read / mutate / ambiguous / ignored).
- Natural language command 분류 (slash command alias, destructive intent, negation marker).
- Affirmative intent 강제 (질문/가정/부정형 제외).
- Debounce window 안에서 메시지 batch 묶기.
- Attachment 처리 (size/MIME/SVG; 실제 redaction은 §12).
- ignored_message_count 증가 (권한 없는 사용자).

이 패키지는 다음을 하지 않는다.

- Job 실행 (§07 책임). 본 spec은 lane 결정 후 job dispatch 큐로 넘김.
- Reply 발신 (§09 책임).
- Slash command 처리 (§10 책임). 본 spec은 일반 메시지만.
- Adopt 자체 (§05 책임). 본 spec은 첫 메시지일 때 §05.tryAdoptThread 호출.

## 2. 인터페이스 정의

`packages/core/src/message-pipeline/index.ts`:

```typescript
export {
  type MessagePipeline,
  createMessagePipeline,
} from "./pipeline.js";

export {
  type IncomingMessage,
  type FilteredMessage,
  type Lane,
  type LaneClassification,
  type NLClassification,
  type AttachmentDecision,
  type DebounceFlushReason,
  type ProcessingDecision,
  type IgnoreReason,
} from "./types.js";

export {
  createNLClassifier,
  type NLClassifier,
  type NLPattern,
  builtinNLPatterns,
} from "./nl-classifier.js";

export {
  createLaneRouter,
  type LaneRouter,
} from "./lane-router.js";

export {
  createDebounceWindow,
  type DebounceWindow,
} from "./debounce.js";

export {
  createAttachmentProcessor,
  type AttachmentProcessor,
} from "./attachments.js";

export {
  MessagePipelineError,
  AttachmentTooLarge,
  AttachmentBlocked,
  IntentNotAvailable,
} from "./errors.js";
```

### MessagePipeline (entry)

```typescript
export interface IncomingMessage {
  messageId: string;        // Discord snowflake
  channelId: string;        // 채널 또는 thread id
  channelType: "TEXT" | "THREAD_PUBLIC" | "THREAD_PRIVATE" | "DM" | "FORUM_POST";
  parentChannelId: string | null;     // thread의 parent
  guildId: string | null;
  authorId: string;
  isBot: boolean;
  isWebhook: boolean;
  content: string;
  attachments: IncomingAttachment[];
  /** bot mention 여부. discord.js가 mentions.has(client.user) 결과. */
  mentionsBot: boolean;
  forumTags?: string[];              // forum post에만
  /** thread 표시 이름. Discord listener(§10)가 thread.name을 채워준다. */
  threadName?: string;
  /** gateway live event인지 REST catch-up event인지. cursor metrics/source 기록용. */
  source?: "gateway" | "catchup" | "manual";
}

export interface IncomingAttachment {
  id: string;
  filename: string;
  contentType: string | null;        // Discord-provided MIME hint
  size: number;
  url: string;
  proxyUrl: string;
}

export interface MessagePipeline {
  /**
   * 새 메시지를 받아 모든 단계 통과 후 적절한 lane으로 dispatch.
   * 동기 부분: filter + authorize + inbox insert.
   * 비동기: NL classify, attachment fetch (필요시), debounce window.
   * 호출자(§10)는 await할 필요 없음 (fire-and-forget); 본 메서드 내부에서 chained promise.
   */
  ingest(msg: IncomingMessage): Promise<void>;
  
  /**
   * 메시지 update event (사용자가 메시지 수정).
   * inbox에 이미 ack되지 않은 경우 content를 update하고 lane 재분류.
   * acked는 무시.
   */
  ingestUpdate(msg: IncomingMessage): Promise<void>;
  
  /**
   * 메시지 delete event. inbox에 있으면 mark deleted (ack로 처리).
   */
  ingestDelete(opts: { messageId: string; channelId: string }): Promise<void>;
  
  /**
   * 호출자가 명시적으로 debounce window flush. /pi cancel 같은 control 시.
   */
  flushDebounce(threadId: string, reason: DebounceFlushReason): Promise<void>;

  /** adopt confirm, recovery 후 thread의 unacked inbox를 다시 처리한다. */
  reprocessUnackedThread(threadId: string): Promise<void>;
}

export type DebounceFlushReason = "timeout" | "control_arrived" | "size_limit" | "shutdown";

export function createMessagePipeline(opts: {
  db: Database;
  config: Config;
  logger: Logger;
  metrics: MetricsRegistry;
  pairing: PairingService;
  workspace: WorkspaceService;
  project: ProjectService;
  nlClassifier: NLClassifier;
  laneRouter: LaneRouter;
  debounce: DebounceWindow;
  attachments: AttachmentProcessor;
  jobDispatcher: JobDispatcher;       // §07
  controlBus: ControlBus;             // §07 control lane
  outbox: OutboxService;              // 안내 메시지 큐잉
  redaction: CompiledPatternSet;
}): MessagePipeline;
```

### NLClassifier

```typescript
export type Lane = "control" | "read" | "mutate" | "ambiguous" | "ignored";

export interface NLClassification {
  lane: Lane;
  /** 매칭된 패턴 또는 alias (디버깅). */
  matched: { patternId: string; confidence: number } | null;
  /** affirmative intent 통과 여부. */
  affirmative: boolean;
  /** 부정 마커가 발견되었는가. */
  hasNegation: boolean;
  /** 분류기가 *destructive 동사*를 본 적이 있는가 (negation/question으로 차단됐어도 true). */
  containsDestructiveVerb: boolean;
  /** confidence-based 분기 결과. */
  fallback: "none" | "raise_risk" | "explain_only" | "reject";
  /**
   * 분류 사유. §16 §3 NL intent fixture 의 `expected.reason` 과 1:1 매핑된다.
   *   - "affirmative": 정상 매칭(긍정형).
   *   - "negation":   action 패턴 + 부정 마커 발견 → lane='ignored'.
   *   - "question":   action 패턴 + 질문형 어미 → lane='ambiguous'.
   *   - "hypothetical": action 패턴 + 가정형 어미 → lane='ambiguous'. question 보다 우선.
   *   - "low_confidence": destructive 동사 + base confidence < destructiveConfidenceMin → fallback per config.
   * fixture test 가 classification 결과만 보고 단언할 수 있도록 classifier 가 직접 셋팅한다.
   */
  reason: "affirmative" | "negation" | "question" | "hypothetical" | "low_confidence";
  /**
   * 매칭된 builtin alias.
   *
   * 중요: commandAlias는 최종 lane이 control일 때만 보존하는 값이 아니다.
   * negation/question/hypothetical/low-confidence 때문에 lane이 ignored 또는 ambiguous로 내려가더라도,
   * 패턴에 alias가 있으면 반드시 보존한다. 예: "push하지 마", "push해도 돼?"는
   * lane이 ignored/ambiguous여도 commandAlias.command === "git.push"여야 한다.
   */
  commandAlias?: { command: string; args: Record<string, string> };
}

export interface NLClassifier {
  classify(text: string, opts?: { allowAmbiguous?: boolean }): NLClassification;
}

export interface NLPattern {
  id: string;
  /** 매칭 대상 lane. */
  lane: Lane;
  /** matcher. */
  regex: RegExp;
  /** matched 시 risk가 destructive인지. */
  destructive?: boolean;
  /** matched 시 slash command alias 매핑 (control/read인 경우). */
  alias?: { command: string };
  /** base confidence. 0~1. */
  baseConfidence?: number;
}

export const builtinNLPatterns: readonly NLPattern[];

export function createNLClassifier(opts: {
  patterns?: readonly NLPattern[];
  config: Config;
}): NLClassifier;
```

### LaneRouter, DebounceWindow, AttachmentProcessor

```typescript
export interface LaneRouter {
  /**
   * NL classify + 권한 + 컨텍스트를 종합해 최종 lane 결정.
   */
  route(opts: {
    msg: IncomingMessage;
    nl: NLClassification;
    workspace: WorkspaceRow | null;
    role: "owner" | "contributor" | "viewer" | null;
  }): LaneClassification;
}

export interface LaneClassification {
  lane: Lane;
  /** lane === 'ignored' 일 때 이유. */
  ignoreReason?: IgnoreReason;
  /** lane === 'control' 일 때 alias 정보 (NLClassification 그대로). */
  commandAlias?: { command: string; args: Record<string, string> };
  /** confidence-based 정책에 따라 risk가 한 단계 격상되었는가. */
  riskRaised?: boolean;
}

export type IgnoreReason =
  | "bot_message"
  | "webhook_message"
  | "empty_content"
  | "attachment_only"
  | "reactionary_short"
  | "unauthorized_user"
  | "guild_not_allowed"
  | "not_paired"
  | "dm_no_workspace"
  | "text_channel_no_thread"
  | "permission_denied"
  | "channel_not_bound"
  | "workspace_not_active"
  | "workspace_ignored"
  | "mention_only_mode"
  | "slash_only_mode"
  | "lane_ignored"
  | "lane_negation"
  | "adopt_confirm_pending"
  | "deleted_message";

export interface DebounceWindow {
  /**
   * thread에 새 message가 들어오면 호출. 기존 batch에 추가하거나 새 batch 시작.
   * batch가 flush될 때 onFlush 콜백 호출.
   */
  add(opts: {
    threadId: string;
    messageId: string;
    content: string;
    receivedAt: number;
    onFlush: (batch: DebounceBatch) => Promise<void>;
  }): void;
  
  /** thread의 현재 pending batch를 즉시 flush. */
  flushNow(threadId: string, reason: DebounceFlushReason): Promise<void>;
  
  /** 모든 pending batch flush (shutdown). */
  flushAll(reason: DebounceFlushReason): Promise<void>;
  
  /** debounce 통계 (디버깅). */
  stats(): DebounceStats;
}

export interface DebounceBatch {
  threadId: string;
  messageIds: string[];
  combinedContent: string;
  flushedAt: number;
  reason: DebounceFlushReason;
}

export interface DebounceStats {
  activeWindows: number;
  totalFlushed: number;
  avgBatchSize: number;
}

export interface AttachmentProcessor {
  /**
   * IncomingAttachment 배열을 처리해 child pi prompt에 첨부 가능한 형태로 변환.
   * 정책 거부된 attachment는 reason 표시.
   */
  process(opts: {
    attachments: IncomingAttachment[];
    workspaceId: string;
    /** jobId는 mutate/read job 생성 전에는 없다. 있으면 artifact path에 사용한다. */
    jobId?: string;
    /** job 생성 전 attachment 처리의 idempotency key. */
    messageId: string;
  }): Promise<AttachmentDecision[]>;
}

export interface AttachmentDecision {
  attachmentId: string;
  filename: string;
  decision: "accepted_inline" | "accepted_file" | "rejected" | "truncated_summary";
  reason?: string;          // rejected 또는 truncated일 때
  size: number;
  category: "image" | "text" | "code" | "vectorText" | "archive" | "binary" | "unknown";
  /** decision === 'accepted_inline' 일 때 prompt에 붙는 텍스트. */
  inlineContent?: string;
  /** decision === 'accepted_file' 일 때 temp 파일 절대 경로. */
  filePath?: string;
}
```

## 3. 데이터 모델

### 3.1 inbox 테이블 (§02 §3.2)

본 spec이 직접 INSERT/UPDATE/SELECT. 핵심 INSERT 패턴:

```sql
INSERT INTO inbox (
  discord_message_id, thread_id, workspace_id, author_id, content, lane, received_at, acked_at, batch_id
) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)
ON CONFLICT(discord_message_id) DO NOTHING;
```

PRIMARY KEY가 `discord_message_id`라 중복 도착 (gateway resume + REST catch-up) 시 두 번째 INSERT 무시.

### 3.2 ignored_message_count 증가

권한 없는 사용자 메시지: `UPDATE workspaces SET ignored_message_count = ignored_message_count + 1 WHERE id = ?`.

workspace가 아직 없는 경우 (bound channel에 외부인이 메시지) — 별도 counter 또는 metric에 누적. `metrics.counter("inbox.ignored_total", { reason }).inc()` 사용.

### 3.3 Debounce in-memory state

```typescript
interface ActiveWindow {
  threadId: string;
  messageIds: string[];
  contents: string[];
  startedAt: number;
  timer: NodeJS.Timeout;
  onFlush: (batch: DebounceBatch) => Promise<void>;
}

class DebounceImpl {
  private windows = new Map<string, ActiveWindow>();
  private flushedCount = 0;
  private totalBatchSize = 0;
}
```

debounce window는 process restart 시 사라진다. inbox에 unacked로 남으므로 startup 시 다시 processing pipeline에 들어감 (§14 recovery).

### 3.4 MESSAGE_UPDATE / DELETE 처리 정책

`inbox` schema에는 deleted column이 없으므로 delete는 ack 처리로 표현한다.

- `ingestUpdate`: `acked_at IS NULL`인 row만 content/lane을 재계산한다. 이미 ack된 메시지는 job dispatch 이후이므로 수정해도 재처리하지 않는다.
- `ingestDelete`: `acked_at IS NULL`인 row는 `acked_at=now`, `lane='ignored'`, `content=''`로 update한다. debounce window에 포함된 메시지라면 해당 messageId를 window에서 제거한다.
- 이미 job으로 dispatch된 메시지의 edit/delete는 Discord에 안내하지 않는다. 사용자는 follow-up 메시지로 정정해야 한다.

### 3.5 creating/adopt_confirm deferred 메시지 재처리

`autoAdoptThread=false`에서 첫 메시지가 오면 inbox에 `lane='ambiguous'`, `workspace_id=NULL`, `acked_at=NULL`로 저장한다.

`workspace.status='creating'` 상태에서 메시지가 오면 아직 worktree/baseline/hook 준비가 끝나지 않은 것이므로 `lane='ambiguous'`, `workspace_id=<creating workspace>`, `acked_at=NULL`로 저장하고 dispatch하지 않는다.

사용자가 adopt confirm의 `Start workspace`를 누르거나 §05가 `creating → active` 전이를 끝내면, 호출자는 `MessagePipeline.reprocessUnackedThread(threadId)`를 호출한다. 이 재처리는 `workspace_id`를 새/활성 workspace id로 채운 뒤 기존 메시지를 다시 lane classify/dispatch한다.

주의: 재처리는 Discord event 재수신에 의존하지 않는다. DB의 unacked inbox row를 읽어 `processInboxRow(row)` 형태로 처리하고, 중복 INSERT를 시도하지 않는다.

`Ignore this thread`를 누르면 해당 thread의 unacked inbox rows를 `acked_at=now`, `lane='ignored'`로 마킹한다.

## 4. 알고리즘

### 4.1 ingest 흐름 (전체)

```typescript
async ingest(msg: IncomingMessage): Promise<void> {
  const trace = this.logger.child({ messageId: msg.messageId, threadId: msg.channelId });
  trace.debug({ contentPreview: msg.content.slice(0, 80) }, "message ingested");
  
  // ── Phase 0: Cursor update ───────────────────────
  // catch-up 기준점은 inbox가 아니라 message_cursors다. inbox에 저장하지 않는 메시지도
  // 다시 fetch되지 않도록, Discord에서 관측한 모든 messageCreate/catchup message에 대해 먼저 전진시킨다.
  this.messageCursors.advance(msg.channelId, pad19(msg.messageId), new Date().toISOString(), msg.source ?? "gateway");

  // ── Phase 1: Synchronous filtering ────────────────
  
  // 1-1. Bot / webhook 무조건 무시.
  if (msg.isBot || msg.isWebhook) {
    this.metrics.counter("inbox.ignored_total", { reason: "bot_message" }).inc();
    return;
  }
  
  // 1-2. Empty + no attachment 무시.
  if (!msg.content.trim() && msg.attachments.length === 0) {
    this.metrics.counter("inbox.ignored_total", { reason: "empty_content" }).inc();
    return;
  }
  
  // ── Phase 2: Pairing + Guild authorize ─────────────
  
  if (!this.pairing.isPaired()) {
    this.metrics.counter("inbox.ignored_total", { reason: "not_paired" }).inc();
    return;
  }
  
  const authzGuild = msg.guildId;
  const authz = this.pairing.authorize(msg.authorId, authzGuild);
  if (!authz.authorized) {
    // 어디서 ignore 됐는지에 따라 다르게 카운팅
    if (authz.reason === "guild_not_allowed") {
      this.metrics.counter("inbox.ignored_total", { reason: "guild_not_allowed" }).inc();
    } else {
      this.metrics.counter("inbox.ignored_total", { reason: "unauthorized_user" }).inc();
      // workspace가 있다면 그 row의 ignored_message_count도 증가.
      const ws = this.workspace.getByThread(msg.channelId);
      if (ws) this.workspace.incrementIgnoredMessageCount(ws.id);
    }
    return;
  }
  
  const role = authz.role!;
  
  // ── Phase 3: MESSAGE_CONTENT mode ────────────────
  
  const mcMode = this.config.discord.messageContentMode;
  if (mcMode === "mention_only" && !msg.mentionsBot) {
    this.metrics.counter("inbox.ignored_total", { reason: "mention_only_mode" }).inc();
    return;
  }
  if (mcMode === "slash_only") {
    // slash command 외 메시지 모두 무시. 본 pipeline 자체가 일반 메시지용.
    this.metrics.counter("inbox.ignored_total", { reason: "slash_only_mode" }).inc();
    return;
  }
  // mention_only인데 mention 있으면 통과. 단, mention 부분을 content에서 제거하고 다음 단계로.
  let content = msg.content;
  if (mcMode === "mention_only") {
    content = this.stripBotMentions(content);
  }
  
  // ── Phase 4: Channel context ─────────────────────
  
  // 메시지가 어떤 thread/channel에 있는가?
  // - DM: pairing handshake (e.g. /pair) — slash command 외 무시. (DM 일반 메시지는 §03이 별도 처리)
  if (msg.channelType === "DM") {
    this.metrics.counter("inbox.ignored_total", { reason: "dm_no_workspace" }).inc();
    return;
  }
  
  // - TEXT (project bound channel의 root): /task command 외 무시. 본 pipeline은 thread 메시지 처리.
  if (msg.channelType === "TEXT") {
    this.metrics.counter("inbox.ignored_total", { reason: "text_channel_no_thread" }).inc();
    return;
  }
  
  // - THREAD / FORUM_POST: workspace 인식 필요.
  let workspace = this.workspace.getByThread(msg.channelId);
  
  // 첫 메시지일 때 adopt 시도.
  if (!workspace) {
    const adoptResult = await this.tryAdoptForFirstMessage(msg, role);
    if (adoptResult.kind === "ignore") {
      this.metrics.counter("inbox.ignored_total", { reason: adoptResult.reason }).inc();
      return;
    }
    if (adoptResult.kind === "deferred") {
      // adopt_confirm 대기 — 메시지는 inbox에 적재만 (lane='ambiguous' 또는 'mutate'). 처리는 confirm 후.
      this.persistInbox({ ...msg, content }, "ambiguous", null);
      return;
    }
    workspace = adoptResult.workspace;
  }
  
  // workspace는 active여야 dispatch 가능. creating은 DB row lock만 잡힌 상태이며
  // worktree_path/baseline/hook 설치가 아직 끝나지 않았을 수 있다. 이때 child job을 만들면 안 된다.
  if (workspace.status === "creating") {
    this.persistInbox({ ...msg, content }, "ambiguous", workspace.id);
    this.metrics.counter("inbox.deferred_total", { reason: "workspace_creating" }).inc();
    return;
  }

  if (workspace.status !== "active") {
    this.metrics.counter("inbox.ignored_total", { reason: "workspace_not_active" }).inc();
    // workspaces에 ignored count 증가는 안 함 (workspace 자체가 비활성).
    return;
  }
  
  // ── Phase 5: Attachment processing + effective content ─────────

  const attachmentDecisions = await this.attachments.process({
    attachments: msg.attachments,
    workspaceId: workspace.id,
    messageId: msg.messageId,
  });
  const acceptedAttachmentText = attachmentDecisions
    .filter((a) => a.decision === "accepted_inline" || a.decision === "truncated_summary")
    .map((a) => `[Attachment: ${a.filename}]\n${a.inlineContent ?? ""}`)
    .join("\n\n");

  let effectiveContent = content.trim();
  if (acceptedAttachmentText) {
    effectiveContent = [effectiveContent, acceptedAttachmentText].filter(Boolean).join("\n\n");
  }

  if (!effectiveContent) {
    this.metrics.counter("inbox.ignored_total", { reason: "attachment_only" }).inc();
    return;
  }

  if (this.isReactionaryShort(effectiveContent)) {
    this.metrics.counter("inbox.ignored_total", { reason: "reactionary_short" }).inc();
    return;
  }

  // ── Phase 6: NL classify ─────────────────────────
  
  const nl = this.nlClassifier.classify(effectiveContent);
  const routed = this.laneRouter.route({ msg, nl, workspace, role });
  
  if (routed.lane === "ignored") {
    this.metrics.counter("inbox.ignored_total", { reason: routed.ignoreReason ?? "lane_ignored" }).inc();
    if (workspace) this.workspace.incrementIgnoredMessageCount(workspace.id);
    return;
  }
  
  // ── Phase 7: inbox insert ─────────────────────────
  
  const persistedMsg = { ...msg, content: effectiveContent };
  this.persistInbox(persistedMsg, routed.lane, workspace.id);
  
  // ── Phase 8: lane-specific dispatch ──────────────
  
  switch (routed.lane) {
    case "control":
      // queue 우회 — 즉시 처리.
      await this.flushDebounce(msg.channelId, "control_arrived");
      await this.controlBus.dispatch({ msg: persistedMsg, workspace, role, classification: nl, riskRaised: routed.riskRaised });
      this.markInboxAcked(msg.messageId);
      break;
    
    case "read":
      // 별도 short-running task로 처리. mutate와 병행 가능.
      await this.jobDispatcher.dispatchReadJob({ msg: persistedMsg, workspace, role, classification: nl, content: effectiveContent });
      this.markInboxAcked(msg.messageId);
      break;
    
    case "mutate":
      // debounce window에 추가.
      this.debounce.add({
        threadId: msg.channelId,
        messageId: msg.messageId,
        content: effectiveContent,
        receivedAt: Date.now(),
        onFlush: async (batch) => {
          await this.jobDispatcher.dispatchMutateJob({
            workspace,
            role,
            batch,
            riskRaised: routed.riskRaised ?? false,
          });
          for (const id of batch.messageIds) this.markInboxAcked(id);
        },
      });
      break;
    
    case "ambiguous":
      // confidence-based fallback per nl.fallback.
      await this.handleAmbiguous(persistedMsg, effectiveContent, workspace, role, nl);
      this.markInboxAcked(msg.messageId);
      break;
  }
  
  this.metrics.counter("inbox.messages_total", { lane: routed.lane, source: "thread" }).inc();
}

private async tryAdoptForFirstMessage(msg, role) {
  // workspace가 없다 — adopt 시도. parent channel 확인.
  const project = msg.parentChannelId ? this.project.getByChannel(msg.guildId!, msg.parentChannelId) : null;
  if (!project) return { kind: "ignore" as const, reason: "channel_not_bound" };
  
  // viewer는 adopt 못 함 (contributor 이상만).
  if (role === "viewer") return { kind: "ignore" as const, reason: "permission_denied" };
  
  const adoptResult = await this.workspace.tryAdoptThread({
    guildId: msg.guildId!,
    parentChannelId: msg.parentChannelId!,
    threadId: msg.channelId,
    threadName: msg.threadName ?? `thread-${msg.channelId.slice(-6)}`,
    threadType: msg.channelType === "FORUM_POST" ? "FORUM_POST" : "TEXT",
    forumTags: msg.forumTags,
    firstMessage: { content: msg.content, authorId: msg.authorId },
  }, { source: "discord_command", actor: msg.authorId });
  
  if (adoptResult.ok === true) {
    return { kind: "adopted" as const, workspace: adoptResult.workspace };
  }
  if (adoptResult.ok === "deferred") {
    return { kind: "deferred" as const };
  }
  return { kind: "ignore" as const, reason: adoptResult.reason };
}

private persistInbox(msg: IncomingMessage, lane: Lane, workspaceId: string | null): void {
  const paddedId = pad19(msg.messageId);
  try {
    this.inbox.insert({
      discordMessageId: paddedId,
      threadId: msg.channelId,
      workspaceId,
      authorId: msg.authorId,
      content: msg.content,
      lane,
      receivedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    if (err.code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
      // 중복. 무시 (catch-up race 가능).
      return;
    }
    throw err;
  }
}

private markInboxAcked(messageId: string) {
  const paddedId = pad19(messageId);
  this.inbox.markAcked(paddedId, new Date().toISOString());
}
```

### 4.2 Bot/webhook 필터 디테일

설계서 §13.2.

- `msg.isBot === true`: 무시. (자기 메시지 echo, 다른 bot의 메시지 모두 포함).
- `msg.isWebhook === true`: 무시.
- 자기 자신 (this bot)의 메시지: `isBot=true`이므로 자동 제외.

추가 필터:

- **짧은 리액션성 메시지**: `ㅋㅋ`, `ㅇㅋ`, `굿`, `lol`, `nice`, `thanks` 등 (config로 확장 가능).

```yaml
message:
  reactionaryShortIgnore:
    enabled: true
    maxLength: 6
    patterns:
      - "ㅋㅋ"
      - "ㅎㅎ"
      - "ㅇㅋ"
      - "ㄱㄷ"
      - "굿"
      - "감사"
      - "ok"
      - "okay"
      - "thanks"
      - "thx"
      - "lol"
      - "nice"
```

implementation:

```typescript
private isReactionaryShort(content: string): boolean {
  const cfg = this.config.message.reactionaryShortIgnore;
  if (!cfg.enabled) return false;
  const trimmed = content.trim();
  if (trimmed.length > cfg.maxLength) return false;
  return cfg.patterns.some((p) => trimmed.toLowerCase() === p.toLowerCase());
}
```

이 검사는 Phase 5 (NL classify) 직전에. lane='ignored' + reason='reactionary_short'로.

### 4.3 NL Classifier 상세

설계서 §12.5, §12.6, §12.7.

#### Pattern catalog

주의: 한국어 토큰에는 JavaScript `\b` word boundary가 안정적으로 동작하지 않는다. Hangul 패턴은 lookaround 또는 단순 substring 기반 matcher를 사용하고, 영어 패턴에만 `\b`를 쓴다. 아래 regex는 의사코드이며 실제 구현은 `NLPattern.matcher(text)` 형태로 분리해도 된다.


```typescript
export const builtinNLPatterns: readonly NLPattern[] = [
  // ── control lane: lifecycle commands ─────────────────────
  {
    id: "control:cancel",
    lane: "control",
    regex: /\b(?:취소|중단|멈춰|stop|cancel|abort)\b/iu,
    alias: { command: "pi.cancel" },
    baseConfidence: 0.9,
  },
  {
    id: "control:mode",
    lane: "control",
    regex: /\b(?:모드|mode)\s+(?:바꿔|change|switch)/iu,
    alias: { command: "pi.mode" },
    baseConfidence: 0.85,
  },
  {
    id: "control:task-close",
    lane: "control",
    regex: /(?:이\s*)?(?:작업|task)\s*(?:닫아(?:줘|주세요)?|종료해(?:줘|주세요)?|close)|\bclose\s+(?:this\s+)?task\b/iu,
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
  
  // ── mutate lane (destructive) ────────────────────────────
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
    regex: /(?:\breset\b|되돌려|초기화\s*해(?:줘)?)/iu,
    destructive: true,
    alias: { command: "git.reset" },
    baseConfidence: 0.8,
  },
  {
    id: "mutate:delete",
    lane: "mutate",
    regex: /(?:삭제|지워(?:줘)?|\bdelete\b|\bremove\b)/iu,
    destructive: true,
    baseConfidence: 0.85,
  },
];
```

이 catalog는 *destructive 동사 사전*이기도 하다. NL classifier가 destructive verb 감지 시 affirmative intent 강제.

Alias 보존 규칙: `NLPattern.alias`가 존재하는 pattern이 매칭되면, 이후 negation/question/hypothetical/low-confidence fallback으로 lane이 `ignored` 또는 `ambiguous`가 되더라도 `NLClassification.commandAlias`는 반드시 보존한다. 이 규칙 때문에 spec-owned fixture의 `expected.command`는 lane이 `control`이 아닌 행에서도 검증 가능하다.

#### Negation marker

설계서 §12.7.

```typescript
const NEGATION_MARKERS = [
  // 한국어
  "안", "말고", "마", "마라", "말아",
  "않을", "않는", "않고",
  "하지", "없이", "빼고",
  
  // 영어 — 기본 부정 + 부정 quantifier
  "don't", "do not", "don\\u2019t",
  "without", "skip", "not", "no",
  "nothing", "none", "never", "nobody", "nowhere",
  
  // 일본어 표현도 안전하게 no-op 처리한다. 공식 지원 언어는 ko/en이다.
  "ない", "ません",
];

function hasNegationNear(content: string, destructiveMatch: RegExpExecArray): boolean {
  // destructive verb의 ±N words(또는 ±50 chars) 안에 negation marker가 있는가.
  const wordsBefore = 5;
  const charsBefore = 30;
  
  const matchStart = destructiveMatch.index;
  const matchEnd = matchStart + destructiveMatch[0].length;
  
  const before = content.slice(Math.max(0, matchStart - charsBefore), matchStart);
  const after = content.slice(matchEnd, Math.min(content.length, matchEnd + 30));
  
  for (const marker of NEGATION_MARKERS) {
    const pattern = new RegExp(`(?:^|\\W)${escapeRegex(marker)}(?:\\W|$)`, "i");
    if (pattern.test(before) || pattern.test(after)) return true;
  }
  return false;
}
```

#### Affirmative intent

action pattern(`lane === "mutate"` 또는 alias가 있는 control/read command) 매칭 시:

- `hasNegationNear()` true → negation으로 분류, lane='ignored' + 분류 결과 기록.
- 질문형 어미 (`?`, `까`, `나요`, `될까`) 발견 → lane='ambiguous'.
- 가정형 어미 (`면`, `다면`, `would`, `if`) 발견 → lane='ambiguous'.
- 그 외 + destructive verb → lane='mutate' + affirmative=true.

`containsDestructiveVerb`는 action 여부가 아니라 `NLPattern.destructive === true` 여부만 반영한다. 예: `git.commit`은 mutate action이지만 destructive=false다.

```typescript
function isQuestion(content: string): boolean {
  const t = content.trim();
  return /[?？]$|(?:까|나요|될까|되나|할까)\s*$|^\s*(?:would|will|can|could|should|may|might)\b/iu.test(t);
}

function isHypothetical(content: string, actionMatch?: RegExpExecArray): boolean {
  const t = content.trim();
  if (/^\s*(?:in\s+case|if|when)\b/iu.test(t)) return true;
  if (!actionMatch) return /(?:다면|할\s*경우)/u.test(t);

  // Korean conditional markers only count as command-hypothetical when they occur
  // immediately after the matched action. This keeps "작업 끝나면 push까지 해줘"
  // affirmative while still classifying "reset하면 ..." as hypothetical.
  const afterAction = content.slice(actionMatch.index + actionMatch[0].length, actionMatch.index + actionMatch[0].length + 12);
  return /(?:면|다면|할\s*경우)/u.test(afterAction);
}
```

#### classify 알고리즘

```typescript
export function createNLClassifier(opts): NLClassifier {
  const patterns = opts.patterns ?? builtinNLPatterns;
  const minConfDestructive = opts.config.nl.destructiveConfidenceMin;
  const fallbackPolicy = opts.config.nl.ambiguousFallback;
  
  return {
    classify(text, opts2): NLClassification {
      const content = text.trim();
      
      // 1) 모든 pattern 순회. 최대 confidence 매치 1개 선택.
      let bestMatch: { p: NLPattern; conf: number; m: RegExpExecArray } | null = null;
      for (const p of patterns) {
        p.regex.lastIndex = 0;
        const m = p.regex.exec(content);
        if (!m) continue;
        const conf = p.baseConfidence ?? 0.7;
        if (!bestMatch || conf > bestMatch.conf) bestMatch = { p, conf, m };
      }
      
      if (!bestMatch) {
        // 패턴 매칭 없음. 일반 instruction = mutate.
        return {
          lane: "mutate",
          matched: null,
          affirmative: true,
          hasNegation: false,
          containsDestructiveVerb: false,
          fallback: "none",
        };
      }
      
      const { p, conf, m } = bestMatch;
      const alias = p.alias ? { command: p.alias.command, args: {} } : undefined;
      const containsDestructive = !!p.destructive;
      const isActionPattern = p.lane === "mutate" || !!p.alias;
      const negated = isActionPattern && hasNegationNear(content, m);
      const question = isQuestion(content);
      const hypothetical = isHypothetical(content, m);
      
      // 2) action command + negation → ignore.
      if (isActionPattern && negated) {
        return {
          lane: "ignored",
          matched: { patternId: p.id, confidence: conf },
          affirmative: false,
          hasNegation: true,
          containsDestructiveVerb: containsDestructive,
          fallback: "none",
          commandAlias: alias,
        };
      }
      
      // 3) action command + question/hypothetical → ambiguous.
      if (isActionPattern && (question || hypothetical)) {
        return {
          lane: "ambiguous",
          matched: { patternId: p.id, confidence: conf },
          affirmative: false,
          hasNegation: false,
          containsDestructiveVerb: containsDestructive,
          fallback: fallbackPolicy === "reject" ? "reject" : "explain_only",
          commandAlias: alias,
        };
      }
      
      // 4) destructive verb + low confidence → fallback per config.
      if (containsDestructive && conf < minConfDestructive) {
        const fallback: NLClassification["fallback"] =
          fallbackPolicy === "raise_risk" ? "raise_risk" :
          fallbackPolicy === "reject" ? "reject" :
          "explain_only";
        return {
          lane: fallback === "raise_risk" ? p.lane : "ambiguous",
          matched: { patternId: p.id, confidence: conf },
          affirmative: fallback === "raise_risk",
          hasNegation: false,
          containsDestructiveVerb: true,
          fallback,
          commandAlias: alias,
        };
      }
      
      // 5) 정상 매칭.
      return {
        lane: p.lane,
        matched: { patternId: p.id, confidence: conf },
        affirmative: true,
        hasNegation: false,
        containsDestructiveVerb: containsDestructive,
        fallback: "none",
        commandAlias: alias,
      };
    },
  };
}
```

### 4.4 LaneRouter

NL classify 결과를 받아 권한과 상태를 더해 최종 lane.

```typescript
export function createLaneRouter(opts: { config: Config; logger: Logger }): LaneRouter {
  return {
    route({ msg, nl, workspace, role }): LaneClassification {
      // 1) workspace 상태가 active가 아닌 경우 — lane dispatch 불가.
      // creating은 §4.1에서 inbox defer 후 return하므로 여기까지 오면 안 된다.
      if (workspace && workspace.status !== "active") {
        return { lane: "ignored", ignoreReason: "workspace_not_active" };
      }
      if (workspace && workspace.status === "ignored") {
        return { lane: "ignored", ignoreReason: "workspace_ignored" };
      }
      
      // 2) role 권한 적용.
      // viewer: read만 허용.
      if (role === "viewer" && nl.lane !== "read") {
        return { lane: "ignored", ignoreReason: "unauthorized_user" };
      }
      
      // 3) nl.lane을 그대로 사용 (대부분 케이스).
      if (nl.lane === "ignored") {
        return { lane: "ignored", ignoreReason: "lane_negation" };
      }
      
      // 4) destructive low-confidence fallback의 raise_risk는 lane 유지하되 flag.
      const riskRaised = nl.fallback === "raise_risk";
      
      return {
        lane: nl.lane,
        commandAlias: nl.commandAlias,
        riskRaised,
      };
    },
  };
}
```

### 4.5 Debounce window

설계서 §13.4.

```typescript
export function createDebounceWindow(opts: { config: Config; logger: Logger }): DebounceWindow {
  const config = opts.config.message;
  const windows = new Map<string, ActiveWindow>();
  let flushedCount = 0;
  let totalBatchSize = 0;
  
  function startWindow(threadId: string, first: { messageId: string; content: string; receivedAt: number; onFlush: any }) {
    const w: ActiveWindow = {
      threadId,
      messageIds: [first.messageId],
      contents: [first.content],
      startedAt: first.receivedAt,
      timer: setTimeout(() => flushWindow(threadId, "timeout").catch((err) => opts.logger.error({ err, threadId }, "debounce flush failed")), config.debounceMs),
      onFlush: first.onFlush,
    };
    windows.set(threadId, w);
  }
  
  async function flushWindow(threadId: string, reason: DebounceFlushReason) {
    const w = windows.get(threadId);
    if (!w) return;
    clearTimeout(w.timer);
    windows.delete(threadId);
    
    const batch: DebounceBatch = {
      threadId,
      messageIds: w.messageIds,
      combinedContent: w.contents.join("\n\n"),
      flushedAt: Date.now(),
      reason,
    };
    
    flushedCount += 1;
    totalBatchSize += w.messageIds.length;
    
    try {
      await w.onFlush(batch);
    } catch (err) {
      opts.logger.error({ err, threadId, batchSize: w.messageIds.length }, "debounce onFlush failed");
    }
  }
  
  return {
    add({ threadId, messageId, content, receivedAt, onFlush }) {
      const existing = windows.get(threadId);
      if (existing) {
        existing.messageIds.push(messageId);
        existing.contents.push(content);
        
        // size limit 확인.
        const totalChars = existing.contents.reduce((s, c) => s + c.length, 0);
        if (existing.messageIds.length >= config.maxBatchMessages || totalChars >= config.maxBatchChars) {
          flushWindow(threadId, "size_limit").catch((err) => opts.logger.error({ err, threadId }, "size-limit flush failed"));
          return;
        }
        // timer 갱신 (이번 메시지부터 다시 debounce).
        clearTimeout(existing.timer);
        existing.timer = setTimeout(() => flushWindow(threadId, "timeout").catch((err) => opts.logger.error({ err, threadId }, "timeout flush failed")), config.debounceMs);
        return;
      }
      
      startWindow(threadId, { messageId, content, receivedAt, onFlush });
    },
    
    async flushNow(threadId, reason) {
      await flushWindow(threadId, reason);
    },
    
    async flushAll(reason) {
      const threadIds = [...windows.keys()];
      await Promise.all(threadIds.map((t) => flushWindow(t, reason)));
    },
    
    stats(): DebounceStats {
      return {
        activeWindows: windows.size,
        totalFlushed: flushedCount,
        avgBatchSize: flushedCount > 0 ? totalBatchSize / flushedCount : 0,
      };
    },
  };
}
```

### 4.6 Attachment processing

설계서 §13.2 + §27.8.

```typescript
export function createAttachmentProcessor(opts: {
  config: Config;
  redaction: CompiledPatternSet;
  platform: PlatformAdapter;
  logger: Logger;
}): AttachmentProcessor {
  const cfg = opts.config.message.attachments;
  if (!cfg.enabled) {
    return { process: async () => [] };
  }
  
  return {
    async process({ attachments, workspaceId, jobId, messageId }) {
      const out: AttachmentDecision[] = [];
      
      for (const att of attachments) {
        // 1) Filename sanitize.
        const safeFilename = sanitizeFilename(att.filename, cfg.filenameMaxLen);
        
        // 2) Size 체크.
        if (att.size > cfg.maxBytesPerMessage) {
          out.push({ attachmentId: att.id, filename: safeFilename, decision: "rejected", reason: "too_large", size: att.size, category: "unknown" });
          continue;
        }
        
        // 3) MIME sniff.
        const category = categorizeAttachment(att, cfg);
        
        if (category === "archive" && !cfg.archive.include) {
          out.push({ attachmentId: att.id, filename: safeFilename, decision: "rejected", reason: "archive_not_allowed", size: att.size, category: "archive" });
          continue;
        }
        if (category === "binary" && !cfg.binary?.include) {
          out.push({ attachmentId: att.id, filename: safeFilename, decision: "rejected", reason: "binary_not_allowed", size: att.size, category: "binary" });
          continue;
        }
        if (category === "vectorText" && !cfg.vectorText.include) {
          out.push({ attachmentId: att.id, filename: safeFilename, decision: "rejected", reason: "svg_blocked", size: att.size, category: "vectorText" });
          continue;
        }
        
        // 4) Image: 그대로 (Discord url 사용).
        if (category === "image" && cfg.image.include) {
          if (att.size > cfg.image.maxBytes) {
            out.push({ attachmentId: att.id, filename: safeFilename, decision: "rejected", reason: "image_too_large", size: att.size, category });
            continue;
          }
          out.push({ attachmentId: att.id, filename: safeFilename, decision: "accepted_inline", size: att.size, category, inlineContent: `[image: ${safeFilename} ${att.url}]` });
          continue;
        }
        
        // 5) Text/code: download → redaction → inline.
        if ((category === "text" || category === "code") && (cfg.text.include || cfg.code.include)) {
          const limit = category === "text" ? cfg.text.maxBytes : cfg.code.maxBytes;
          if (att.size > limit) {
            // Head/tail summary.
            const content = await downloadAttachment(att.url, limit * 2);
            const summary = makeHeadTailSummary(content, limit);
            const redacted = redactString(summary, opts.redaction);
            out.push({ attachmentId: att.id, filename: safeFilename, decision: "truncated_summary", size: att.size, category, inlineContent: `\`\`\`\n${redacted}\n\`\`\`` });
            continue;
          }
          const content = await downloadAttachment(att.url, limit);
          const redacted = redactString(content, opts.redaction);
          out.push({ attachmentId: att.id, filename: safeFilename, decision: "accepted_inline", size: att.size, category, inlineContent: `\`\`\`\n${redacted}\n\`\`\`` });
          continue;
        }
        
        // fallback
        out.push({ attachmentId: att.id, filename: safeFilename, decision: "rejected", reason: "unsupported", size: att.size, category });
      }
      
      return out;
    },
  };
}

function sanitizeFilename(filename: string, maxLen: number): string {
  let s = filename;
  s = s.replace(/[\/\\]/g, "_");                  // path separator
  s = s.replace(/[\x00-\x1f\x7f]/g, "");          // control chars
  s = s.replace(/[`*_[\]]/g, "_");                // markdown special
  s = s.normalize("NFC");
  if (s.length > maxLen) {
    const ext = path.extname(s);
    const base = s.slice(0, maxLen - ext.length);
    s = base + ext;
  }
  // Windows reserved name
  const reserved = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
  if (reserved.test(s)) s = `_${s}`;
  return s;
}

function categorizeAttachment(att: IncomingAttachment, cfg): AttachmentDecision["category"] {
  const ext = path.extname(att.filename).toLowerCase();
  const ct = att.contentType?.toLowerCase() ?? "";
  
  // SVG는 image content-type을 가질 수 있지만 vectorText로 격리.
  if (ext === ".svg" || ct.includes("svg")) return "vectorText";
  
  if (ct.startsWith("image/")) return "image";
  
  if ([".zip", ".tar", ".gz", ".tgz", ".bz2", ".7z", ".rar"].includes(ext)) return "archive";
  if (ct.includes("zip") || ct.includes("tar") || ct.includes("compressed")) return "archive";
  
  if (ct.startsWith("text/")) return ext.match(/^\.(js|ts|tsx|jsx|py|rs|go|java|c|cpp|h|hpp|kt|swift|rb|php|sh|sql)$/) ? "code" : "text";
  
  // 확장자로 code 판별 (text content-type 없을 때).
  if (ext.match(/^\.(js|ts|tsx|jsx|py|rs|go|java|c|cpp|h|hpp|kt|swift|rb|php|sh|sql|md|json|yaml|yml|toml|html|css)$/)) return "code";
  if (ext.match(/^\.(txt|log|csv)$/)) return "text";
  
  return "binary";
}

async function downloadAttachment(url: string, maxBytes: number): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new AttachmentBlocked(`download failed: ${response.status}`);
  
  // streaming read with size limit
  const reader = response.body?.getReader();
  if (!reader) throw new AttachmentBlocked("no body");
  
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      break;
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

function makeHeadTailSummary(content: string, limit: number): string {
  if (content.length <= limit) return content;
  const halfLimit = Math.floor(limit / 2) - 100;
  const head = content.slice(0, halfLimit);
  const tail = content.slice(content.length - halfLimit);
  return `${head}\n\n... [truncated ${content.length - 2 * halfLimit} bytes] ...\n\n${tail}`;
}
```

#### Temp file 처리 (큰 파일을 child에 넘기는 경우)

특정 attachment를 file로 child에 넘기는 모드(`accepted_file`)는 이 최종 설계 범위에서 지원하지 않는다. Attachment는 inline summary/text extraction만 사용하며, 지원하지 않는 파일은 명시적으로 거절 또는 요약 생략한다.

### 4.7 Authorization gate 통합

§4.1 Phase 2에서 `pairing.authorize()` 호출. role 결과에 따라:

| role | control | read | mutate | adopt | approval |
|---|---|---|---|---|---|
| owner | ✓ | ✓ | ✓ | ✓ | ✓ |
| contributor | ✓ | ✓ | ✓ | ✓ | ✗ |
| viewer | ✓(own job만) | ✓ | ✗ | ✗ | ✗ |
| none | ✗ | ✗ | ✗ | ✗ | ✗ |

control lane의 viewer-허용 사례: viewer가 자기 job을 cancel (job.requested_by === viewer.userId일 때만). 본 spec은 lane 결정만, 실제 권한 검증은 §07의 control bus에서.

### 4.8 inbox ack 처리

각 lane이 처리를 시작 또는 완료한 시점에 `markInboxAcked(messageId)` 호출. 정책:

- **control**: 처리 즉시 ack (즉시 처리).
- **read**: jobDispatcher에 dispatch 후 ack (job 완료 무관).
- **mutate**: debounce가 flush해 jobDispatcher dispatch한 후 batch 안 모든 message ack.
- **ambiguous + explain_only**: response 발송 후 ack.

ack는 "이 메시지에 대한 routing 결정과 dispatch가 끝났다"는 의미. job의 실제 결과 성공/실패와 무관.

미ack 메시지는 recovery 시 다시 처리 흐름에 들어감 — 즉, jobDispatcher가 idempotent해야 함 (§07).

### 4.9 Ambiguous 메시지 처리

```typescript
private async handleAmbiguous(msg, content, workspace, role, nl): Promise<void> {
  switch (nl.fallback) {
    case "reject":
      this.outbox.enqueue({
        threadId: msg.channelId,
        kind: "system_notice",
        payload: {
          templateId: "nl.reject_ambiguous",
          args: { matched: nl.matched?.patternId ?? "none" },
        },
      });
      return;
    
    case "explain_only":
      this.outbox.enqueue({
        threadId: msg.channelId,
        kind: "system_notice",
        payload: {
          templateId: "nl.ambiguous_explanation",
          args: {
            originalPreview: content.slice(0, 100),
            suggestedSlash: this.suggestSlashCommandFor(nl),
          },
        },
      });
      return;
    
    case "raise_risk":
      // mutate lane으로 처리하되 risk를 한 단계 격상.
      // 이미 LaneRouter에서 lane='mutate' + riskRaised=true 로 routing되어 본 분기에 도달하지 않음.
      // 안전 net.
      return;
    
    case "none":
    default:
      return;
  }
}
```

## 5. 외부 의존성

- `@pi-via-discord/storage` — InboxRepo, OutboxRepo.
- `@pi-via-discord/observability` — Logger, MetricsRegistry.
- `@pi-via-discord/config` — Config.
- `@pi-via-discord/redaction` — CompiledPatternSet, redactString.
- 내부: PairingService (§03), WorkspaceService (§05), ProjectService (§04), JobDispatcher (§07), ControlBus (§07), OutboxService.
- npm: `node:path`. Node 20의 global `fetch`를 사용한다.

## 6. 에러 처리

```typescript
export class MessagePipelineError extends BaseError {}
export class AttachmentTooLarge extends MessagePipelineError {}
export class AttachmentBlocked extends MessagePipelineError {}
export class IntentNotAvailable extends MessagePipelineError {}
```

처리 정책:

- 모든 ingest 단계는 try/catch로 감싸고 실패는 logger.error + metric 증가. message 처리 실패가 process 종료를 일으키지 않음.
- 비치명 에러 (예: attachment download timeout)는 inbox는 적재하되 lane='mutate'로 처리하고 attachment를 skip + warning 표시 (호출자에게 전달).
- SQLite write 실패 (디스크 가득 등)는 fatal — `InvariantViolation`으로 격상.

## 7. 동시성 정책

- ingest는 Promise 기반. 같은 thread에 multiple 메시지가 거의 동시 도착 시 inbox INSERT가 PK 충돌 시 idempotent.
- debounce window는 thread당 1개의 in-memory state. concurrent add는 single Node thread에서 자연 직렬화.
- inbox markAcked는 별도 row update — race 시 마지막 write가 이김 (acked_at은 단순 timestamp).
- jobDispatcher에 dispatch 후 ack는 같은 promise chain에서 — race 없음.

## 8. 테스트 전략

### Unit

- bot/webhook/empty 필터.
- mention_only mode에서 mention 없는 메시지 ignored.
- NL classifier의 affirmative/negation/question/hypothetical 분기 (`16-test-fixtures-spec.md`의 spec-owned Korean/English/mixed fixture).
- destructive verb의 negation 인접 검사 (`±30 chars`).
- LaneRouter의 viewer 권한 적용.
- Debounce: 메시지 추가 시 timer 갱신, size limit flush, control_arrived flush.
- Attachment: SVG → vectorText 분류, archive 거절, head/tail summary.

### Integration

- temp DB + mock JobDispatcher + mock ControlBus로 end-to-end ingest 흐름.
- 첫 메시지가 adopt 트리거 + lane='mutate'.
- adopt_confirm 모드에서 첫 메시지 후 button 클릭으로 처리 재개.
- 권한 없는 사용자 메시지 → ignored_message_count 증가.
- recovery 후 unacked inbox 재처리.

### NL classifier fixture

Classifier fixtures are spec-owned, not implementation-generated. The canonical fixture file and exact expected outputs are defined in `16-test-fixtures-spec.md`:

```txt
test/fixtures/spec-owned/nl-intent.jsonl
```

The message-pipeline implementation must consume that fixture file in tests. It must not generate expected lanes/reasons from the classifier implementation itself. Changing expected fixture outcomes requires a design-change patch.

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- NL pattern catalog의 정규식 디테일 (의미 보존).
- reactionary short patterns의 추가 (config 수정).
- debounce window의 timer 정밀도 (Node 기본).
- Attachment download helper의 내부 분리. Retry는 하지 않는다.
- ambiguous message의 안내 텍스트 (i18n).
- ignored_message_count 증가 로그 문장. 증가 시점은 workspace가 resolve된 뒤로 고정한다.

### 설계 변경 필수

- destructive verb의 negation 검사 우회/약화.
- affirmative intent 검사 우회 (질문/가정 자동 통과 변경).
- viewer role의 read 외 lane 허용.
- adopt 시 viewer 자동 contributor 격상.
- attachment processor의 SVG 자동 허용.
- inbox PK 충돌 시 자동 update (현재 무시) — idempotency 깨짐.
- debounce window의 default 시간 (current 3000ms) 변경.
- MESSAGE_CONTENT mode의 fallback 동작 변경.

## 10. 설계서 cross-ref

- 설계서 §13.1 (Channel mode): §4.1 Phase 4.
- 설계서 §13.2 (Thread chat mode + 무시 정책): §4.1, §4.2, §4.6.
- 설계서 §13.3 (Inbox pattern): §3.1, §4.1 Phase 6.
- 설계서 §13.4 (Debounce): §4.5.
- 설계서 §12.5 (NL command): §4.3 catalog.
- 설계서 §12.6 (Lane 분류): §4.4.
- 설계서 §12.7 (NL command safety): §4.3 negation, affirmative.
- 설계서 §8.1 (MESSAGE_CONTENT fallback): §4.1 Phase 3.
- 설계서 §27.8 (Attachment security): §4.6.

## 11. 변경 영향

- NL pattern 변경: §07 (job-runtime)에서 alias 처리 갱신.
- LaneRouter 결과 변경: §07 dispatch 분기 점검.
- Debounce 정책 변경: 사용자 UX 영향, 사용자 가이드 갱신.
- Attachment 정책 변경: §07 (child env), §09 (reply rendering) 갱신.
- ignored_message_count 의미 변경: §15 (observability) metric 정의 갱신.
