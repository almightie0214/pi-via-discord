import { ulid } from "ulid";
import type { Database } from "../db.js";
import { InvalidStateTransitionError } from "../errors.js";

export type OutboxKind =
  | "approval"
  | "continuation"
  | "final"
  | "adopt_confirm"
  | "reminder"
  | "system_notice";

export type OutboxStatus = "pending" | "sent" | "failed" | "cancelled";

interface OutboxRowDb {
  id: string;
  thread_id: string;
  kind: string;
  ref_id: string | null;
  discord_message_id: string | null;
  payload_json: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

export interface OutboxRow {
  id: string;
  threadId: string;
  kind: OutboxKind;
  refId: string | null;
  discordMessageId: string | null;
  payloadJson: string;
  status: OutboxStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface OutboxInsert {
  id?: string;
  threadId: string;
  kind: OutboxKind;
  refId?: string | null;
  payloadJson: string;
}

export interface OutboxEnqueueRequest {
  id?: string;
  threadId: string;
  kind: OutboxKind;
  refId?: string | null;
  payload: Record<string, unknown>;
}

export interface OutboxRepo {
  insert(input: OutboxInsert): OutboxRow;
  /** docs/05-workspace-spec.md §2 — enqueue with structured payload. */
  enqueue(input: OutboxEnqueueRequest): OutboxRow;
  getById(id: string): OutboxRow | null;
  listPending(limit?: number): OutboxRow[];
  listByDiscordMessageId(threadId: string, discordMessageId: string): OutboxRow[];
  /** Find pending adopt_confirm entry for the given thread. */
  findExistingAdoptConfirm(threadId: string): OutboxRow | null;
  /** Find latest pending row by ref_id (+ optional kind). */
  findByRefId(refId: string, kind?: OutboxKind): OutboxRow | null;
  /** Mark a pending adopt_confirm as cancelled (idempotent). */
  invalidateAdoptConfirm(id: string): void;
  /** docs/09-reply-render-spec.md §2 — update an unsent row's payload in place. */
  updatePayloadJson(id: string, payloadJson: string): { changed: boolean };
  /** docs/14-recovery-spec.md §4.2.9 — re-queue a row idempotently. If a
   *  pending row with the same (kind, refId, threadId) already exists, only
   *  the payload is updated; otherwise a fresh row is inserted. */
  upsertPending(input: {
    kind: OutboxKind;
    refId: string;
    threadId: string;
    payloadJson: string;
  }): { id: string; inserted: boolean };

