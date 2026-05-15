import type { Config } from "@pi-via-discord/config";
import type { Logger } from "@pi-via-discord/observability";
import type { DebounceBatch, DebounceFlushReason, DebounceStats } from "./types.js";

export type DebounceFlushHandler = (batch: DebounceBatch) => void | Promise<void>;

export interface DebounceWindow {
  add(opts: {
    threadId: string;
    messageId: string;
    authorId: string;
    content: string;
    receivedAt: number;
    onFlush: DebounceFlushHandler;
    /** Image attachments on this message. Aggregated across the
     * window and surfaced on DebounceBatch.images for the dispatcher
     * to forward to pi as vision input. */
    images?: readonly { data: string; mimeType: string }[];
  }): void;
  removeMessage(threadId: string, messageId: string): boolean;
  flushNow(threadId: string, reason: DebounceFlushReason): Promise<void>;
  flushAll(reason: DebounceFlushReason): Promise<void>;
  stats(): DebounceStats;
}

interface ActiveWindow {
  threadId: string;
  messageIds: string[];
  authorIds: string[];
  contents: string[];
  images: { data: string; mimeType: string }[];
  startedAt: number;
  timer: NodeJS.Timeout;
  onFlush: DebounceFlushHandler;
}

export interface CreateDebounceWindowOptions {
  readonly config: Config;
  readonly logger: Logger;
}

export function createDebounceWindow(opts: CreateDebounceWindowOptions): DebounceWindow {
  const mcfg = opts.config.message;
  const windows = new Map<string, ActiveWindow>();
  let flushedCount = 0;
  let totalBatchSize = 0;

  async function flushWindow(threadId: string, reason: DebounceFlushReason): Promise<void> {
    const w = windows.get(threadId);
    if (!w) return;
    clearTimeout(w.timer);
    windows.delete(threadId);
    if (w.messageIds.length === 0) return;

    const batch: DebounceBatch = {
      threadId,
      messageIds: [...w.messageIds],
      authorIds: [...w.authorIds],
      combinedContent: w.contents.join("\n\n"),
      flushedAt: Date.now(),
      reason,
      images: [...w.images],
    };
    flushedCount += 1;
    totalBatchSize += batch.messageIds.length;
    try {
      await w.onFlush(batch);
    } catch (err) {
      opts.logger.error(
        { err, threadId, batchSize: batch.messageIds.length },
        "debounce onFlush failed",
      );
    }
  }

  function scheduleTimer(threadId: string): NodeJS.Timeout {
    return setTimeout(() => {
      void flushWindow(threadId, "timeout").catch((err) =>
        opts.logger.error({ err, threadId }, "timer flush failed"),
      );
    }, mcfg.debounceMs);
  }

  return {
    add({ threadId, messageId, authorId, content, receivedAt, onFlush, images }) {
      const existing = windows.get(threadId);
      if (existing !== undefined) {
        existing.messageIds.push(messageId);
        existing.authorIds.push(authorId);
        existing.contents.push(content);
        if (images !== undefined && images.length > 0) {
          existing.images.push(...images);
        }
        const totalChars = existing.contents.reduce((s, c) => s + c.length, 0);
        if (
          existing.messageIds.length >= mcfg.maxBatchMessages ||
          totalChars >= mcfg.maxBatchChars
        ) {
          void flushWindow(threadId, "size_limit").catch((err) =>
            opts.logger.error({ err, threadId }, "size-limit flush failed"),
          );
          return;
        }
        clearTimeout(existing.timer);
        existing.timer = scheduleTimer(threadId);
        return;
      }
      const w: ActiveWindow = {
        threadId,
        messageIds: [messageId],
        authorIds: [authorId],
        contents: [content],
        images: images !== undefined ? [...images] : [],
        startedAt: receivedAt,
        timer: scheduleTimer(threadId),
        onFlush,
      };
      windows.set(threadId, w);
    },
    removeMessage(threadId, messageId) {
      const w = windows.get(threadId);
      if (!w) return false;
      const idx = w.messageIds.indexOf(messageId);
      if (idx < 0) return false;
      w.messageIds.splice(idx, 1);
      w.authorIds.splice(idx, 1);
      w.contents.splice(idx, 1);
      if (w.messageIds.length === 0) {
        clearTimeout(w.timer);
        windows.delete(threadId);
      }
      return true;
    },
    async flushNow(threadId, reason) {
      await flushWindow(threadId, reason);
    },
    async flushAll(reason) {
      const ids = [...windows.keys()];
      await Promise.all(ids.map((t) => flushWindow(t, reason)));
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
