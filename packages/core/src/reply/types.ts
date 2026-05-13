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
