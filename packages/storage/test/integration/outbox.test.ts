import { describe, expect, it } from "vitest";
import { InvalidStateTransitionError, createOutboxRepo } from "../../src/index.js";
import { makeTestDb } from "../helpers/make-test-db.js";

describe("outbox — acceptance gate A4: markSent persists discord_message_id", () => {
  it("inserts in 'pending' with discord_message_id null", async () => {
    const handle = await makeTestDb();
    try {
      const outbox = createOutboxRepo(handle.db);
      const row = outbox.insert({
        threadId: "t1",
        kind: "approval",
        payloadJson: JSON.stringify({ hello: "world" }),
      });
      expect(row.status).toBe("pending");
      expect(row.discordMessageId).toBeNull();
      expect(row.sentAt).toBeNull();
    } finally {
      await handle.cleanup();
    }
  });

  it("markSent persists discord_message_id and transitions to 'sent'", async () => {
    const handle = await makeTestDb();
    try {
      const outbox = createOutboxRepo(handle.db);
      const inserted = outbox.insert({
        threadId: "t1",
        kind: "final",
        payloadJson: "{}",
      });

      const sent = outbox.markSent(inserted.id, "9876543210987654321");
      expect(sent.status).toBe("sent");
      expect(sent.discordMessageId).toBe("9876543210987654321");
      expect(sent.sentAt).not.toBeNull();

      // Reloading the row from a fresh query confirms persistence.
      const persisted = outbox.getById(inserted.id);
      expect(persisted?.discordMessageId).toBe("9876543210987654321");
      expect(persisted?.status).toBe("sent");

      // listByDiscordMessageId can find it.
      const byMsg = outbox.listByDiscordMessageId("t1", "9876543210987654321");
      expect(byMsg).toHaveLength(1);
      expect(byMsg[0]?.id).toBe(inserted.id);
    } finally {
      await handle.cleanup();
    }
  });

  it("markSent rejects rows not in 'pending' state", async () => {
    const handle = await makeTestDb();
    try {
      const outbox = createOutboxRepo(handle.db);
      const row = outbox.insert({
        threadId: "t1",
        kind: "approval",
        payloadJson: "{}",
      });
      outbox.markSent(row.id, "111111111111111111");
      expect(() => outbox.markSent(row.id, "222222222222222222")).toThrow(
        InvalidStateTransitionError,
      );
    } finally {
      await handle.cleanup();
    }
  });

  it("markFailed and markCancelled enforce pending precondition", async () => {
    const handle = await makeTestDb();
    try {
      const outbox = createOutboxRepo(handle.db);
      const row = outbox.insert({
        threadId: "t1",
        kind: "approval",
        payloadJson: "{}",
      });
      outbox.markFailed(row.id, "network glitch");
      expect(() => outbox.markCancelled(row.id)).toThrow(InvalidStateTransitionError);
    } finally {
      await handle.cleanup();
    }
  });

  it("incrementAttempts updates attempts + last_error without changing status", async () => {
    const handle = await makeTestDb();
    try {
      const outbox = createOutboxRepo(handle.db);
      const row = outbox.insert({
        threadId: "t1",
        kind: "approval",
        payloadJson: "{}",
      });
      outbox.incrementAttempts(row.id, "transient");
      outbox.incrementAttempts(row.id, "transient again");
      const reloaded = outbox.getById(row.id);
      expect(reloaded?.attempts).toBe(2);
      expect(reloaded?.lastError).toBe("transient again");
      expect(reloaded?.status).toBe("pending");
    } finally {
      await handle.cleanup();
    }
  });

  it("listPending excludes sent rows", async () => {
    const handle = await makeTestDb();
    try {
      const outbox = createOutboxRepo(handle.db);
      const a = outbox.insert({ threadId: "t1", kind: "approval", payloadJson: "{}" });
      outbox.insert({ threadId: "t1", kind: "final", payloadJson: "{}" });
      outbox.markSent(a.id, "111111111111111111");
      const pending = outbox.listPending();
      expect(pending).toHaveLength(1);
      expect(pending[0]?.kind).toBe("final");
    } finally {
      await handle.cleanup();
    }
  });
});
