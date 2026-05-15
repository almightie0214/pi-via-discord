import type { Config } from "@pi-via-discord/config";
import type { Logger, MetricsRegistry } from "@pi-via-discord/observability";
import type {
  Database,
  InboxRepo,
  MessageCursorRepo,
  OutboxRepo,
  WorkspaceRow,
} from "@pi-via-discord/storage";
import {
  createInboxRepo,
  createMessageCursorRepo,
  createOutboxRepo,
  pad19,
} from "@pi-via-discord/storage";
import type { PairingService } from "../pairing/index.js";
import type { ProjectService } from "../project/index.js";
import type { WorkspaceService } from "../workspace/index.js";
import type { AttachmentProcessor } from "./attachments.js";
import type { DebounceWindow } from "./debounce.js";
import type { ControlBus, JobDispatcher } from "./dispatch-ports.js";
import type { LaneRouter, WorkspaceRole } from "./lane-router.js";
import type { NLClassifier } from "./nl-classifier.js";
import type {
  DebounceFlushReason,
  FilteredMessage,
  IgnoreReason,
  IncomingMessage,
  Lane,
  NLClassification,
  ProcessingDecision,
} from "./types.js";

export interface MessagePipeline {
  ingest(msg: IncomingMessage): Promise<ProcessingDecision>;
  ingestUpdate(msg: IncomingMessage): Promise<void>;
  ingestDelete(opts: { messageId: string; channelId: string }): Promise<void>;
  flushDebounce(threadId: string, reason: DebounceFlushReason): Promise<void>;
  reprocessUnackedThread(threadId: string): Promise<void>;
  markThreadIgnored(threadId: string): void;
}

export interface CreateMessagePipelineOptions {
  readonly db: Database;
  readonly config: Config;
  readonly logger: Logger;
  readonly metrics: MetricsRegistry;
  readonly pairing: PairingService;
  readonly workspace: WorkspaceService;
  readonly project: ProjectService;
  readonly nlClassifier: NLClassifier;
  readonly laneRouter: LaneRouter;
  readonly debounce: DebounceWindow;
  readonly attachments: AttachmentProcessor;
  readonly jobDispatcher: JobDispatcher;
  readonly controlBus: ControlBus;
}

const TEXT_LANES: ReadonlySet<Lane> = new Set(["control", "read", "mutate", "ambiguous"]);

function isThreadType(t: IncomingMessage["channelType"]): boolean {
  return t === "THREAD_PUBLIC" || t === "THREAD_PRIVATE" || t === "FORUM_POST";
}

