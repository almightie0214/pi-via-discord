// docs/09-reply-render-spec.md §2 OutboxService + §3.6 failure semantics.
//
// Thin storage-backed wrapper. The actual Discord REST sender lives in
// `@pi-via-discord/discord` (M10 sender phase) and consumes the rows produced
// here. This layer is sync from the renderer's perspective.

import type { Config } from "@pi-via-discord/config";
import type { Logger } from "@pi-via-discord/observability";
import {
  type Database,
  type OutboxRepo,
  type OutboxRow as StorageOutboxRow,
  createOutboxRepo,
} from "@pi-via-discord/storage";
import type { OutboxKind, SentInfo } from "./types.js";

export type { SentInfo };

export interface OutboxRow {
  readonly id: string;
  readonly threadId: string;
  readonly kind: OutboxKind;
  readonly refId: string | null;
  readonly payloadJson: string;
  readonly status: "pending" | "sent" | "failed" | "cancelled";
  readonly attempts: number;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly sentAt: string | null;
  readonly discordMessageId: string | null;
}

export interface OutboxEnqueueOptions {
  readonly id?: string;
  readonly threadId: string;
  readonly kind: OutboxKind;
  readonly refId?: string;
  readonly payload: Record<string, unknown>;
}

export interface MarkFailedResult {
  readonly attempts: number;
  readonly terminal: boolean;
}

export type SentCallback = (sentInfo: SentInfo) => void;

export interface OutboxService {
  enqueue(opts: OutboxEnqueueOptions): { id: string };
  updatePayload(id: string, payload: Record<string, unknown>): { changed: boolean };
  markSent(id: string, sentInfo: { discordMessageId: string; sentAt?: string }): void;
  markFailed(id: string, error: string): MarkFailedResult;
  findPending(opts?: { limit?: number; threadId?: string }): OutboxRow[];
  cancel(id: string, reason: string): void;
  findExistingAdoptConfirm(threadId: string): OutboxRow | null;
  findByRefId(refId: string, kind?: OutboxKind): OutboxRow | null;
  /** Reminder lookups land with the reminder worker (M11). */
  findLastReminder(refId: string): OutboxRow | null;
  /** Register a one-shot callback for when this row is marked sent. */
  registerSentCallback(id: string, cb: SentCallback): void;
}

export interface CreateOutboxServiceOptions {
  readonly db: Database;
  readonly config: Config;
  readonly logger: Logger;
}

function adaptRow(r: StorageOutboxRow): OutboxRow {
  return {
    id: r.id,
    threadId: r.threadId,
    kind: r.kind as OutboxKind,
    refId: r.refId,
    payloadJson: r.payloadJson,
    status: r.status,
    attempts: r.attempts,
    lastError: r.lastError,
    createdAt: r.createdAt,
    sentAt: r.sentAt,
    discordMessageId: r.discordMessageId,
  };
}

export function createOutboxService(opts: CreateOutboxServiceOptions): OutboxService {
  const repo: OutboxRepo = createOutboxRepo(opts.db);
  const retryLimit = opts.config.outbox.maxRetries;
  const callbacks = new Map<string, SentCallback>();

  return {
    enqueue(req) {
      const row = repo.enqueue({
        ...(req.id !== undefined ? { id: req.id } : {}),
        threadId: req.threadId,
        kind: req.kind,
        ...(req.refId !== undefined ? { refId: req.refId } : {}),
        payload: req.payload,
      });
      return { id: row.id };
    },

    updatePayload(id, payload) {
      return repo.updatePayloadJson(id, JSON.stringify(payload));
    },

    markSent(id, sentInfo) {
      const sentAt = sentInfo.sentAt ?? new Date().toISOString();
      try {
        repo.markSent(id, sentInfo.discordMessageId, sentAt);
      } catch (err) {
        opts.logger.warn({ err, id }, "outbox markSent failed (already terminal?)");
      }
      const cb = callbacks.get(id);
      if (cb !== undefined) {
        callbacks.delete(id);
        try {
          const row = repo.getById(id);
          cb({
            discordMessageId: sentInfo.discordMessageId,
            threadId: row?.threadId ?? "",
            createdAt: row?.createdAt ?? sentAt,
          });
        } catch (err) {
          opts.logger.error({ err, id }, "outbox sent callback threw");
        }
      }
    },

    markFailed(id, error) {
      repo.incrementAttempts(id, error);
      const row = repo.getById(id);
      const attempts = row?.attempts ?? 0;
      if (attempts >= retryLimit) {
        try {
          repo.markFailed(id, error);
        } catch {
          /* already terminal */
        }
        callbacks.delete(id);
        return { attempts, terminal: true };
      }
      return { attempts, terminal: false };
    },

    findPending(query) {
      const limit = query?.limit ?? 100;
      const all = repo.listPending(limit).map(adaptRow);
      if (query?.threadId !== undefined) {
        const tid = query.threadId;
        return all.filter((r) => r.threadId === tid);
      }
      return all;
    },

    cancel(id, reason) {
      opts.logger.debug({ id, reason }, "outbox cancel");
      try {
        repo.markCancelled(id);
      } catch {
        /* idempotent */
      }
      callbacks.delete(id);
    },

    findExistingAdoptConfirm(threadId) {
      const r = repo.findExistingAdoptConfirm(threadId);
      return r === null ? null : adaptRow(r);
    },

    findByRefId(refId, kind) {
      const r = repo.findByRefId(refId, kind);
      return r === null ? null : adaptRow(r);
    },

    findLastReminder(refId) {
      const r = repo.findByRefId(refId, "reminder");
      return r === null ? null : adaptRow(r);
    },

    registerSentCallback(id, cb) {
      callbacks.set(id, cb);
    },
  };
}
