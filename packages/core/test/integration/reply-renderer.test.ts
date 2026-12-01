import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "@pi-via-discord/config";
import { createMetricsRegistry, createNoopLogger } from "@pi-via-discord/observability";
import { compilePatterns } from "@pi-via-discord/redaction";
import {
  type Database,
  MIGRATIONS_DIR,
  createOutboxRepo,
  openDatabase,
  runMigrations,
} from "@pi-via-discord/storage";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ReplyRenderer,
  createOutboxService,
  createReplyRenderer,
} from "../../src/reply/index.js";

const JOB_ID = "01HJOB10AAAAAAAAAAAAAAAAAA";
const WS_ID = "01HWS10AAAAAAAAAAAAAAAAAAA";
const THREAD = "999999999999999999";
const OWNER = "888888888888888888";

function makeConfig(
  over: {
    minIntervalMs?: number;
    maxBufferMs?: number;
    continuationThreshold?: number;
    finalFlushAlways?: boolean;
  } = {},
): Config {
  return {
    discord: {
      token: "t",
      applicationId: "111111111111111111",
      messageContentMode: "required",
    },
    pi: {},
    paths: { home: "/tmp" },
    pairing: {
      autoEnrollFirstGuild: false,
      allowDmCode: true,
      dmCodeTtlMs: 300_000,
    },
    platform: { mode: "windows-native" },
    security: { bannedRepoPathPrefixes: [] },
    git: {
      protectedBranches: ["main"],
      protectedBranchPolicy: "block",
      commitAuthor: "user",
      botIdentity: { name: "b", email: "b@x" },
      discordUserMapping: {},
      commitTrailer: { enabled: false },
      autoInitSubmodules: false,
    },
    storage: {},
    workspace: { maxActive: 0 },
    project: {
      threadAutoArchiveMinutes: 1440,
      autoAdoptThread: false,
      forumTagMapping: { enabled: false, tagToBaseBranch: {} },
    },
    policy: {
      gitHooks: {
        hooksToInstall: ["pre-push"],
        installMode: "auto",
        failOpenOnError: false,
      },
    },
    message: {
      debounceMs: 50,
      maxBatchMessages: 20,
      maxBatchChars: 8000,
      reactionaryShortIgnore: {
        enabled: false,
        maxLength: 6,
        patterns: [],
      },
      attachments: {
        enabled: false,
        maxBytesPerMessage: 10_000_000,
        filenameMaxLen: 100,
        image: { include: true, maxBytes: 5_000_000 },
        text: { include: true, maxBytes: 200_000 },
        code: { include: true, maxBytes: 200_000 },
        vectorText: { include: false },
        archive: { include: false },
        binary: { include: false },
      },
    },
    nl: {
      destructiveConfidenceMin: 0.85,
      ambiguousFallback: "explain_only",
    },
    runtime: {
      cancelGraceMs: 200,
      watchdog: { idleMs: 10_000, hardMs: 60_000 },
      childEnvExtraAllow: [],
      steeringMode: "all",
      interruptMode: "wait",
    },
    job: {
      globalConcurrentMutate: 4,
      globalConcurrentRead: 8,
      readLaneConcurrency: 2,
      maxQueuedPerWorkspace: 5,
    },
    approval: {
      timeouts: {
        low: 0,
        medium: 30 * 60_000,
        high: 2 * 60 * 60_000,
        critical: 6 * 60 * 60_000,
      },
      reminderIntervalMs: 30 * 60_000,
    },
    reply: {
      coalesce: {
        minIntervalMs: over.minIntervalMs ?? 50,
        maxBufferMs: over.maxBufferMs ?? 100,
        continuationThreshold: over.continuationThreshold ?? 1900,
        finalFlushAlways: over.finalFlushAlways ?? true,
      },
      showThinking: false,
    },
    outbox: {
      maxRetries: 3,
      pollIntervalMs: 500,
    },
  };
}

interface Harness {
  db: Database;
  dir: string;
  renderer: ReplyRenderer;
  outboxService: ReturnType<typeof createOutboxService>;
  cleanup: () => Promise<void>;
}