function stripBotMentions(content: string, applicationId: string): string {
  const re = new RegExp(`<@!?${applicationId}>`, "g");
  return content
    .replace(re, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function createMessagePipeline(opts: CreateMessagePipelineOptions): MessagePipeline {
  const {
    db,
    config,
    logger,
    metrics,
    pairing,
    workspace,
    project,
    nlClassifier,
    laneRouter,
    debounce,
    attachments,
    jobDispatcher,
    controlBus,
  } = opts;
  const inbox: InboxRepo = createInboxRepo(db);
  const outbox: OutboxRepo = createOutboxRepo(db);
  const cursors: MessageCursorRepo = createMessageCursorRepo(db);

  const ignored = (reason: IgnoreReason): ProcessingDecision => {
    metrics.counter("inbox.ignored_total", { reason }).inc();
    return { kind: "ignored", reason };
  };

  function isReactionaryShort(content: string): boolean {
    const cfg = config.message.reactionaryShortIgnore;
    if (!cfg.enabled) return false;
    const trimmed = content.trim();
    if (trimmed.length > cfg.maxLength) return false;
    return cfg.patterns.some((p) => trimmed.toLowerCase() === p.toLowerCase());
  }

  function persistInbox(
    msg: IncomingMessage,
    content: string,
    lane: Lane,
    workspaceId: string | null,
  ): void {
    const padded = pad19(msg.messageId);
    try {
      inbox.insertIfAbsent({
        discordMessageId: padded,
        threadId: msg.channelId,
        workspaceId,
        authorId: msg.authorId,
        content,
        lane,
        receivedAt: new Date().toISOString(),
      });
    } catch (err) {
      logger.warn(
        { err, messageId: msg.messageId, threadId: msg.channelId },
        "inbox insert failed",
      );
    }
  }

  function markInboxAcked(messageId: string): void {
    const padded = pad19(messageId);
    inbox.ack(padded);
  }

  async function dispatchLane(
    msg: IncomingMessage,
    effectiveContent: string,
    ws: WorkspaceRow,
    role: WorkspaceRole,
    nl: NLClassification,
    riskRaised: boolean,
    lane: Lane,
    images: readonly { data: string; mimeType: string }[],
  ): Promise<void> {
    const persistedMsg: FilteredMessage = { ...msg, effectiveContent };
    switch (lane) {
      case "control":
        await debounce.flushNow(msg.channelId, "control_arrived");
        await controlBus.dispatch({
          msg: persistedMsg,
          workspace: ws,
          role,
          classification: nl,
          riskRaised: riskRaised || undefined,
        });
        markInboxAcked(msg.messageId);
        break;
      case "read":
        await jobDispatcher.dispatchReadJob({
          msg: persistedMsg,
          workspace: ws,
          role,
          classification: nl,
          content: effectiveContent,
          ...(images.length > 0 ? { images } : {}),
        });
        markInboxAcked(msg.messageId);
        break;
      case "mutate":
        debounce.add({
          threadId: msg.channelId,
          messageId: msg.messageId,
          authorId: msg.authorId,
          content: effectiveContent,
          receivedAt: Date.now(),
          images,
          onFlush: async (batch) => {
            await jobDispatcher.dispatchMutateJob({
              workspace: ws,
              role,
              batch,
              riskRaised,
              ...(batch.images.length > 0 ? { images: batch.images } : {}),
            });
            for (const id of batch.messageIds) markInboxAcked(id);
          },
        });
        break;
      case "ambiguous":
        await handleAmbiguous(persistedMsg, effectiveContent, nl);
        markInboxAcked(msg.messageId);
        break;
      default:
        markInboxAcked(msg.messageId);
    }
  }

  async function handleAmbiguous(
    msg: FilteredMessage,
    content: string,
    nl: NLClassification,
  ): Promise<void> {
    switch (nl.fallback) {
      case "reject":
        outbox.enqueue({
          threadId: msg.channelId,
          kind: "system_notice",
          payload: {
            templateId: "nl.reject_ambiguous",
            args: { matched: nl.matched?.patternId ?? "none" },
          },
        });
        return;
      case "explain_only":
        outbox.enqueue({
          threadId: msg.channelId,
          kind: "system_notice",
          payload: {
            templateId: "nl.ambiguous_explanation",
            args: {
              originalPreview: content.slice(0, 100),
              suggestedSlash: nl.commandAlias?.command ?? "/help",
            },
          },
        });
        return;
      case "raise_risk":
      case "none":
        return;
    }
  }

  async function tryAdoptForFirstMessage(
    msg: IncomingMessage,
    role: WorkspaceRole,
  ): Promise<
    | { kind: "adopted"; workspace: WorkspaceRow }
    | { kind: "deferred" }
    | { kind: "ignore"; reason: IgnoreReason }
  > {
    if (msg.parentChannelId === null || msg.guildId === null) {
      return { kind: "ignore", reason: "channel_not_bound" };
    }
    const proj = project.getByChannel(msg.guildId, msg.parentChannelId);
    if (proj === null || proj.status !== "active") {
      return { kind: "ignore", reason: "channel_not_bound" };
    }
    if (role === "viewer") {
      return { kind: "ignore", reason: "permission_denied" };
    }
    const adopt = await workspace.tryAdoptThread(
      {
        guildId: msg.guildId,
        parentChannelId: msg.parentChannelId,
        threadId: msg.channelId,
        threadName: msg.threadName ?? `thread-${msg.channelId.slice(-6)}`,
        threadType: msg.channelType === "FORUM_POST" ? "FORUM_POST" : "TEXT",
        ...(msg.forumTags ? { forumTags: msg.forumTags } : {}),
        firstMessage: { content: msg.content, authorId: msg.authorId },
      },
      { source: "discord_dm", actor: msg.authorId },
    );
    if (adopt.ok === true) {
      return { kind: "adopted", workspace: adopt.workspace };
    }
    if (adopt.ok === "deferred") {
      return { kind: "deferred" };
    }
    if (adopt.reason === "thread_ignored") {
      return { kind: "ignore", reason: "workspace_ignored" };
    }
    return { kind: "ignore", reason: "channel_not_bound" };
  }

  async function ingest(msg: IncomingMessage): Promise<ProcessingDecision> {
    cursors.upsert(msg.channelId, pad19(msg.messageId), msg.source ?? "gateway");

    if (msg.isBot) return ignored("bot_message");
    if (msg.isWebhook) return ignored("webhook_message");

    if (!msg.content.trim() && msg.attachments.length === 0) {
      return ignored("empty_content");
    }

    if (!pairing.isPaired()) return ignored("not_paired");

    const authz = pairing.authorize(msg.authorId, msg.guildId);
    if (!authz.authorized) {
      if (authz.reason === "guild_not_allowed") {
        return ignored("guild_not_allowed");
      }
      const ws = workspace.getByThread(msg.channelId);
      if (ws !== null) {
        workspace.incrementIgnoredMessageCount(ws.id);
      }
      return ignored("unauthorized_user");
    }
    const role = authz.role as WorkspaceRole;

    const mcMode = config.discord.messageContentMode;
    if (mcMode === "mention_only" && !msg.mentionsBot) {
      return ignored("mention_only_mode");
    }
    if (mcMode === "slash_only") return ignored("slash_only_mode");
    let content = msg.content;
    if (mcMode === "mention_only") {
      content = stripBotMentions(content, config.discord.applicationId);
    }

    if (msg.channelType === "DM") return ignored("dm_no_workspace");
    if (msg.channelType === "TEXT") {
      return ignored("text_channel_no_thread");
    }
    if (!isThreadType(msg.channelType)) {
      return ignored("text_channel_no_thread");
    }

    let ws = workspace.getByThread(msg.channelId);
    if (ws === null) {
      const adopt = await tryAdoptForFirstMessage(msg, role);
      if (adopt.kind === "ignore") {
        return ignored(adopt.reason);
      }
      if (adopt.kind === "deferred") {
        persistInbox(msg, content, "ambiguous", null);
        metrics.counter("inbox.deferred_total", { reason: "adopt_confirm" }).inc();
        return { kind: "deferred", reason: "adopt_confirm_pending" };
      }
      ws = adopt.workspace;
    }

    if (ws.status === "creating") {
      persistInbox(msg, content, "ambiguous", ws.id);
      metrics.counter("inbox.deferred_total", { reason: "workspace_creating" }).inc();
      return { kind: "deferred", reason: "workspace_creating" };
    }

    if (ws.status !== "active") {
      return ignored("workspace_not_active");
    }

    const attachmentDecisions = await attachments.process({
      attachments: msg.attachments,
      workspaceId: ws.id,
      messageId: msg.messageId,
      // Channel-level upload scope: parent channel id for thread
      // messages so all sub-threads under one channel share the
      // pool, the channel itself for top-level messages.
      channelId: msg.parentChannelId ?? msg.channelId,
    });
    // Images get the disk path baked into their inlineContent
    // ("saved to <abs>") so the model can hand the file to its own
    // editing tools. Vision input flows in parallel via
    // dispatchImages below for perception.
    const acceptedText = attachmentDecisions
      .filter((a) => a.decision === "accepted_inline" || a.decision === "truncated_summary")
      .map((a) => `Attached file: ${a.filename}\n${a.inlineContent ?? ""}`)
      .join("\n\n");

    let effectiveContent = content.trim();
    if (acceptedText) {
      effectiveContent = [effectiveContent, acceptedText].filter(Boolean).join("\n\n");
    }
    if (!effectiveContent) {
      return ignored("attachment_only");
    }
    if (isReactionaryShort(effectiveContent)) {
      return ignored("reactionary_short");
    }

    const nl = nlClassifier.classify(effectiveContent);
    const routed = laneRouter.route({ msg, nl, workspace: ws, role });

    if (routed.lane === "ignored") {
      const reason = routed.ignoreReason ?? "lane_ignored";
      workspace.incrementIgnoredMessageCount(ws.id);
      return ignored(reason);
    }

    persistInbox(msg, effectiveContent, routed.lane, ws.id);

    // Collect image attachments to forward to pi as vision input.
    const dispatchImages: { data: string; mimeType: string }[] = [];
    for (const dec of attachmentDecisions) {
      if (
        dec.decision === "accepted_inline" &&
        dec.category === "image" &&
        typeof dec.imageDataBase64 === "string" &&
        typeof dec.imageMimeType === "string"
      ) {
        dispatchImages.push({ data: dec.imageDataBase64, mimeType: dec.imageMimeType });
      }
    }

    await dispatchLane(
      msg,
      effectiveContent,
      ws,
      role,
      nl,
      routed.riskRaised === true,
      routed.lane,
      dispatchImages,
    );

    if (TEXT_LANES.has(routed.lane)) {
      metrics
        .counter("inbox.messages_total", {
          lane: routed.lane,
          source: msg.source ?? "gateway",
        })
        .inc();
    }
    return { kind: "dispatched", lane: routed.lane };
  }

  async function ingestUpdate(msg: IncomingMessage): Promise<void> {
    const padded = pad19(msg.messageId);
    const row = inbox.getById(padded);
    if (row === null || row.ackedAt !== null) return;
    const nl = nlClassifier.classify(msg.content);
    const ws =
      row.workspaceId !== null
        ? workspace.getById(row.workspaceId)
        : workspace.getByThread(msg.channelId);
    const routed = laneRouter.route({
      msg,
      nl,
      workspace: ws,
      role: "owner" as WorkspaceRole,
    });
    inbox.updateContentAndLane(padded, msg.content, routed.lane);
  }

  async function ingestDelete(deleteOpts: {
    messageId: string;
    channelId: string;
  }): Promise<void> {
    const padded = pad19(deleteOpts.messageId);
    inbox.markDeleted(padded);
    debounce.removeMessage(deleteOpts.channelId, deleteOpts.messageId);
  }

  async function reprocessUnackedThread(threadId: string): Promise<void> {
    const ws = workspace.getByThread(threadId);
    if (ws === null) return;
    if (ws.status !== "active") return;
    inbox.attachWorkspace(threadId, ws.id);
    const rows = inbox.listUnacked(threadId);
    for (const row of rows) {
      const nl = nlClassifier.classify(row.content);
      const routed = laneRouter.route({
        msg: {
          messageId: row.discordMessageId,
          channelId: row.threadId,
          channelType: "THREAD_PUBLIC",
          parentChannelId: null,
          guildId: null,
          authorId: row.authorId,
          isBot: false,
          isWebhook: false,
          content: row.content,
          attachments: [],
          mentionsBot: false,
          source: "manual",
        },
        nl,
        workspace: ws,
        role: "owner" as WorkspaceRole,
      });
      if (routed.lane === "ignored") {
        inbox.updateContentAndLane(row.discordMessageId, row.content, "ignored");
        markInboxAcked(row.discordMessageId);
        continue;
      }
      inbox.updateContentAndLane(row.discordMessageId, row.content, routed.lane);
      await dispatchLane(
        {
          messageId: row.discordMessageId,
          channelId: row.threadId,
          channelType: "THREAD_PUBLIC",
          parentChannelId: null,
          guildId: null,
          authorId: row.authorId,
          isBot: false,
          isWebhook: false,
          content: row.content,
          attachments: [],
          mentionsBot: false,
          source: "manual",
        },
        row.content,
        ws,
        "owner" as WorkspaceRole,
        nl,
        routed.riskRaised === true,
        routed.lane,
        // Recovery-time replay path: original attachment bytes aren't
        // re-downloadable (Discord CDN URLs expire), so no images are
        // forwarded. User can re-upload if vision was needed.
        [],
      );
    }
  }

  function markThreadIgnored(threadId: string): void {
    inbox.markThreadUnackedIgnored(threadId);
  }

  return {
    ingest,
    ingestUpdate,
    ingestDelete,
    async flushDebounce(threadId, reason) {
      await debounce.flushNow(threadId, reason);
    },
    reprocessUnackedThread,
    markThreadIgnored,
  };
}
