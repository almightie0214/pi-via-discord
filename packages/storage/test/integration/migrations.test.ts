import { describe, expect, it } from "vitest";
import {
  MAX_KNOWN_MIGRATION_VERSION,
  MIGRATIONS_DIR,
  SchemaDowngradeError,
  runMigrations,
} from "../../src/index.js";
import { makeTestDb } from "../helpers/make-test-db.js";

describe("runMigrations — acceptance gate A1: applies from empty DB", () => {
  it("applies migration 0001 from an empty DB", async () => {
    const handle = await makeTestDb({ skipMigrations: true });
    try {
      const result = await runMigrations({
        db: handle.db,
        migrationsDir: MIGRATIONS_DIR,
        backupBeforeApply: false,
      });
      expect(result.startVersion).toBe(0);
      expect(result.endVersion).toBe(MAX_KNOWN_MIGRATION_VERSION);
      expect(result.applied).toHaveLength(MAX_KNOWN_MIGRATION_VERSION);
      expect(result.applied[0]?.version).toBe(1);
      expect(result.backupPath).toBeNull(); // empty DB → no backup
    } finally {
      await handle.cleanup();
    }
  });

  it("creates all expected tables", async () => {
    const handle = await makeTestDb();
    try {
      const tables = handle.db
        .prepare<[], { name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
        )
        .all()
        .map((r) => r.name);
      // sqlite_sequence is auto-created when AUTOINCREMENT is used (settings_audit + job_events)
      const expected = [
        "approval_grants",
        "approvals",
        "artifacts",
        "inbox",
        "job_events",
        "jobs",
        "message_cursors",
        "outbox",
        "projects",
        "schema_migrations",
        "settings",
        "settings_audit",
        "workspaces",
      ];
      for (const name of expected) {
        expect(tables).toContain(name);
      }
    } finally {
      await handle.cleanup();
    }
  });

  it("is a no-op on a fully-migrated DB", async () => {
    const handle = await makeTestDb();
    try {
      const result = await runMigrations({
        db: handle.db,
        migrationsDir: MIGRATIONS_DIR,
        backupBeforeApply: false,
      });
      expect(result.applied).toHaveLength(0);
      expect(result.startVersion).toBe(MAX_KNOWN_MIGRATION_VERSION);
      expect(result.endVersion).toBe(MAX_KNOWN_MIGRATION_VERSION);
    } finally {
      await handle.cleanup();
    }
  });

  it("rejects downgrade when DB has a newer version", async () => {
    const handle = await makeTestDb();
    try {
      // Fake a future schema version
      handle.db
        .prepare<[number, string, string]>(
          "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?,?,?)",
        )
        .run(99, "future_migration", new Date().toISOString());

      await expect(
        runMigrations({
          db: handle.db,
          migrationsDir: MIGRATIONS_DIR,
          backupBeforeApply: false,
        }),
      ).rejects.toBeInstanceOf(SchemaDowngradeError);
    } finally {
      await handle.cleanup();
    }
  });
});

describe("openDatabase — basic open/close", () => {
  it("opens an empty DB and applies migrations afterwards", async () => {
    const handle = await makeTestDb({ skipMigrations: true });
    try {
      expect(handle.db.isReadOnly).toBe(false);
      expect(handle.db.path).toBe(handle.dbPath);
      const journalRows = handle.db.pragma<{ journal_mode: string }[]>("journal_mode");
      // POSIX: wal (concurrent read perf). Windows: delete (multi-process safety).
      const expected = process.platform === "win32" ? "delete" : "wal";
      expect(journalRows[0]?.journal_mode).toBe(expected);
    } finally {
      await handle.cleanup();
    }
  });
});
