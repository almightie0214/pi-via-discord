import type { Database } from "../db.js";

interface SettingsAuditRowDb {
  id: number;
  ts: string;
  source: string;
  actor: string | null;
  key: string;
  old_value: string | null;
  new_value: string | null;
}

export interface SettingsAuditRow {
  id: number;
  ts: string;
  source: string;
  actor: string | null;
  key: string;
  oldValue: string | null;
  newValue: string | null;
}

export interface SettingsAuditRepo {
  listByKey(key: string, limit?: number): SettingsAuditRow[];
  listRecent(limit?: number): SettingsAuditRow[];
}

function rowFromDb(r: SettingsAuditRowDb): SettingsAuditRow {
  return {
    id: r.id,
    ts: r.ts,
    source: r.source,
    actor: r.actor,
    key: r.key,
    oldValue: r.old_value,
    newValue: r.new_value,
  };
}

export function createSettingsAuditRepo(db: Database): SettingsAuditRepo {
  const stmtListByKey = db.prepare<[string, number], SettingsAuditRowDb>(
    "SELECT * FROM settings_audit WHERE key = ? ORDER BY id DESC LIMIT ?",
  );
  const stmtListRecent = db.prepare<[number], SettingsAuditRowDb>(
    "SELECT * FROM settings_audit ORDER BY id DESC LIMIT ?",
  );

  return {
    listByKey(key, limit = 100) {
      return stmtListByKey.all(key, limit).map(rowFromDb);
    },
    listRecent(limit = 100) {
      return stmtListRecent.all(limit).map(rowFromDb);
    },
  };
}
