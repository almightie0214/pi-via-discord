// M12 P3 — OutboxSender integration test (DV-004 close).
//
// We use a real `OutboxService` against an in-memory storage layer and a
// fake `OutboxSenderPort`. The test exercises:
//   1. send path: pending row → sender.sendThreadMessage → markSent
//   2. edit path: pending row with refKind=edit_* → sender.editMessage → markSent
//   3. failure path: sender returns ok=false → markFailed, attempts increments,
//      terminal once attempts >= maxRetries
//   4. payload parse error: markFailed("payload_parse_error")

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Config } from "@pi-via-discord/config";
import { createOutboxService } from "@pi-via-discord/core";
import { createMetricsRegistry, createNoopLogger } from "@pi-via-discord/observability";
import {
  type AuditContext,
  type Database,
  MIGRATIONS_DIR,
  openDatabase,
  runMigrations,
} from "@pi-via-discord/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditResult, OutboxSenderPort, SendResult } from "../../src/discord-client.js";
import { createOutboxSender } from "../../src/outbox-sender.js";

const TEST_AUDIT: AuditContext = { source: "test", actor: "test:outbox" };

function makeConfig(): Config {
  return {
    outbox: { maxRetries: 2, pollIntervalMs: 50 },
  } as unknown as Config;
}

function fakeSender(opts?: {
  sendResult?: SendResult;
  editResult?: EditResult;
}): OutboxSenderPort & {
  sendCalls: () => unknown[];
  editCalls: () => unknown[];
} {
  const sendCalls: unknown[] = [];
  const editCalls: unknown[] = [];
  return {
    sendThreadMessage: vi.fn(async (req) => {
      sendCalls.push(req);
      return opts?.sendResult ?? { ok: true, messageId: "sent-msg-1" };
    }),
    editMessage: vi.fn(async (req) => {
      editCalls.push(req);
      return opts?.editResult ?? { ok: true };
    }),
    sendCalls: () => sendCalls,
    editCalls: () => editCalls,
  };
}

interface Harness {
  dir: string;
  db: Database;
  cleanup: () => Promise<void>;
}

