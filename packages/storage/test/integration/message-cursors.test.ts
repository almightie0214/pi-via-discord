import { describe, expect, it } from "vitest";
import { createInboxRepo, createMessageCursorRepo } from "../../src/index.js";
import { makeTestDb } from "../helpers/make-test-db.js";

describe("message_cursors — acceptance gate A3: advances independently from inbox", () => {
  it("advances cursor for a thread that has no inbox rows", async () => {
    const handle = await makeTestDb();
    try {
      const cursors = createMessageCursorRepo(handle.db);
      const inbox = createInboxRepo(handle.db);

      // No inbox rows exist for this thread.
      const result = cursors.upsert("thread_alpha", "1234567890123456789", "gateway");
      expect(result.advanced).toBe(true);
      expect(result.row.lastSeenSnowflake).toBe("1234567890123456789");

      // Inbox is empty — cursor still moved.
      expect(inbox.listUnacked("thread_alpha")).toHaveLength(0);
    } finally {
      await handle.cleanup();
    }
  });

  it("monotonic upsert: ignores backward writes", async () => {
    const handle = await makeTestDb();
    try {
      const cursors = createMessageCursorRepo(handle.db);
      cursors.upsert("t1", "1000000000000000000", "gateway");
      const second = cursors.upsert("t1", "999999999999999999", "catchup");
      expect(second.advanced).toBe(false);
      // padded compare → "0999..." < "1000..."
      expect(second.row.lastSeenSnowflake).toBe("1000000000000000000");
    } finally {
      await handle.cleanup();
    }
  });

  it("advances forward when new snowflake is greater", async () => {
    const handle = await makeTestDb();
    try {
      const cursors = createMessageCursorRepo(handle.db);
      cursors.upsert("t1", "1000000000000000000", "gateway");
      const second = cursors.upsert("t1", "2000000000000000000", "gateway");
      expect(second.advanced).toBe(true);
      expect(second.row.lastSeenSnowflake).toBe("2000000000000000000");
    } finally {
      await handle.cleanup();
    }
  });

  it("inbox advancement does not implicitly move the cursor", async () => {
    const handle = await makeTestDb();
    try {
      const cursors = createMessageCursorRepo(handle.db);
      const inbox = createInboxRepo(handle.db);

      inbox.insertIfAbsent({
        discordMessageId: "5555555555555555555",
        threadId: "t1",
        authorId: "u1",
        content: "hello",
        lane: "read",
      });

      // cursor for t1 is still empty
      expect(cursors.get("t1")).toBeNull();

      // After explicit cursor upsert it moves to a different snowflake.
      cursors.upsert("t1", "9000000000000000000", "gateway");
      const stored = cursors.get("t1");
      expect(stored?.lastSeenSnowflake).toBe("9000000000000000000");

      // Inbox content unchanged.
      const inboxRows = inbox.listUnacked("t1");
      expect(inboxRows).toHaveLength(1);
      expect(inboxRows[0]?.discordMessageId).toBe("5555555555555555555");
    } finally {
      await handle.cleanup();
    }
  });
});
