export type Lane = "control" | "read" | "mutate" | "ambiguous" | "ignored";

export type MessageChannelType = "TEXT" | "THREAD_PUBLIC" | "THREAD_PRIVATE" | "DM" | "FORUM_POST";

export type MessageSource = "gateway" | "catchup" | "manual";

export interface IncomingAttachment {
  readonly id: string;
  readonly filename: string;
  readonly contentType: string | null;
  readonly size: number;
  readonly url: string;
  readonly proxyUrl: string;
}

export interface IncomingMessage {
  readonly messageId: string;
  readonly channelId: string;
  readonly channelType: MessageChannelType;
  readonly parentChannelId: string | null;
  readonly guildId: string | null;
  readonly authorId: string;
  readonly isBot: boolean;
  readonly isWebhook: boolean;
  readonly content: string;
  readonly attachments: readonly IncomingAttachment[];
  readonly mentionsBot: boolean;
  readonly forumTags?: string[];
  readonly threadName?: string;
  readonly source?: MessageSource;
}

export type FilteredMessage = IncomingMessage & {
  readonly effectiveContent: string;
};

export interface NLClassificationMatched {
  readonly patternId: string;
  readonly confidence: number;
}

export interface NLCommandAlias {
  readonly command: string;
  readonly args: Record<string, string>;
}

export type NLFallback = "none" | "raise_risk" | "explain_only" | "reject";

export type NLReason = "affirmative" | "negation" | "question" | "hypothetical" | "low_confidence";

export interface NLClassification {
  readonly lane: Lane;
  readonly matched: NLClassificationMatched | null;
  readonly affirmative: boolean;
  readonly hasNegation: boolean;
  readonly containsDestructiveVerb: boolean;
  readonly fallback: NLFallback;
  readonly reason: NLReason;
  readonly commandAlias?: NLCommandAlias;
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

export interface LaneClassification {
  readonly lane: Lane;
  readonly ignoreReason?: IgnoreReason;
  readonly commandAlias?: NLCommandAlias;
  readonly riskRaised?: boolean;
}

export type DebounceFlushReason = "timeout" | "control_arrived" | "size_limit" | "shutdown";

export interface DebounceBatch {
  readonly threadId: string;
  readonly messageIds: readonly string[];
  /**
   * Discord user IDs of each batched message's author, parallel to
   * messageIds (index i in authorIds corresponds to messageId i). The job
   * dispatcher uses authorIds[0] as the "requestedBy" for attribution.
   */
  readonly authorIds: readonly string[];
  readonly combinedContent: string;
  readonly flushedAt: number;
  readonly reason: DebounceFlushReason;
  /** Image attachments aggregated across every message in the batch.
   * Each item is base64-encoded; forwarded to pi as vision input via
   * the `images` parameter on the `prompt` RPC. Empty when no
   * uploaded images are present. */
  readonly images: readonly { data: string; mimeType: string }[];
}

export interface DebounceStats {
  readonly activeWindows: number;
  readonly totalFlushed: number;
  readonly avgBatchSize: number;
}

export type AttachmentDecisionKind =
  | "accepted_inline"
  | "accepted_file"
  | "rejected"
  | "truncated_summary";

export type AttachmentCategory =
  | "image"
  | "text"
  | "code"
  | "vectorText"
  | "archive"
  | "binary"
  | "unknown";

export interface AttachmentDecision {
  readonly attachmentId: string;
  readonly filename: string;
  readonly decision: AttachmentDecisionKind;
  readonly reason?: string;
  readonly size: number;
  readonly category: AttachmentCategory;
  readonly inlineContent?: string;
  readonly filePath?: string;
  /** For category === "image" with decision === "accepted_inline":
   * the downloaded bytes, base64-encoded. Used by the dispatcher to
   * pass actual image content to pi's `prompt` RPC via the `images`
   * parameter so vision-capable models can see the picture (instead
   * of just the text placeholder "[image attached: foo.jpg]"). */
  readonly imageDataBase64?: string;
  /** MIME type to send alongside imageDataBase64 (e.g. "image/jpeg"). */
  readonly imageMimeType?: string;
}

export type ProcessingDecision =
  | { kind: "dispatched"; lane: Lane }
  | { kind: "ignored"; reason: IgnoreReason }
  | { kind: "deferred"; reason: "workspace_creating" | "adopt_confirm_pending" };
