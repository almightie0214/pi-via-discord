import type { Database } from "../db.js";

export type InboxLane = "control" | "read" | "mutate" | "ambiguous" | "ignored";

interface InboxRowDb {
  discord_message_id: string;
  thread_id: string;
  workspace_id: string | null;
  author_id: string;
  content: string;
  lane: string;
  received_at: string;
  acked_at: string | null;
  batch_id: string | null;
}

export interface InboxRow {
  discordMessageId: string;
  threadId: string;
  workspaceId: string | null;
  authorId: string;
  content: string;
  lane: InboxLane;
  receivedAt: string;
  ackedAt: string | null;
  batchId: string | null;
}

export interface InboxInsert {
  discordMessageId: string;
  threadId: string;
  workspaceId?: string | null;
  authorId: string;
  content: string;
  lane: InboxLane;
  receivedAt?: string;
}

export interface InboxInsertResult {
  inserted: boolean;
  row: InboxRow;
}

export interface InboxRepo {
  /** Idempotent on `discord_message_id` PK. Returns the existing row if present. */
  insertIfAbsent(input: InboxInsert): InboxInsertResult;
  getById(messageId: string): InboxRow | null;
  listUnacked(threadId: string): InboxRow[];
  /** docs/14-recovery-spec.md §4.2.10 — every unacked row across all threads. */
  findUnacked(): InboxRow[];
  ack(messageId: string, batchId?: string | null): void;
  ackMany(messageIds: readonly string[], batchId?: string | null): number;
  /** docs/06-message-pipeline-spec.md §3.4 — update unacked content + lane on edit. */
  updateContentAndLane(messageId: string, content: string, lane: InboxLane): boolean;
  /** docs/06-message-pipeline-spec.md §3.4 — mark deleted message as acked + ignored. */
  markDeleted(messageId: string): boolean;
  /** docs/06-message-pipeline-spec.md §3.5 — bulk-ignore unacked rows in a thread. */
  markThreadUnackedIgnored(threadId: string, batchId?: string | null): number;
  /** docs/06-message-pipeline-spec.md §3.5 — assign workspace_id to existing unacked rows. */
  attachWorkspace(threadId: string, workspaceId: string): number;
}

function rowFromDb(r: InboxRowDb): InboxRow {
  return {
    discordMessageId: r.discord_message_id,
    threadId: r.thread_id,
    workspaceId: r.workspace_id,
    authorId: r.author_id,
    content: r.content,
    lane: r.lane as InboxLane,
    receivedAt: r.received_at,
    ackedAt: r.acked_at,
    batchId: r.batch_id,
  };
}

export function createInboxRepo(db: Database): InboxRepo {
  const stmtInsert = db.prepare<[string, string, string | null, string, string, string, string]>(
    `INSERT INTO inbox (discord_message_id, thread_id, workspace_id, author_id,
        content, lane, received_at)
       VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(discord_message_id) DO NOTHING`,
  );
  const stmtGetById = db.prepare<[string], InboxRowDb>(
    "SELECT * FROM inbox WHERE discord_message_id = ?",
  );
  const stmtListUnacked = db.prepare<[string], InboxRowDb>(
    "SELECT * FROM inbox WHERE thread_id = ? AND acked_at IS NULL ORDER BY discord_message_id",
  );
  const stmtFindUnackedAll = db.prepare<[], InboxRowDb>(
    "SELECT * FROM inbox WHERE acked_at IS NULL ORDER BY discord_message_id",
  );
  const stmtAck = db.prepare<[string, string | null, string]>(
    "UPDATE inbox SET acked_at = ?, batch_id = ? WHERE discord_message_id = ? AND acked_at IS NULL",
  );
  const stmtUpdateContentLane = db.prepare<[string, string, string]>(
    "UPDATE inbox SET content = ?, lane = ? WHERE discord_message_id = ? AND acked_at IS NULL",
  );
  const stmtMarkDeleted = db.prepare<[string, string]>(
    "UPDATE inbox SET acked_at = ?, lane = 'ignored', content = '' WHERE discord_message_id = ? AND acked_at IS NULL",
  );
  const stmtMarkThreadIgnored = db.prepare<[string, string | null, string]>(
    "UPDATE inbox SET acked_at = ?, lane = 'ignored', batch_id = ? WHERE thread_id = ? AND acked_at IS NULL",
  );
  const stmtAttachWorkspace = db.prepare<[string, string]>(
    "UPDATE inbox SET workspace_id = ? WHERE thread_id = ? AND workspace_id IS NULL AND acked_at IS NULL",
  );

  return {
    insertIfAbsent(input) {
      const receivedAt = input.receivedAt ?? new Date().toISOString();
      const result = stmtInsert.run(
        input.discordMessageId,
        input.threadId,
        input.workspaceId ?? null,
        input.authorId,
        input.content,
        input.lane,
        receivedAt,
      );
      const row = stmtGetById.get(input.discordMessageId);
      if (row === undefined) {
        throw new Error(
          `inbox insertIfAbsent: row not found after insert for ${input.discordMessageId}`,
        );
      }
      return { inserted: result.changes > 0, row: rowFromDb(row) };
    },
    getById(messageId) {
      const r = stmtGetById.get(messageId);
      return r === undefined ? null : rowFromDb(r);
    },
    listUnacked(threadId) {
      return stmtListUnacked.all(threadId).map(rowFromDb);
    },
    findUnacked() {
      return stmtFindUnackedAll.all().map(rowFromDb);
    },
    ack(messageId, batchId) {
      stmtAck.run(new Date().toISOString(), batchId ?? null, messageId);
    },
    ackMany(messageIds, batchId) {
      const now = new Date().toISOString();
      let acked = 0;
      const txn = db.transaction(() => {
        for (const id of messageIds) {
          const r = stmtAck.run(now, batchId ?? null, id);
          acked += r.changes;
        }
      });
      txn();
      return acked;
    },
    updateContentAndLane(messageId, content, lane) {
      const r = stmtUpdateContentLane.run(content, lane, messageId);
      return r.changes > 0;
    },
    markDeleted(messageId) {
      const r = stmtMarkDeleted.run(new Date().toISOString(), messageId);
      return r.changes > 0;
    },
    markThreadUnackedIgnored(threadId, batchId) {
      const r = stmtMarkThreadIgnored.run(new Date().toISOString(), batchId ?? null, threadId);
      return r.changes;
    },
    attachWorkspace(threadId, workspaceId) {
      const r = stmtAttachWorkspace.run(workspaceId, threadId);
      return r.changes;
    },
  };
}
