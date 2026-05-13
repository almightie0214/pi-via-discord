import type { Database } from "../db.js";
import { pad19 } from "../snowflake.js";

export type MessageCursorSource = "gateway" | "catchup" | "manual";

interface MessageCursorRowDb {
  thread_id: string;
  last_seen_snowflake: string;
  last_seen_at: string;
  source: string;
}

export interface MessageCursorRow {
  threadId: string;
  lastSeenSnowflake: string;
  lastSeenAt: string;
  source: MessageCursorSource;
}

export interface MessageCursorUpsertResult {
  advanced: boolean;
  row: MessageCursorRow;
}

export interface MessageCursorRepo {
  get(threadId: string): MessageCursorRow | null;
  /**
   * Monotonic upsert — only advances when the new snowflake is greater than
   * the stored one. Backward writes are no-ops. Independent of `inbox` per
   * docs/02-storage-spec.md §3.2 and ADR-021.
   */
  upsert(
    threadId: string,
    snowflake: string,
    source: MessageCursorSource,
    seenAt?: string,
  ): MessageCursorUpsertResult;
  listAll(): MessageCursorRow[];
}

function rowFromDb(r: MessageCursorRowDb): MessageCursorRow {
  return {
    threadId: r.thread_id,
    lastSeenSnowflake: r.last_seen_snowflake,
    lastSeenAt: r.last_seen_at,
    source: r.source as MessageCursorSource,
  };
}

export function createMessageCursorRepo(db: Database): MessageCursorRepo {
  const stmtGet = db.prepare<[string], MessageCursorRowDb>(
    "SELECT * FROM message_cursors WHERE thread_id = ?",
  );
  const stmtUpsert = db.prepare<[string, string, string, string]>(
    `INSERT INTO message_cursors (thread_id, last_seen_snowflake, last_seen_at, source)
       VALUES (?, ?, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET
       last_seen_snowflake = excluded.last_seen_snowflake,
       last_seen_at = excluded.last_seen_at,
       source = excluded.source
     WHERE excluded.last_seen_snowflake > message_cursors.last_seen_snowflake`,
  );
  const stmtListAll = db.prepare<[], MessageCursorRowDb>("SELECT * FROM message_cursors");

  return {
    get(threadId) {
      const r = stmtGet.get(threadId);
      return r === undefined ? null : rowFromDb(r);
    },
    upsert(threadId, snowflake, source, seenAt) {
      const padded = pad19(snowflake);
      const at = seenAt ?? new Date().toISOString();
      const result = stmtUpsert.run(threadId, padded, at, source);
      const row = stmtGet.get(threadId);
      if (row === undefined) {
        throw new Error(`message_cursor upsert: row missing for ${threadId}`);
      }
      return { advanced: result.changes > 0, row: rowFromDb(row) };
    },
    listAll() {
      return stmtListAll.all().map(rowFromDb);
    },
  };
}
