import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "@pi-via-discord/config";
import { createMetricsRegistry, createNoopLogger } from "@pi-via-discord/observability";
import { type PlatformAdapter, getPlatformAdapter } from "@pi-via-discord/platform";
import {
  type AuditContext,
  type Database,
  MIGRATIONS_DIR,
  createApprovalRepo,
  createInboxRepo,
  createJobRepo,
  createOutboxRepo,
  createProjectRepo,
  createSettingsRepo,
  createWorkspaceRepo,
  openDatabase,
  runMigrations,
} from "@pi-via-discord/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type DiscordRecoveryPort,
  type PendingDm,
  recoverAndStart,
  recoveryStages,
} from "../../src/recovery/index.js";

const TEST_AUDIT: AuditContext = { source: "test", actor: "test:recovery" };
const PROJECT_ID = "01HRECPROJECTAAAAAAAAAAAAA";
const WS_ID = "01HRECWORKSPCAAAAAAAAAAAAA";
const OWNER = "999999999999999999";
const GUILD = "555555555555555555";
const CHANNEL = "777777777777777777";
const THREAD = "888888888888888888";

function makeConfig(home: string): Config {
  return {
    discord: {
      token: "t",
      applicationId: "111111111111111111",
      messageContentMode: "required",
    },
    pi: {},
    paths: { home },
    pairing: {
      autoEnrollFirstGuild: false,
      allowDmCode: true,
      dmCodeTtlMs: 300_000,
    },
    platform: { mode: "windows-native" },
    security: { bannedRepoPathPrefixes: [] },
    git: {
      protectedBranches: ["main"],
      protectedBranchPolicy: "block_with_override",
      commitAuthor: "user",
      botIdentity: { name: "b", email: "b@x" },
      discordUserMapping: {},
      commitTrailer: { enabled: false },
      autoInitSubmodules: false,
    },
    storage: { dbPath: path.join(home, "test.sqlite") },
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
        minIntervalMs: 50,
        maxBufferMs: 100,
        continuationThreshold: 1900,
        finalFlushAlways: true,
      },
      showThinking: false,
    },
    outbox: {
      maxRetries: 3,
      pollIntervalMs: 500,
    },
  };
}

interface FakeDiscord extends DiscordRecoveryPort {
  readonly started: () => boolean;
  readonly registerCalls: () => number;
  readonly sendOwnerDmsLog: () => readonly PendingDm[][];
  readonly sendOwnerDmNowLog: () => readonly PendingDm[];
}

function fakeDiscord(opts: { applicationId?: string | null } = {}): FakeDiscord {
  let started = false;
  let registerCalls = 0;
  const dmsLog: PendingDm[][] = [];
  const nowLog: PendingDm[] = [];
  return {
    async start() {
      started = true;
    },
    get applicationId() {
      return opts.applicationId ?? "111111111111111111";
    },
    async registerSlashCommandsIfChanged() {
      registerCalls += 1;
      return { registered: true, changed: false, commandCount: 0 };
    },
    async sendOwnerDms(dms) {
      dmsLog.push([...dms]);
    },
    async sendOwnerDmNow(dm) {
      nowLog.push(dm);
    },
    started: () => started,
    registerCalls: () => registerCalls,
    sendOwnerDmsLog: () => dmsLog,
    sendOwnerDmNowLog: () => nowLog,
  };
}

interface Harness {
  dir: string;
  config: Config;
  platform: PlatformAdapter;
  cleanup: () => Promise<void>;
}