async function setupHarness(): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-outbox-"));
  const db = await openDatabase({ path: path.join(dir, "test.sqlite") });
  await runMigrations({ db, migrationsDir: MIGRATIONS_DIR, backupBeforeApply: false });
  return {
    dir,
    db,
    async cleanup() {
      db.close();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

describe("OutboxSender", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await setupHarness();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it("sends a fresh row → markSent with the messageId from the sender", async () => {
    const config = makeConfig();
    const outbox = createOutboxService({ db: h.db, config, logger: createNoopLogger() });
    h.db.withAuditContext(TEST_AUDIT, () => {
      outbox.enqueue({
        threadId: "thread-1",
        kind: "final",
        refId: "job-1",
        payload: {
          refKind: "send_initial",
          jobId: "job-1",
          text: "hello",
          allowedMentions: { parse: [] },
        },
      });
    });
    const sender = fakeSender({ sendResult: { ok: true, messageId: "msg-XYZ" } });
    const worker = createOutboxSender({
      outbox,
      sender,
      config,
      logger: createNoopLogger(),
      metrics: createMetricsRegistry(),
    });
    const r = await h.db.withAuditContext(TEST_AUDIT, () => worker.drainOnce());
    expect(r.processed).toBe(1);
    expect(r.succeeded).toBe(1);
    expect(sender.sendCalls()).toHaveLength(1);
    // After markSent, the row is no longer pending.
    expect(outbox.findPending({ limit: 10 })).toHaveLength(0);
  });

  it("edits an existing message when refKind=edit_* and targetMessageId set", async () => {
    const config = makeConfig();
    const outbox = createOutboxService({ db: h.db, config, logger: createNoopLogger() });
    h.db.withAuditContext(TEST_AUDIT, () => {
      outbox.enqueue({
        threadId: "thread-1",
        kind: "continuation",
        refId: "job-1",
        payload: {
          refKind: "edit_in_progress",
          targetMessageId: "msg-prev",
          jobId: "job-1",
          text: "updated",
          allowedMentions: { parse: [] },
        },
      });
    });
    const sender = fakeSender({ editResult: { ok: true } });
    const worker = createOutboxSender({
      outbox,
      sender,
      config,
      logger: createNoopLogger(),
      metrics: createMetricsRegistry(),
    });
    const r = await h.db.withAuditContext(TEST_AUDIT, () => worker.drainOnce());
    expect(r.succeeded).toBe(1);
    expect(sender.editCalls()).toHaveLength(1);
    expect(sender.sendCalls()).toHaveLength(0);
  });

  it("markFailed increments attempts; turns terminal after maxRetries", async () => {
    const config = makeConfig();
    const outbox = createOutboxService({ db: h.db, config, logger: createNoopLogger() });
    h.db.withAuditContext(TEST_AUDIT, () => {
      outbox.enqueue({
        threadId: "thread-1",
        kind: "final",
        refId: "job-2",
        payload: {
          refKind: "send_initial",
          jobId: "job-2",
          text: "hi",
          allowedMentions: { parse: [] },
        },
      });
    });
    const sender = fakeSender({ sendResult: { ok: false, reason: "rate_limited" } });
    const worker = createOutboxSender({
      outbox,
      sender,
      config,
      logger: createNoopLogger(),
      metrics: createMetricsRegistry(),
    });
    // First pass: attempts=1, still pending.
    await h.db.withAuditContext(TEST_AUDIT, () => worker.drainOnce());
    expect(outbox.findPending({ limit: 10 })).toHaveLength(1);
    // Second pass: attempts=2 (== maxRetries), terminal.
    await h.db.withAuditContext(TEST_AUDIT, () => worker.drainOnce());
    expect(outbox.findPending({ limit: 10 })).toHaveLength(0);
  });

  it("payload_parse_error short-circuits to markFailed", async () => {
    const config = makeConfig();
    const outbox = createOutboxService({ db: h.db, config, logger: createNoopLogger() });
    h.db.withAuditContext(TEST_AUDIT, () => {
      outbox.enqueue({
        threadId: "thread-1",
        kind: "system_notice",
        refId: "x",
        payload: {
          // No text/content field — parser returns null.
          refKind: "send_initial",
          attribution: { foo: "bar" },
        },
      });
    });
    const sender = fakeSender();
    const worker = createOutboxSender({
      outbox,
      sender,
      config,
      logger: createNoopLogger(),
      metrics: createMetricsRegistry(),
    });
    const r = await h.db.withAuditContext(TEST_AUDIT, () => worker.drainOnce());
    expect(r.failed).toBe(1);
    expect(sender.sendCalls()).toHaveLength(0);
  });

  it("start/stop drains a row, then idles", async () => {
    const config: Config = { outbox: { maxRetries: 2, pollIntervalMs: 30 } } as unknown as Config;
    const outbox = createOutboxService({ db: h.db, config, logger: createNoopLogger() });
    h.db.withAuditContext(TEST_AUDIT, () => {
      outbox.enqueue({
        threadId: "thread-1",
        kind: "final",
        refId: "job-3",
        payload: {
          refKind: "send_initial",
          jobId: "job-3",
          text: "hi",
          allowedMentions: { parse: [] },
        },
      });
    });
    const sender = fakeSender();
    const worker = createOutboxSender({
      outbox,
      sender,
      config,
      logger: createNoopLogger(),
      metrics: createMetricsRegistry(),
    });
    worker.start();
    // Run the poll loop within audit context so the spawned drain pass can
    // make DB writes.
    await h.db.withAuditContext(TEST_AUDIT, () => new Promise((r) => setTimeout(r, 200)));
    await worker.stop();
    expect(sender.sendCalls().length).toBeGreaterThanOrEqual(1);
  });
});