  /**
   * Persist `discord_message_id` and mark status='sent'.
   * docs/02-storage-spec.md §3.2 + M2 acceptance gate
   * ("outbox.markSent() persists discord_message_id").
   */
  markSent(id: string, discordMessageId: string, sentAt?: string): OutboxRow;
  markFailed(id: string, error: string): void;
  markCancelled(id: string): void;
  incrementAttempts(id: string, lastError?: string | null): void;
}

function rowFromDb(r: OutboxRowDb): OutboxRow {
  return {
    id: r.id,
    threadId: r.thread_id,
    kind: r.kind as OutboxKind,
    refId: r.ref_id,
    discordMessageId: r.discord_message_id,
    payloadJson: r.payload_json,
    status: r.status as OutboxStatus,
    attempts: r.attempts,
    lastError: r.last_error,
    createdAt: r.created_at,
    sentAt: r.sent_at,
  };
}

export function createOutboxRepo(db: Database): OutboxRepo {
  const stmtInsert = db.prepare<[string, string, string, string | null, string, string]>(
    `INSERT INTO outbox (id, thread_id, kind, ref_id, payload_json, status, created_at)
       VALUES (?,?,?,?,?,'pending',?)`,
  );
  const stmtGetById = db.prepare<[string], OutboxRowDb>("SELECT * FROM outbox WHERE id = ?");
  const stmtListPending = db.prepare<[number], OutboxRowDb>(
    "SELECT * FROM outbox WHERE status = 'pending' ORDER BY created_at LIMIT ?",
  );
  const stmtListByDiscordMessageId = db.prepare<[string, string], OutboxRowDb>(
    "SELECT * FROM outbox WHERE thread_id = ? AND discord_message_id = ?",
  );
  const stmtMarkSent = db.prepare<[string, string, string]>(
    "UPDATE outbox SET status = 'sent', discord_message_id = ?, sent_at = ? WHERE id = ? AND status = 'pending'",
  );
  const stmtMarkFailed = db.prepare<[string, string]>(
    "UPDATE outbox SET status = 'failed', last_error = ? WHERE id = ? AND status = 'pending'",
  );
  const stmtMarkCancelled = db.prepare<[string]>(
    "UPDATE outbox SET status = 'cancelled' WHERE id = ? AND status = 'pending'",
  );
  const stmtIncrementAttempts = db.prepare<[string | null, string]>(
    "UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?",
  );
  const stmtFindAdoptConfirm = db.prepare<[string], OutboxRowDb>(
    "SELECT * FROM outbox WHERE thread_id = ? AND kind = 'adopt_confirm' AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
  );
  const stmtFindByRefId = db.prepare<[string], OutboxRowDb>(
    "SELECT * FROM outbox WHERE ref_id = ? ORDER BY created_at DESC LIMIT 1",
  );
  const stmtFindByRefIdAndKind = db.prepare<[string, string], OutboxRowDb>(
    "SELECT * FROM outbox WHERE ref_id = ? AND kind = ? ORDER BY created_at DESC LIMIT 1",
  );
  const stmtUpdatePayloadJson = db.prepare<[string, string]>(
    "UPDATE outbox SET payload_json = ? WHERE id = ? AND status = 'pending'",
  );
  const stmtFindPendingByThreadKindRef = db.prepare<[string, string, string], OutboxRowDb>(
    "SELECT * FROM outbox WHERE thread_id = ? AND kind = ? AND ref_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
  );

  return {
    insert(input) {
      const id = input.id ?? ulid();
      const now = new Date().toISOString();
      stmtInsert.run(id, input.threadId, input.kind, input.refId ?? null, input.payloadJson, now);
      const row = stmtGetById.get(id);
      if (row === undefined) {
        throw new Error(`outbox insert: row not found after insert for ${id}`);
      }
      return rowFromDb(row);
    },
    enqueue(input) {
      const id = input.id ?? ulid();
      const now = new Date().toISOString();
      stmtInsert.run(
        id,
        input.threadId,
        input.kind,
        input.refId ?? null,
        JSON.stringify(input.payload),
        now,
      );
      const row = stmtGetById.get(id);
      if (row === undefined) {
        throw new Error(`outbox enqueue: row not found after insert for ${id}`);
      }
      return rowFromDb(row);
    },
    getById(id) {
      const r = stmtGetById.get(id);
      return r === undefined ? null : rowFromDb(r);
    },
    listPending(limit = 100) {
      return stmtListPending.all(limit).map(rowFromDb);
    },
    listByDiscordMessageId(threadId, discordMessageId) {
      return stmtListByDiscordMessageId.all(threadId, discordMessageId).map(rowFromDb);
    },
    findExistingAdoptConfirm(threadId) {
      const r = stmtFindAdoptConfirm.get(threadId);
      return r === undefined ? null : rowFromDb(r);
    },
    findByRefId(refId, kind) {
      const r =
        kind === undefined ? stmtFindByRefId.get(refId) : stmtFindByRefIdAndKind.get(refId, kind);
      return r === undefined ? null : rowFromDb(r);
    },
    invalidateAdoptConfirm(id) {
      stmtMarkCancelled.run(id);
    },
    updatePayloadJson(id, payloadJson) {
      const r = stmtUpdatePayloadJson.run(payloadJson, id);
      return { changed: r.changes > 0 };
    },
    upsertPending(input) {
      const existing = stmtFindPendingByThreadKindRef.get(input.threadId, input.kind, input.refId);
      if (existing !== undefined) {
        stmtUpdatePayloadJson.run(input.payloadJson, existing.id);
        return { id: existing.id, inserted: false };
      }
      const id = ulid();
      const now = new Date().toISOString();
      stmtInsert.run(id, input.threadId, input.kind, input.refId, input.payloadJson, now);
      return { id, inserted: true };
    },
    markSent(id, discordMessageId, sentAt) {
      const ts = sentAt ?? new Date().toISOString();
      const r = stmtMarkSent.run(discordMessageId, ts, id);
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `outbox ${id} not in pending state (cannot mark sent)`,
        );
      }
      const row = stmtGetById.get(id);
      if (row === undefined) {
        throw new Error(`outbox markSent: row not found for ${id}`);
      }
      return rowFromDb(row);
    },
    markFailed(id, error) {
      const r = stmtMarkFailed.run(error, id);
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `outbox ${id} not in pending state (cannot mark failed)`,
        );
      }
    },
    markCancelled(id) {
      const r = stmtMarkCancelled.run(id);
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `outbox ${id} not in pending state (cannot mark cancelled)`,
        );
      }
    },
    incrementAttempts(id, lastError) {
      stmtIncrementAttempts.run(lastError ?? null, id);
    },
  };
}