async function setupHarness(over: Parameters<typeof makeConfig>[0] = {}): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-reply-"));
  const dbPath = path.join(dir, "test.sqlite");
  const db = await openDatabase({ path: dbPath });
  await runMigrations({
    db,
    migrationsDir: MIGRATIONS_DIR,
    backupBeforeApply: false,
  });
  const config = makeConfig(over);
  const outboxService = createOutboxService({
    db,
    config,
    logger: createNoopLogger(),
  });
  const renderer = createReplyRenderer({
    config,
    logger: createNoopLogger(),
    metrics: createMetricsRegistry(),
    redaction: compilePatterns([]),
    outbox: outboxService,
  });
  return {
    db,
    dir,
    renderer,
    outboxService,
    async cleanup() {
      db.close();
      await sleep(50);
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

describe("ReplyRenderer — begin/finalize flow", () => {
  let h: Harness;
  afterEach(async () => {
    await h.cleanup();
  });

  it("begin enqueues an initial in_progress outbox row", async () => {
    h = await setupHarness();
    h.renderer.begin({
      jobId: JOB_ID,
      workspaceId: WS_ID,
      threadId: THREAD,
      requestedBy: OWNER,
      requestedByMention: `<@${OWNER}>`,
      triggerMessageId: "100",
      lane: "mutate",
    });
    const outbox = createOutboxRepo(h.db);
    const pending = outbox.listPending(10);
    expect(pending).toHaveLength(1);
    assert.ok(pending[0]);
    const payload = JSON.parse(pending[0].payloadJson) as {
      refKind: string;
      text: string;
    };
    expect(payload.refKind).toBe("in_progress_initial");
    expect(payload.text).toContain(`<@${OWNER}>`);
    expect(payload.text).toContain("in progress");
  });

  it("primaryMessageId lands in state after markSent fires", async () => {
    h = await setupHarness();
    h.renderer.begin({
      jobId: JOB_ID,
      workspaceId: WS_ID,
      threadId: THREAD,
      requestedBy: OWNER,
      requestedByMention: `<@${OWNER}>`,
      triggerMessageId: null,
      lane: "mutate",
    });
    const outbox = createOutboxRepo(h.db);
    const initial = outbox.listPending(10)[0];
    assert.ok(initial);
    h.outboxService.markSent(initial.id, { discordMessageId: "M-1" });
    const state = h.renderer.getState(JOB_ID);
    expect(state?.primaryMessageId).toBe("M-1");
    expect(initial.id.length).toBeGreaterThan(0);
  });

  it("finalize enqueues an edit_final pointing at the last sent message id", async () => {
    h = await setupHarness();
    h.renderer.begin({
      jobId: JOB_ID,
      workspaceId: WS_ID,
      threadId: THREAD,
      requestedBy: OWNER,
      requestedByMention: `<@${OWNER}>`,
      triggerMessageId: null,
      lane: "mutate",
    });
    const outbox = createOutboxRepo(h.db);
    const initial = outbox.listPending(10)[0];
    assert.ok(initial);
    h.outboxService.markSent(initial.id, { discordMessageId: "M-1" });
    await h.renderer.finalize(JOB_ID, { status: "success", exitCode: 0 });
    const pending = outbox.listPending(10);
    const final = pending.find((r) => r.kind === "final");
    expect(final).toBeDefined();
    assert.ok(final);
    const payload = JSON.parse(final.payloadJson) as {
      refKind: string;
      targetMessageId: string;
      text: string;
    };
    expect(payload.refKind).toBe("edit_final");
    expect(payload.targetMessageId).toBe("M-1");
    expect(payload.text).toContain("Done");
  });

  it("finalize when nothing was sent yet emits a fresh send_final_new row", async () => {
    h = await setupHarness();
    h.renderer.begin({
      jobId: JOB_ID,
      workspaceId: WS_ID,
      threadId: THREAD,
      requestedBy: OWNER,
      requestedByMention: `<@${OWNER}>`,
      triggerMessageId: null,
      lane: "mutate",
    });
    await h.renderer.finalize(JOB_ID, { status: "failed", exitCode: 1 });
    const outbox = createOutboxRepo(h.db);
    const finals = outbox.listPending(10).filter((r) => r.kind === "final");
    expect(finals).toHaveLength(1);
    assert.ok(finals[0]);
    const payload = JSON.parse(finals[0].payloadJson) as {
      refKind: string;
    };
    expect(payload.refKind).toBe("send_final_new");
  });
});

describe("ReplyRenderer — coalescing and continuation", () => {
  let h: Harness;
  afterEach(async () => {
    await h.cleanup();
  });

  it("coalesces deltas within the minInterval window into one edit", async () => {
    // Long minInterval blocks immediate flush; only the explicit flushNow
    // emits an edit. Both deltas land in the same row.
    h = await setupHarness({ minIntervalMs: 10_000, maxBufferMs: 10_000 });
    h.renderer.begin({
      jobId: JOB_ID,
      workspaceId: WS_ID,
      threadId: THREAD,
      requestedBy: OWNER,
      requestedByMention: `<@${OWNER}>`,
      triggerMessageId: null,
      lane: "mutate",
    });
    const outbox = createOutboxRepo(h.db);
    const initial = outbox.listPending(10)[0];
    assert.ok(initial);
    h.outboxService.markSent(initial.id, { discordMessageId: "M-1" });
    // Pretend a previous edit just happened so the "immediate flush"
    // pathway sees lastEditAt fresh and stays in coalesce mode.
    const stateSeed = h.renderer.getState(JOB_ID);
    if (stateSeed === null) throw new Error("state missing after begin");
    stateSeed.lastEditAt = Date.now();
    h.renderer.appendTextDelta(JOB_ID, "hello ");
    h.renderer.appendTextDelta(JOB_ID, "world");
    await h.renderer.flushNow(JOB_ID);

    const edits = outbox.listPending(10).filter((r) => r.kind === "continuation");
    expect(edits).toHaveLength(1);
    assert.ok(edits[0]);
    const payload = JSON.parse(edits[0].payloadJson) as {
      refKind: string;
      targetMessageId: string;
      text: string;
    };
    expect(payload.refKind).toBe("edit_in_progress");
    expect(payload.targetMessageId).toBe("M-1");
    expect(payload.text).toContain("hello world");
  });

  it("splits to a continuation message when threshold is hit", async () => {
    h = await setupHarness({
      minIntervalMs: 10_000,
      maxBufferMs: 50,
      continuationThreshold: 200,
    });
    h.renderer.begin({
      jobId: JOB_ID,
      workspaceId: WS_ID,
      threadId: THREAD,
      requestedBy: OWNER,
      requestedByMention: `<@${OWNER}>`,
      triggerMessageId: null,
      lane: "mutate",
    });
    const outbox = createOutboxRepo(h.db);
    const initial = outbox.listPending(10)[0];
    assert.ok(initial);
    h.outboxService.markSent(initial.id, { discordMessageId: "M-1" });
    h.renderer.appendTextDelta(JOB_ID, "x ".repeat(200));
    await h.renderer.flushNow(JOB_ID);

    const rows = outbox.listPending(10).filter((r) => r.kind === "continuation");
    const refKinds = rows.map((r) => (JSON.parse(r.payloadJson) as { refKind: string }).refKind);
    expect(refKinds).toContain("edit_finalize_primary");
    expect(refKinds).toContain("send_continuation");
  });
});

describe("ReplyRenderer — edit failure fallback", () => {
  let h: Harness;
  afterEach(async () => {
    await h.cleanup();
  });

  it("notifyEditFailed enqueues a new continuation row", async () => {
    h = await setupHarness();
    h.renderer.begin({
      jobId: JOB_ID,
      workspaceId: WS_ID,
      threadId: THREAD,
      requestedBy: OWNER,
      requestedByMention: `<@${OWNER}>`,
      triggerMessageId: null,
      lane: "mutate",
    });
    const outbox = createOutboxRepo(h.db);
    const initial = outbox.listPending(10)[0];
    assert.ok(initial);
    h.outboxService.markSent(initial.id, { discordMessageId: "M-1" });
    h.renderer.notifyEditFailed(JOB_ID, "edit_too_old");
    const rows = outbox.listPending(10);
    const fallback = rows.find((r) => {
      const p = JSON.parse(r.payloadJson) as { refKind: string };
      return p.refKind === "send_continuation_after_edit_failure";
    });
    expect(fallback).toBeDefined();
  });
});

describe("OutboxService — markSent persists discord_message_id", () => {
  let h: Harness;
  afterEach(async () => {
    await h.cleanup();
  });

  it("writes discord_message_id into the outbox row and status=sent", async () => {
    h = await setupHarness();
    const r = h.outboxService.enqueue({
      threadId: THREAD,
      kind: "system_notice",
      payload: { text: "x" },
    });
    h.outboxService.markSent(r.id, { discordMessageId: "M-9" });
    const row = createOutboxRepo(h.db).getById(r.id);
    expect(row?.status).toBe("sent");
    expect(row?.discordMessageId).toBe("M-9");
    expect(row?.sentAt).not.toBeNull();
  });

  it("markFailed bumps attempts, stays pending until retryLimit, then turns terminal", async () => {
    h = await setupHarness();
    const r = h.outboxService.enqueue({
      threadId: THREAD,
      kind: "system_notice",
      payload: {},
    });
    const a1 = h.outboxService.markFailed(r.id, "boom");
    expect(a1.terminal).toBe(false);
    const a2 = h.outboxService.markFailed(r.id, "boom");
    expect(a2.terminal).toBe(false);
    const a3 = h.outboxService.markFailed(r.id, "boom");
    expect(a3.terminal).toBe(true);
    const row = createOutboxRepo(h.db).getById(r.id);
    expect(row?.status).toBe("failed");
  });

  it("findPending excludes sent rows", async () => {
    h = await setupHarness();
    const r1 = h.outboxService.enqueue({
      threadId: THREAD,
      kind: "system_notice",
      payload: {},
    });
    const r2 = h.outboxService.enqueue({
      threadId: THREAD,
      kind: "system_notice",
      payload: {},
    });
    h.outboxService.markSent(r1.id, { discordMessageId: "M-1" });
    const pending = h.outboxService.findPending();
    expect(pending.map((r) => r.id)).toEqual([r2.id]);
  });

  it("cancel turns the row to status=cancelled", async () => {
    h = await setupHarness();
    const r = h.outboxService.enqueue({
      threadId: THREAD,
      kind: "system_notice",
      payload: {},
    });
    h.outboxService.cancel(r.id, "no_longer_needed");
    const row = createOutboxRepo(h.db).getById(r.id);
    expect(row?.status).toBe("cancelled");
  });
});
