import { getAuditContext, redactValueForAudit } from "../audit-context.js";
import type { Database } from "../db.js";

interface SettingsRowDb {
  key: string;
  value: string;
  updated_at: string;
}

export interface SettingsRow {
  key: string;
  value: string;
  updatedAt: string;
}

export interface SettingsRepo {
  get(key: string): string | null;
  getRow(key: string): SettingsRow | null;
  set(key: string, value: string): void;
  delete(key: string): void;
  listAll(): SettingsRow[];
}

function rowFromDb(r: SettingsRowDb): SettingsRow {
  return { key: r.key, value: r.value, updatedAt: r.updated_at };
}

export function createSettingsRepo(db: Database): SettingsRepo {
  const stmtGet = db.prepare<[string], { value: string }>(
    "SELECT value FROM settings WHERE key = ?",
  );
  const stmtGetRow = db.prepare<[string], SettingsRowDb>("SELECT * FROM settings WHERE key = ?");
  const stmtUpsert = db.prepare<[string, string, string]>(
    `INSERT INTO settings (key, value, updated_at) VALUES (?,?,?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  const stmtDelete = db.prepare<[string], { value: string }>(
    "DELETE FROM settings WHERE key = ? RETURNING value",
  );
  const stmtAuditInsert = db.prepare<
    [string, string, string | null, string, string | null, string | null]
  >(
    `INSERT INTO settings_audit (ts, source, actor, key, old_value, new_value)
       VALUES (?,?,?,?,?,?)`,
  );
  const stmtListAll = db.prepare<[], SettingsRowDb>("SELECT * FROM settings ORDER BY key");

  return {
    get(key) {
      return stmtGet.get(key)?.value ?? null;
    },
    getRow(key) {
      const r = stmtGetRow.get(key);
      return r === undefined ? null : rowFromDb(r);
    },
    set(key, value) {
      const now = new Date().toISOString();
      const prev = stmtGet.get(key)?.value ?? null;
      const ctx = getAuditContext();
      const txn = db.transaction(() => {
        stmtUpsert.run(key, value, now);
        stmtAuditInsert.run(
          now,
          ctx.source,
          ctx.actor,
          key,
          redactValueForAudit(key, prev),
          redactValueForAudit(key, value),
        );
      });
      txn();
    },
    delete(key) {
      const now = new Date().toISOString();
      const ctx = getAuditContext();
      const txn = db.transaction(() => {
        const removed = stmtDelete.get(key);
        if (removed !== undefined) {
          stmtAuditInsert.run(
            now,
            ctx.source,
            ctx.actor,
            key,
            redactValueForAudit(key, removed.value),
            null,
          );
        }
      });
      txn();
    },
    listAll() {
      return stmtListAll.all().map(rowFromDb);
    },
  };
}
