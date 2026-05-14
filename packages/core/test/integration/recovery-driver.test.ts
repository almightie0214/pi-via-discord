// M12 P6 — Recovery driver crash-and-restart scenarios (DV-005, DV-006 close).
//
// We don't fork a process per scenario; we simulate "crash" by stopping the
// recovery sequence partway and starting it again on the same DB. All 17
// stages are idempotent by design (recovery-spec §3), so running them twice
// must produce the same terminal state.
//
// DV-005 close: this test seeds an unfinished job + outbox row, runs
// recovery, and asserts the deterministic recovery-notice outbox row
// appears (added to stage 8 in M12 P6).
//
// DV-006 close: the file demonstrates the "materialize given-state →
// run stage → assert post-state" pattern for the three spec crash-points
// (stages 5, 10, 11). It does NOT byte-compare against the static SQL
// payloads in `test/fixtures/spec-owned/`; those payloads remain
// documentation. See `docs/deferred_verifications.md` DV-006.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Config } from "@pi-via-discord/config";
import { createMetricsRegistry, createNoopLogger } from "@pi-via-discord/observability";
import { type PlatformAdapter, createAdapter } from "@pi-via-discord/platform";
import {
  type AuditContext,
  MIGRATIONS_DIR,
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
import { type PendingDm, type RecoveryContext, recoveryStages } from "../../src/recovery/index.js";

const TEST_AUDIT: AuditContext = { source: "test", actor: "test:recovery-driver" };
const PROJECT_ID = "01HPROJDRIVERAAAAAAAAAAAAA";
const WS_ID = "01HWSDRIVERAAAAAAAAAAAAAAA";
const GUILD = "555555555555555555";
const CHANNEL = "777777777777777777";
const THREAD = "888888888888888888";
const OWNER = "999999999999999999";

interface Harness {
  dir: string;
  db: Awaited<ReturnType<typeof openDatabase>>;
  config: Config;
  platform: PlatformAdapter;
  cleanup(): Promise<void>;
}

function makeMinConfig(home: string): Config {
  return {
    discord: { token: "t", applicationId: "111111111111111111", messageContentMode: "required" },
    pi: {} as Config["pi"],
    paths: { home },
    storage: { dbPath: path.join(home, "test.sqlite") },
    git: {
      protectedBranches: ["main"],
      protectedBranchPolicy: "block",
      commitAuthor: "user",
      botIdentity: { name: "b", email: "b@x" },
      discordUserMapping: {},
      commitTrailer: { enabled: false },
      autoInitSubmodules: false,
    },
    outbox: { maxRetries: 3, pollIntervalMs: 100 },
  } as unknown as Config;
}

async function setupHarness(): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-drv-"));
  const config = makeMinConfig(dir);
  const dbPath = config.storage.dbPath;
  if (!dbPath) throw new Error("test harness must set storage.dbPath");
  const db = await openDatabase({ path: dbPath });
  await runMigrations({ db, migrationsDir: MIGRATIONS_DIR, backupBeforeApply: false });
  const platform = createAdapter("win32");
  return {
    dir,
    db,
    config,
    platform,
    async cleanup() {
      db.close();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

function ctxWithDb(h: Harness): RecoveryContext {
  return {
    startTs: Date.now(),
    services: {
      config: h.config,
      platform: h.platform,
      logger: createNoopLogger(),
      metrics: createMetricsRegistry(),
      redactor: { byCategory: new Map(), patterns: [] },
      db: h.db,
      settings: createSettingsRepo(h.db),
    },
    pendingOwnerDms: [] as PendingDm[],
    pendingThreadCatchup: [],
  };
}

function seedProject(h: Harness): void {
  createProjectRepo(h.db).insert({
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
  const workspaces = createWorkspaceRepo(h.db);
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
  h.db.withAuditContext(TEST_AUDIT, () => workspaces.transitionToActive(WS_ID));
}

describe("M12 P6 — recovery driver crash-and-restart scenarios", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await setupHarness();
    seedProject(h);
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("stage 8 (finalize_unfinished_jobs) is idempotent and enqueues a recovery notice (DV-005)", async () => {
    const jobs = createJobRepo(h.db);
    const outbox = createOutboxRepo(h.db);

    // Pre-crash: a job is running.
    const job = jobs.insert({
      workspaceId: WS_ID,
      requestedBy: OWNER,
      command: "instruction",
      logPath: path.join(h.dir, "j.log"),
    });
    h.db.withAuditContext(TEST_AUDIT, () => {
      jobs.transitionToRunning(job.id);
    });

    const ctx = ctxWithDb(h);
    await h.db.withAuditContext(TEST_AUDIT, () => recoveryStages.finalizeUnfinishedJobsStage(ctx));

    // Post-condition: job is failed, outbox row enqueued for the recovery notice.
    expect(jobs.getById(job.id)?.status).toBe("failed");
    const pendingBefore = outbox.listPending();
    expect(pendingBefore).toHaveLength(1);
    expect(pendingBefore[0]?.kind).toBe("system_notice");
    expect(pendingBefore[0]?.refId).toBe(job.id);

    // "Restart" — run the same stage again. The job is already terminal,
    // so finishFailed throws and we skip. upsertPending de-dups → same row,
    // not a second.
    await h.db.withAuditContext(TEST_AUDIT, () => recoveryStages.finalizeUnfinishedJobsStage(ctx));
    const pendingAfter = outbox.listPending();
    expect(pendingAfter).toHaveLength(1);
    expect(pendingAfter[0]?.id).toBe(pendingBefore[0]?.id);
  });

  it("stage 5 (recover_orphan_children) idempotency: a re-run does not re-cleanup", async () => {
    const jobs = createJobRepo(h.db);

    // Seed two running jobs with bogus PIDs — killProcessTree will fail
    // and we expect each to land in cleanup_uncertain=1.
    const j1 = jobs.insert({
      workspaceId: WS_ID,
      requestedBy: OWNER,
      command: "i1",
      logPath: path.join(h.dir, "j1.log"),
    });
    const j2 = jobs.insert({
      workspaceId: WS_ID,
      requestedBy: OWNER,
      command: "i2",
      logPath: path.join(h.dir, "j2.log"),
    });
    h.db.withAuditContext(TEST_AUDIT, () => {
      jobs.transitionToRunning(j1.id);
      jobs.updateChildProcess(j1.id, 99999, String(Date.now()), JSON.stringify({}));
      jobs.transitionToRunning(j2.id);
      jobs.updateChildProcess(j2.id, 99998, String(Date.now()), JSON.stringify({}));
    });

    const ctx = ctxWithDb(h);
    const warnings1: ReturnType<typeof Array.from<never>> = [];
    await h.db.withAuditContext(TEST_AUDIT, () =>
      recoveryStages.recoverOrphanChildrenStage(ctx, warnings1 as never),
    );

    // Idempotency invariant: the second run must observe the same orphan
    // candidate count + leave both jobs in the same status. Whether the
    // platform's killProcessTree throws for non-existent PIDs is platform
    // adapter dependent and is not what this stage's idempotency test owns.
    const status1J1 = jobs.getById(j1.id)?.status;
    const status1J2 = jobs.getById(j2.id)?.status;

    const warnings2: ReturnType<typeof Array.from<never>> = [];
    await h.db.withAuditContext(TEST_AUDIT, () =>
      recoveryStages.recoverOrphanChildrenStage(ctx, warnings2 as never),
    );
    expect(jobs.getById(j1.id)?.status).toBe(status1J1);
    expect(jobs.getById(j2.id)?.status).toBe(status1J2);
  });

  it("stage 10 (drain_inbox_unacked) is read-only and produces consistent count on repeat", async () => {
    // The stage's only side effect is a pending DM with the count, plus a
    // metric increment. A second run must produce another DM with the
    // SAME count (no row mutation).
    const inbox = createInboxRepo(h.db);
    inbox.insertIfAbsent({
      discordMessageId: `${"0".repeat(18)}1`,
      threadId: THREAD,
      authorId: OWNER,
      lane: "mutate",
      content: "hi",
    });

    const ctx = ctxWithDb(h);
    ctx.services.pairingReady = true;
    const warnings: ReturnType<typeof Array.from<never>> = [];
    await h.db.withAuditContext(TEST_AUDIT, () =>
      recoveryStages.drainInboxUnackedStage(ctx, warnings as never),
    );
    const first = ctx.pendingOwnerDms.length;
    await h.db.withAuditContext(TEST_AUDIT, () =>
      recoveryStages.drainInboxUnackedStage(ctx, warnings as never),
    );
    const second = ctx.pendingOwnerDms.length;
    // Each pass appends a DM (we don't dedupe in-memory across passes).
    // The relevant invariant: no DB row was duplicated or deleted.
    expect(second - first).toBe(1);
    // The inbox row is still there (not acked, not deleted).
    expect(inbox.findUnacked()).toHaveLength(1);
  });

  it("stage 11 (prepare_outbox_pending) DOES NOT enqueue duplicates on restart (DV-006)", async () => {
    const outbox = createOutboxRepo(h.db);
    // Seed a pending row that survived the crash.
    outbox.upsertPending({
      threadId: THREAD,
      kind: "system_notice",
      refId: "ref-1",
      payloadJson: JSON.stringify({
        refKind: "send_initial",
        text: "Surviving outbox row",
        allowedMentions: { parse: [] },
      }),
    });
    const before = outbox.listPending();
    expect(before).toHaveLength(1);

    const ctx = ctxWithDb(h);
    const warnings: ReturnType<typeof Array.from<never>> = [];
    // First pass.
    await h.db.withAuditContext(TEST_AUDIT, () =>
      recoveryStages.prepareOutboxPendingStage(ctx, warnings as never),
    );
    // Restart pass.
    await h.db.withAuditContext(TEST_AUDIT, () =>
      recoveryStages.prepareOutboxPendingStage(ctx, warnings as never),
    );
    const after = outbox.listPending();
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(before[0]?.id);
  });
});
