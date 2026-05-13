import { stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  RestoreLockError,
  backup,
  createSettingsRepo,
  openDatabase,
  restore,
} from "../../src/index.js";
import { makeTestDb } from "../helpers/make-test-db.js";

describe("backup / restore", () => {
  it("backup creates a non-empty SQLite file with the same schema version", async () => {
    const handle = await makeTestDb();
    try {
      const info = await backup({ db: handle.db });
      expect(info.bytes).toBeGreaterThan(0);
      expect(info.version).toBeGreaterThanOrEqual(1);
      const fileSize = (await stat(info.path)).size;
      expect(fileSize).toBe(info.bytes);
    } finally {
      await handle.cleanup();
    }
  });

  it("restore replaces target DB with backup contents", async () => {
    const a = await makeTestDb();
    try {
      const settings = createSettingsRepo(a.db);
      a.db.withAuditContext({ source: "test", actor: null }, () => {
        settings.set("greeting", "hello-from-original");
      });
      const info = await backup({ db: a.db });

      // close A so the target path is free of writer lock.
      a.db.close();
      await sleep(50);

      // restore into a different db path (target) — must succeed without
      // touching the original handle.
      const b = await makeTestDb({ skipMigrations: true });
      // close b's handle first since restore acquires the same lock.
      b.db.close();
      await sleep(50);
      await restore({ backupPath: info.path, targetDbPath: b.dbPath });

      // Re-open b's DB and check the setting was restored.
      const reopened = await openDatabase({ path: b.dbPath });
      try {
        const settings2 = createSettingsRepo(reopened);
        expect(settings2.get("greeting")).toBe("hello-from-original");
      } finally {
        reopened.close();
      }
      await b.cleanup();
    } finally {
      await a.cleanup();
    }
  });

  it("restore refuses when target is held by a live writer", async () => {
    const a = await makeTestDb();
    try {
      const info = await backup({ db: a.db });

      // Try to restore over the still-locked DB.
      await expect(
        restore({ backupPath: info.path, targetDbPath: a.dbPath }),
      ).rejects.toBeInstanceOf(RestoreLockError);
    } finally {
      await a.cleanup();
    }
  });
});