async function setupHarness(): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-recv-"));
  const config = makeConfig(dir);
  const platform = getPlatformAdapter();
  return {
    dir,
    config,
    platform,
    async cleanup() {
      await sleep(50);
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

describe("recoverAndStart — full sequence on a clean DB", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setupHarness();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it("reaches schedule_thread_catchup with ready=false (pairing wait mode)", async () => {
    const { result, ctx } = await recoverAndStart({
      config: h.config,
      logger: createNoopLogger(),
      platform: h.platform,
      discord: fakeDiscord(),
    });
    expect(result.reachedStage).toBe("schedule_thread_catchup");
    expect(result.ready).toBe(false);
    expect(ctx.services.db).toBeDefined();
    expect(ctx.services.settings).toBeDefined();
  });

  it("verify_pairing auto-pairs when config.pairing.ownerUserId is set", async () => {
    const cfg: Config = {
      ...h.config,
      pairing: { ...h.config.pairing, ownerUserId: OWNER },
    };
    const { result, ctx } = await recoverAndStart({
      config: cfg,
      logger: createNoopLogger(),
      platform: h.platform,
      discord: fakeDiscord(),
    });
    expect(result.ready).toBe(true);
    const dms = ctx.pendingOwnerDms;
    expect(dms).toEqual([]); // flushed by ready_handshake
  });

  it("a second run produces the same terminal state (idempotency)", async () => {
    const first = await recoverAndStart({
      config: h.config,
      logger: createNoopLogger(),
      platform: h.platform,
      discord: fakeDiscord(),
    });
    first.ctx.services.db?.close();
    const second = await recoverAndStart({
      config: h.config,
      logger: createNoopLogger(),
      platform: h.platform,
      discord: fakeDiscord(),
    });
    expect(second.result.reachedStage).toBe(first.result.reachedStage);
    expect(second.result.ready).toBe(first.result.ready);
    second.ctx.services.db?.close();
  });
});

describe("stages — direct invocation + idempotency", () => {
  let h: Harness;
  let db: Database;

  beforeEach(async () => {
    h = await setupHarness();
    const dbPath = h.config.storage.dbPath;
    if (!dbPath) throw new Error("test harness must set storage.dbPath");
    db = await openDatabase({ path: dbPath });
    await runMigrations({
      db,
      migrationsDir: MIGRATIONS_DIR,
      backupBeforeApply: false,
    });
  });
  afterEach(async () => {
    db.close();
    await h.cleanup();
  });

  function ctxWithDb() {
    return {
      startTs: Date.now(),
      services: {
        config: h.config,
        platform: h.platform,
        logger: createNoopLogger(),
        metrics: createMetricsRegistry(),
        redactor: { byCategory: new Map(), patterns: [] },
        db,
        settings: createSettingsRepo(db),
      },
      pendingOwnerDms: [] as PendingDm[],
      pendingThreadCatchup: [] as Array<{
        workspaceId: string;
        threadId: string;
        lastSeenSnowflake: string;
      }>,
    };
  }

  it("cleanup_creating_workspaces finalizes a stale creating row to failed_create", async () => {
    const workspaces = createWorkspaceRepo(db);
    createProjectRepo(db).insert({
      id: PROJECT_ID,
      guildId: GUILD,
      channelId: CHANNEL,
      name: "p",
      type: "text",
      repoPath: "C:\\repo",
      originUrl: null,
      canonicalRemote: "origin",
      mainBranch: "main",
      runtimeMode: "windows-native",
    });
    workspaces.insertCreating({
      id: WS_ID,
      projectId: PROJECT_ID,
      threadId: THREAD,
      threadName: "t",
      branchName: "discord/888-x",
      worktreePath: "",
      baseBranch: "main",
      origin: "task_start",
      createdBy: OWNER,
    });

    const ctx = ctxWithDb();
    await recoveryStages.cleanupCreatingWorkspacesStage(ctx as never);
    expect(workspaces.getById(WS_ID)?.status).toBe("failed_create");
    expect(ctx.pendingOwnerDms.length).toBe(1);

    // Second run: row is no longer 'creating' → no-op, no new DM.
    const ctx2 = ctxWithDb();
    await recoveryStages.cleanupCreatingWorkspacesStage(ctx2 as never);
    expect(workspaces.getById(WS_ID)?.status).toBe("failed_create");
    expect(ctx2.pendingOwnerDms.length).toBe(0);
  });

  it("finalize_unfinished_jobs transitions unfinished jobs to failed once", async () => {
    const projects = createProjectRepo(db);
    const workspaces = createWorkspaceRepo(db);
    const jobs = createJobRepo(db);
    projects.insert({
      id: PROJECT_ID,
      guildId: GUILD,
      channelId: CHANNEL,
      name: "p",
      type: "text",
      repoPath: "C:\\repo",
      originUrl: null,
      canonicalRemote: "origin",
      mainBranch: "main",
      runtimeMode: "windows-native",
    });
    workspaces.insertCreating({
      id: WS_ID,
      projectId: PROJECT_ID,
      threadId: THREAD,
      threadName: "t",
      branchName: "discord/888-x",
      worktreePath: "",
      baseBranch: "main",
      origin: "task_start",
      createdBy: OWNER,
    });
    db.withAuditContext(TEST_AUDIT, () => workspaces.transitionToActive(WS_ID));
    const j1 = jobs.insert({
      workspaceId: WS_ID,
      requestedBy: OWNER,
      command: "x",
      logPath: "/tmp/j1.log",
    });
    jobs.transitionToRunning(j1.id);

    const ctx = ctxWithDb();
    await recoveryStages.finalizeUnfinishedJobsStage(ctx as never);
    expect(jobs.getById(j1.id)?.status).toBe("failed");

    // Second run: already failed → no-op.
    await recoveryStages.finalizeUnfinishedJobsStage(ctx as never);
    expect(jobs.getById(j1.id)?.status).toBe("failed");
    expect(jobs.getById(j1.id)?.terminationReason).toBe("parent_exit");
  });

  it("drain_inbox_unacked surfaces a count DM only when unacked rows exist", async () => {
    const inbox = createInboxRepo(db);
    inbox.insertIfAbsent({
      discordMessageId: "00000000000000000001",
      threadId: THREAD,
      workspaceId: null,
      authorId: OWNER,
      content: "x",
      lane: "ambiguous",
    });
    const ctx = ctxWithDb();
    await recoveryStages.drainInboxUnackedStage(ctx as never);
    expect(ctx.pendingOwnerDms).toHaveLength(1);
    expect(ctx.pendingOwnerDms[0]?.templateId).toBe("recovery.unacked_inbox");

    // Second run on the same state: still produces a DM (idempotent —
    // the recovery flow runs once per startup). Inbox processor handles
    // the actual drain at runtime.
    const ctx2 = ctxWithDb();
    await recoveryStages.drainInboxUnackedStage(ctx2 as never);
    expect(ctx2.pendingOwnerDms).toHaveLength(1);
  });

  it("prepare_outbox_pending is a no-op for the DB but logs/metrics the count", async () => {
    const outbox = createOutboxRepo(db);
    outbox.enqueue({
      threadId: THREAD,
      kind: "system_notice",
      payload: { ping: 1 },
    });
    const ctx = ctxWithDb();
    await recoveryStages.prepareOutboxPendingStage(ctx as never);
    const pending = outbox.listPending(10);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.status).toBe("pending");

    // Second run: state unchanged.
    await recoveryStages.prepareOutboxPendingStage(ctx as never);
    expect(outbox.listPending(10)).toHaveLength(1);
  });

  it("restore_pending_approvals closes orphan-job approvals and re-queues live ones", async () => {
    const projects = createProjectRepo(db);
    const workspaces = createWorkspaceRepo(db);
    const jobs = createJobRepo(db);
    const approvals = createApprovalRepo(db);
    const outbox = createOutboxRepo(db);
    projects.insert({
      id: PROJECT_ID,
      guildId: GUILD,
      channelId: CHANNEL,
      name: "p",
      type: "text",
      repoPath: "C:\\repo",
      originUrl: null,
      canonicalRemote: "origin",
      mainBranch: "main",
      runtimeMode: "windows-native",
    });
    workspaces.insertCreating({
      id: WS_ID,
      projectId: PROJECT_ID,
      threadId: THREAD,
      threadName: "t",
      branchName: "discord/888-x",
      worktreePath: "",
      baseBranch: "main",
      origin: "task_start",
      createdBy: OWNER,
    });
    db.withAuditContext(TEST_AUDIT, () => workspaces.transitionToActive(WS_ID));

    const failedJob = jobs.insert({
      workspaceId: WS_ID,
      requestedBy: OWNER,
      command: "x",
      logPath: "/tmp/x.log",
    });
    jobs.transitionToRunning(failedJob.id);
    jobs.finishFailed(failedJob.id, 1, "test");
    approvals.insert({
      id: "01HAPPROVALSTALE000000000",
      jobId: failedJob.id,
      workspaceId: WS_ID,
      action: "git.push",
      risk: "medium",
      actionFingerprint: "stalefp",
      normalizedArgsJson: "{}",
      nonce: "stalenonce0000000000000000000000",
      timeoutAt: new Date(Date.now() + 60_000).toISOString(),
    });
    approvals.insert({
      id: "01HAPPROVALLIVE0000000000",
      jobId: null,
      workspaceId: WS_ID,
      action: "git.push",
      risk: "medium",
      actionFingerprint: "livefp",
      normalizedArgsJson: "{}",
      nonce: "livenonce00000000000000000000000",
      timeoutAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const ctx = ctxWithDb();
    await recoveryStages.restorePendingApprovalsStage(ctx as never);

    expect(approvals.getById("01HAPPROVALSTALE000000000")?.status).toBe("superseded");
    expect(approvals.getById("01HAPPROVALLIVE0000000000")?.status).toBe("pending");
    const out = outbox.listPending(10);
    const refresh = out.find((r) => r.refId === "01HAPPROVALLIVE0000000000");
    expect(refresh).toBeDefined();

    // Second run: stale already superseded, live still pending, outbox row
    // is upserted (same id, payload may be refreshed) — no duplicate row.
    await recoveryStages.restorePendingApprovalsStage(ctx as never);
    const outAfter = outbox.listPending(10);
    const refreshAfter = outAfter.filter((r) => r.refId === "01HAPPROVALLIVE0000000000");
    expect(refreshAfter).toHaveLength(1);
  });

  it("schedule_thread_catchup enqueues a catchup item per active workspace", async () => {
    const projects = createProjectRepo(db);
    const workspaces = createWorkspaceRepo(db);
    projects.insert({
      id: PROJECT_ID,
      guildId: GUILD,
      channelId: CHANNEL,
      name: "p",
      type: "text",
      repoPath: "C:\\repo",
      originUrl: null,
      canonicalRemote: "origin",
      mainBranch: "main",
      runtimeMode: "windows-native",
    });
    workspaces.insertCreating({
      id: WS_ID,
      projectId: PROJECT_ID,
      threadId: THREAD,
      threadName: "t",
      branchName: "discord/888-x",
      worktreePath: "",
      baseBranch: "main",
      origin: "task_start",
      createdBy: OWNER,
    });
    db.withAuditContext(TEST_AUDIT, () => workspaces.transitionToActive(WS_ID));

    const ctx = ctxWithDb();
    ctx.services.pairingReady = true;
    await recoveryStages.scheduleThreadCatchupStage(ctx as never);
    expect(ctx.pendingThreadCatchup).toHaveLength(1);
    expect(ctx.pendingThreadCatchup[0]?.workspaceId).toBe(WS_ID);
  });

  it("schedule_thread_catchup is no-op when pairing isn't ready", async () => {
    const ctx = ctxWithDb();
    ctx.services.pairingReady = false;
    await recoveryStages.scheduleThreadCatchupStage(ctx as never);
    expect(ctx.pendingThreadCatchup).toEqual([]);
  });
});
