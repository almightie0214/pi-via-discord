import { describe, expect, it } from "vitest";
import { createSettingsAuditRepo, createSettingsRepo } from "../../src/index.js";
import { makeTestDb } from "../helpers/make-test-db.js";

describe("settings audit via AsyncLocalStorage", () => {
  it("captures source/actor from withAuditContext", async () => {
    const handle = await makeTestDb();
    try {
      const settings = createSettingsRepo(handle.db);
      const audit = createSettingsAuditRepo(handle.db);

      handle.db.withAuditContext({ source: "cli", actor: "cli:host:alice" }, () => {
        settings.set("paired_owner_id", "12345");
      });

      const rows = audit.listByKey("paired_owner_id");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.source).toBe("cli");
      expect(rows[0]?.actor).toBe("cli:host:alice");
      expect(rows[0]?.oldValue).toBeNull();
      expect(rows[0]?.newValue).toBe("12345");
    } finally {
      await handle.cleanup();
    }
  });

  it("falls back to system/null when no context is bound", async () => {
    const handle = await makeTestDb();
    try {
      const settings = createSettingsRepo(handle.db);
      const audit = createSettingsAuditRepo(handle.db);

      settings.set("some_key", "v1");

      const rows = audit.listByKey("some_key");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.source).toBe("system");
      expect(rows[0]?.actor).toBeNull();
    } finally {
      await handle.cleanup();
    }
  });

  it("propagates context across awaits inside withAuditContext", async () => {
    const handle = await makeTestDb();
    try {
      const settings = createSettingsRepo(handle.db);
      const audit = createSettingsAuditRepo(handle.db);

      await handle.db.withAuditContext({ source: "discord_command", actor: "555" }, async () => {
        await Promise.resolve();
        settings.set("k", "v");
      });

      const rows = audit.listByKey("k");
      expect(rows[0]?.source).toBe("discord_command");
      expect(rows[0]?.actor).toBe("555");
    } finally {
      await handle.cleanup();
    }
  });

  it("records old_value on update", async () => {
    const handle = await makeTestDb();
    try {
      const settings = createSettingsRepo(handle.db);
      const audit = createSettingsAuditRepo(handle.db);

      handle.db.withAuditContext({ source: "test", actor: null }, () => {
        settings.set("k", "first");
        settings.set("k", "second");
      });

      const rows = audit.listByKey("k");
      expect(rows).toHaveLength(2);
      // listByKey orders DESC by id
      expect(rows[0]?.oldValue).toBe("first");
      expect(rows[0]?.newValue).toBe("second");
      expect(rows[1]?.oldValue).toBeNull();
      expect(rows[1]?.newValue).toBe("first");
    } finally {
      await handle.cleanup();
    }
  });
});
