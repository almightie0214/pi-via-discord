import type { JobDispatcher, MessagePipeline, WorkspaceService } from "@pi-via-discord/core";
import type { Logger } from "@pi-via-discord/observability";
import { adaptDiscordMessage } from "./message-adapter.js";
import type { RawDiscordMessage } from "./types.js";

export interface MessageDispatcher {
  start(): void;
  stop(): void;
  /** For testing — manually feed a raw message through the adapter + pipeline. */
  ingestRaw(raw: RawDiscordMessage): Promise<void>;
}

export interface ThreadDispatcher {
  start(): void;
  stop(): void;
  /** For testing — feed a synthesized thread-delete through the handler. */
  handleThreadDelete(info: { threadId: string; guildId: string | null }): Promise<void>;
}

export interface DiscordEventSource {
  on(event: "messageCreate", handler: (raw: RawDiscordMessage) => void | Promise<void>): void;
  on(event: "messageUpdate", handler: (raw: RawDiscordMessage) => void | Promise<void>): void;
  on(
    event: "messageDelete",
    handler: (info: {
      messageId: string;
      channelId: string;
    }) => void | Promise<void>,
  ): void;
  /**
   * Discord thread (channel) deletion. Fires when the user deletes a
   * thread that the bot can see. Our handler cleans up the matching
   * workspace: stops pi, removes worktree, deletes branch, marks the
   * workspace orphaned in the DB.
   */
  on(
    event: "threadDelete",
    handler: (info: { threadId: string; guildId: string | null }) => void | Promise<void>,
  ): void;
  off(event: string, handler: (...args: unknown[]) => unknown): void;
}

export interface CreateMessageDispatcherOptions {
  readonly source: DiscordEventSource;
  readonly pipeline: MessagePipeline;
  readonly applicationId: string;
  readonly logger: Logger;
}

export function createMessageDispatcher(opts: CreateMessageDispatcherOptions): MessageDispatcher {
  const { source, pipeline, applicationId, logger } = opts;
  let started = false;
  const createHandler = (raw: RawDiscordMessage): Promise<void> => {
    const adapted = adaptDiscordMessage(raw, { applicationId, source: "gateway" });
    logger.info(
      {
        messageId: adapted.messageId,
        channelId: adapted.channelId,
        channelType: adapted.channelType,
        authorId: adapted.authorId,
        isBot: adapted.isBot,
        contentLen: adapted.content.length,
        mentionsBot: adapted.mentionsBot,
      },
      "messageCreate received",
    );
    return pipeline
      .ingest(adapted)
      .then((decision) => {
        logger.info(
          {
            messageId: adapted.messageId,
            decision: decision.kind,
            ...(decision.kind === "dispatched" ? { lane: decision.lane } : {}),
            ...(decision.kind === "ignored" ? { reason: decision.reason } : {}),
            ...(decision.kind === "deferred" ? { reason: decision.reason } : {}),
          },
          "messageCreate ingest decision",
        );
      })
      .catch((err) => {
        logger.error({ err, messageId: raw.id }, "pipeline.ingest failed");
      });
  };
  const updateHandler = (raw: RawDiscordMessage): Promise<void> => {
    return pipeline
      .ingestUpdate(adaptDiscordMessage(raw, { applicationId, source: "gateway" }))
      .catch((err) => {
        logger.error({ err, messageId: raw.id }, "pipeline.ingestUpdate failed");
      });
  };
  const deleteHandler = (info: {
    messageId: string;
    channelId: string;
  }): Promise<void> => {
    return pipeline.ingestDelete(info).catch((err) => {
      logger.error({ err, messageId: info.messageId }, "pipeline.ingestDelete failed");
    });
  };

  return {
    start() {
      if (started) return;
      started = true;
      source.on("messageCreate", createHandler);
      source.on("messageUpdate", updateHandler);
      source.on("messageDelete", deleteHandler);
    },
    stop() {
      if (!started) return;
      source.off("messageCreate", createHandler as never);
      source.off("messageUpdate", updateHandler as never);
      source.off("messageDelete", deleteHandler as never);
      started = false;
    },
    async ingestRaw(raw) {
      await createHandler(raw);
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────
// ThreadDispatcher
// ─────────────────────────────────────────────────────────────────────────

export interface CreateThreadDispatcherOptions {
  readonly source: DiscordEventSource;
  readonly workspace: WorkspaceService;
  readonly jobDispatcher: JobDispatcher;
  readonly logger: Logger;
}

/**
 * Listens for Discord `threadDelete` events and runs full workspace
 * cleanup. Sequence:
 *   1. Look up workspace by threadId. If none → nothing to do.
 *   2. Cancel any active pi job for that workspace (pool.evict via
 *      JobDispatcher.cancel). Without this, the pi child would keep
 *      working on a thread that's gone.
 *   3. Call workspaceService.cleanupOrphaned — uninstalls hooks,
 *      removes worktree (or quarantines), deletes branch, drops
 *      pending outbox rows, transitions to `orphaned` status.
 *
 * Errors are logged but never thrown — failed cleanup leaves the
 * workspace in an inconsistent state but doesn't crash the bot.
 */
export function createThreadDispatcher(opts: CreateThreadDispatcherOptions): ThreadDispatcher {
  const { source, workspace, jobDispatcher, logger } = opts;
  let started = false;

  async function handleThreadDelete(info: {
    threadId: string;
    guildId: string | null;
  }): Promise<void> {
    const ws = workspace.getByThread(info.threadId);
    if (ws === null) {
      logger.debug({ threadId: info.threadId }, "threadDelete: no workspace for this thread");
      return;
    }
    logger.info(
      { threadId: info.threadId, workspaceId: ws.id, guildId: info.guildId },
      "threadDelete received — cleaning up workspace",
    );
    try {
      // Cancel any active job; pool.evict inside cancel() takes pi down too.
      const cancelResult = await jobDispatcher.cancel({
        workspaceId: ws.id,
        reason: "thread_deleted",
        requestedBy: "system",
      });
      logger.info({ workspaceId: ws.id, cancelResult }, "thread cleanup: job cancel result");
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), workspaceId: ws.id },
        "thread cleanup: cancel threw (continuing)",
      );
    }
    try {
      const r = await workspace.cleanupOrphaned(
        { threadId: info.threadId, reason: "thread_deleted" },
        { source: "system", actor: "system:thread_delete" },
      );
      logger.info({ workspaceId: ws.id, result: r }, "thread cleanup: workspace cleanup done");
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err), workspaceId: ws.id },
        "thread cleanup: cleanupOrphaned threw",
      );
    }
  }

  return {
    start() {
      if (started) return;
      started = true;
      source.on("threadDelete", handleThreadDelete);
    },
    stop() {
      if (!started) return;
      source.off("threadDelete", handleThreadDelete as never);
      started = false;
    },
    async handleThreadDelete(info) {
      await handleThreadDelete(info);
    },
  };
}
