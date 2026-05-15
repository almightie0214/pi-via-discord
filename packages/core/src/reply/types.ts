// docs/09-reply-render-spec.md §2.

/** Reply renderer only distinguishes mutate vs read jobs. Renamed from
 * `Lane` to `JobLane` to avoid colliding with the 5-way message-pipeline
 * Lane export at the package barrel. */
export type JobLane = "mutate" | "read";

export type JobFinalStatus = "success" | "failed" | "cancelled" | "timed_out";

export type OutboxKind =
  | "approval"
  | "continuation"
  | "final"
  | "adopt_confirm"
  | "reminder"
  | "system_notice";

export interface AllowedMentions {
  readonly parse: ("users" | "roles" | "everyone")[];
  readonly users?: string[];
  readonly roles?: string[];
  readonly repliedUser?: boolean;
}

export interface AttributionInfo {
  readonly requestedBy: string;
  readonly requestedByMention: string;
  readonly triggerMessageId: string | null;
  readonly triggerMessageLink: string | null;
}

export interface TextSection {
  index: number;
  text: string;
  finalized: boolean;
}

export type ToolTraceStatus = "started" | "finished_ok" | "finished_fail" | "blocked";

export interface ToolTraceEntry {
  readonly toolCallId: string;
  readonly toolName: string;
  argsSummary: string;
  status: ToolTraceStatus;
  readonly startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  resultPreview: string | null;
  blockReason: string | null;
}

export interface NotificationLine {
  readonly text: string;
  readonly ts: number;
}

/**
 * A file the bot uploads to Discord alongside the reply text. The bytes
 * already live on disk at `path` (by convention under
 * `<paths.home>/outbound-attachments/<jobId>/`); the renderer just
 * records the metadata and lets the outbox sender stream the bytes
 * through discord.js's `AttachmentBuilder` at send time. The directory
 * is cleaned up after the primary outbox row reports sent.
 */
export interface OutgoingAttachment {
  /** Filename Discord shows in the message. Should include extension. */
  readonly name: string;
  /** Absolute path on disk; must remain readable until the outbox row reports sent. */
  readonly path: string;
  /** Optional MIME for logging / future filtering. Not sent to Discord. */
  readonly contentType?: string;
}

/**
 * Per-job running totals of LLM usage, accumulated across every
 * assistant `message_end` event in the job. Rendered as one line at
 * finalize time so the operator can see how much each Discord turn
 * cost. Token counts are summed; `provider` and `model` track the
 * most recent turn (jobs that change model mid-run still get a
 * sensible label).
 */
export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  turnCount: number;
  provider: string;
  model: string;
}

export interface ReplyState {
  readonly jobId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  status: "in_progress" | "finalized";
  primaryMessageId: string | null;
  readonly continuationMessageIds: string[];
  readonly textSections: TextSection[];
  readonly toolTrace: ToolTraceEntry[];
  readonly notifications: NotificationLine[];
  readonly attribution: AttributionInfo;
  readonly lane: JobLane;
  readonly startedAt: number;
  lastEditAt: number | null;
  lastEditSentBuffer: number;
  /**
   * Set true by `noteApprovalDecided` when the user resolves an approval
   * prompt. The next `appendTextDelta` consumes the flag — it splits to
   * a new continuation message so pi's post-approval output appears
   * directly under the approval in chat (no upward scrolling).
   */
  forceContinueOnNextDelta: boolean;
  /**
   * Running LLM usage totals for this job. Updated by
   * `noteUsage` after each assistant `message_end` and rendered as a
   * footer line by `formatFinalText`. Null until the first turn
   * reports a non-empty usage object — jobs that produced no LLM
   * calls (or whose provider didn't report usage) skip the line.
   */
  accumulatedUsage: UsageTotals | null;
  /**
   * Files the bot will upload to Discord alongside this reply. Appended
   * via `appendAttachment`; consumed by `finalize` which attaches them
   * to the primary final outbox row. Discord caps at 10 files / 25 MB
   * per message; the renderer enforces those limits at enqueue time.
   */
  readonly outgoingAttachments: OutgoingAttachment[];
  /**
   * Resolves the first time `attachSentCallback` reports the
   * `primary_initial` (or `continuation`) message has been delivered
   * to Discord — i.e. the first time we have a message id we can
   * edit. `finalize()` awaits this (with a small timeout) so it
   * doesn't fall through to `send_final_new` when the bot is faster
   * than Discord's send round-trip. The race is real for short
   * exchanges where `appendTextDelta` → `agent_end` → `finalize` all
   * fire before the initial message's HTTP ACK comes back.
   * Created in `begin()`, never replaced.
   */
  readonly primaryReady: Promise<void>;
  signalPrimaryReady(): void;
}

export interface ContinuationLink {
  readonly messageId: string;
  readonly index: number;
}

export interface SystemNoticePayload {
  readonly templateId: string;
  readonly args: Record<string, string>;
}

export interface SnapshotWarning {
  readonly active: boolean;
  readonly activeMutateJobId: string | null;
}

export interface RenderResult {
  readonly text: string;
  readonly redacted: boolean;
}

export interface SentInfo {
  readonly discordMessageId: string;
  readonly threadId: string;
  readonly createdAt: string;
}
