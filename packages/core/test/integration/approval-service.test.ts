import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "@pi-via-discord/config";
import { createProtectedBranchChecker } from "@pi-via-discord/git";
import { createMetricsRegistry, createNoopLogger } from "@pi-via-discord/observability";
import {
  type AuditContext,
  type Database,
  MIGRATIONS_DIR,
  createApprovalRepo,
  createJobRepo,
  createOutboxRepo,
  createProjectRepo,
  createWorkspaceRepo,
  openDatabase,
  runMigrations,
} from "@pi-via-discord/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ApprovalService,
  builtinRiskRules,
  createApprovalService,
  createRiskClassifier,
} from "../../src/approval/index.js";
import type { AuthorizationResult, PairingService } from "../../src/pairing/index.js";

const GUILD = "555555555555555555";
const CHANNEL = "777777777777777777";
const THREAD = "888888888888888888";
const PROJECT_ID = "01HPROJECTAAAAAAAAAAAAAAAA";
const WS_ID = "01HWSAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "999999999999999999";
const OTHER = "888888888888888887";

const TEST_AUDIT: AuditContext = { source: "test", actor: "test:approval" };

function makeConfig(over: { timeouts?: Partial<Config["approval"]["timeouts"]> } = {}): Config {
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
        ...over.timeouts,
      },
      reminderIntervalMs: 30 * 60_000,
    },
  };
}

interface Harness {
  db: Database;
  dir: string;
  service: ApprovalService;
  config: Config;
  cleanup: () => Promise<void>;
}

async function setupHarness(
  opts: {
    role?: "owner" | "contributor" | "viewer" | null;
    protectedPolicy?: "block" | "block_with_override";
    timeouts?: Partial<Config["approval"]["timeouts"]>;
  } = {},
): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-app-"));
  const dbPath = path.join(dir, "test.sqlite");
  const db = await openDatabase({ path: dbPath });
  await runMigrations({
    db,
    migrationsDir: MIGRATIONS_DIR,
    backupBeforeApply: false,
  });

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

  const workspaces = createWorkspaceRepo(db);
  workspaces.insertCreating({
    id: WS_ID,
    projectId: PROJECT_ID,
    threadId: THREAD,
    threadName: "t",
    branchName: "discord/888-x",
    worktreePath: "C:\\worktree",
    baseBranch: "main",
    origin: "task_start",
    createdBy: OWNER,
  });
  db.withAuditContext(TEST_AUDIT, () => workspaces.transitionToActive(WS_ID));

  const role: "owner" | "contributor" | "viewer" | null =
    opts.role !== undefined ? opts.role : "owner";

  const cfgOver: { timeouts?: Partial<Config["approval"]["timeouts"]> } = {};
  if (opts.timeouts !== undefined) cfgOver.timeouts = opts.timeouts;
  const config = makeConfig(cfgOver);

  const pairing: PairingService = {
    isPaired: () => true,
    authorize: (userId: string): AuthorizationResult => {
      if (role === null) {
        return {
          authorized: false,
          role: null,
          reason: "not_owner_not_collab",
        };
      }
      // Only OWNER constant is treated as owner; OTHER is treated as
      // contributor for these tests (so requireApprovalForDirectCommand
      // succeeds at the authz gate, but cannot click approval buttons).
      const effectiveRole = userId === OWNER ? role : "contributor";
      return { authorized: true, role: effectiveRole };
    },
  } as unknown as PairingService;

  const protectedBranch = createProtectedBranchChecker({
    protectedBranches: config.git.protectedBranches,
    policy: opts.protectedPolicy ?? config.git.protectedBranchPolicy,
  });

  const service = createApprovalService({
    db,
    config,
    logger: createNoopLogger(),
    metrics: createMetricsRegistry(),
    pairing,
    riskClassifier: createRiskClassifier({
      rules: builtinRiskRules,
      logger: createNoopLogger(),
    }),
    protectedBranch,
    resolveGuildForWorkspace: () => GUILD,
  });

  return {
    db,
    dir,
    service,
    config,
    async cleanup() {
      db.close();
      await sleep(50);
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

describe("ApprovalService — low risk auto-approve", () => {
  let h: Harness;
  afterEach(async () => {
    await h.cleanup();
  });

  it("git.commit on a feature branch auto-approves without writing a row", async () => {
    h = await setupHarness();
    const approvals = createApprovalRepo(h.db);
    const before = approvals.listPending().length;
    const r = await h.service.requireApprovalForDirectCommand({
      workspaceId: WS_ID,
      jobId: null,
      action: "git.commit",
      normalizedArgs: { message: "fix" },
      targetRef: "feature/x",
      requestedBy: OWNER,
    });
    expect(r.status).toBe("approved");
    expect(r.decidedBy).toBe("system:auto");
    expect(approvals.listPending().length).toBe(before);
  });
});

describe("ApprovalService — protected branch fail-closed", () => {
  let h: Harness;
  afterEach(async () => {
    await h.cleanup();
  });

  it("rejects git.push to protected branch under policy=block", async () => {
    h = await setupHarness({ protectedPolicy: "block" });
    const r = await h.service.requireApprovalForDirectCommand({
      workspaceId: WS_ID,
      jobId: null,
      action: "git.push",
      normalizedArgs: {},
      targetRef: "main",
      requestedBy: OWNER,
    });
    expect(r.status).toBe("denied");
    expect(r.reason).toBe("protected_branch_blocked");
  });

  it("rejects git.force_push to protected branch under policy=block", async () => {
    h = await setupHarness({ protectedPolicy: "block" });
    const r = await h.service.requireApprovalForDirectCommand({
      workspaceId: WS_ID,
      jobId: null,
      action: "git.force_push",
      normalizedArgs: {},
      targetRef: "main",
      requestedBy: OWNER,
    });
    expect(r.status).toBe("denied");
    expect(r.reason).toBe("protected_branch_blocked");
  });
});

describe("ApprovalService — button interaction rejections", () => {
  let h: Harness;
  afterEach(async () => {
    await h.cleanup();
  });

  async function startPendingApproval(): Promise<{
    approvalId: string;
    nonce: string;
    decisionPromise: ReturnType<ApprovalService["requireApprovalForDirectCommand"]>;
  }> {
    const decisionPromise = h.service.requireApprovalForDirectCommand({
      workspaceId: WS_ID,
      jobId: null,
      action: "git.push",
      normalizedArgs: {},
      targetRef: "feature/x",
      requestedBy: OWNER,
    });
    // Let the approval row land in the DB before we read it.
    await sleep(50);
    const approvals = createApprovalRepo(h.db);
    const pending = approvals.listPending();
    if (pending.length !== 1) {
      throw new Error(`expected 1 pending approval, got ${pending.length}`);
    }
    const row = pending[0];
    assert.ok(row);
    return { approvalId: row.id, nonce: row.nonce, decisionPromise };
  }

  it("rejects an invalid customId shape", async () => {
    h = await setupHarness();
    const r = await h.service.handleButtonInteraction({
      customId: "garbage",
      clickedBy: OWNER,
      messageId: "m1",
    });
    expect(r.ok).toBe(false);
  });

  it("rejects an unknown approvalId", async () => {
    h = await setupHarness();
    const r = await h.service.handleButtonInteraction({
      customId: "approval:unknown-id:nonce-value-1234567890abcdef:approve",
      clickedBy: OWNER,
      messageId: "m1",
    });
    expect(r.ok).toBe(false);
    expect(r.replyText).toContain("not found");
  });

  it("rejects a stale nonce (button replay or different message)", async () => {
    h = await setupHarness();
    const { approvalId, decisionPromise } = await startPendingApproval();
    const r = await h.service.handleButtonInteraction({
      customId: `approval:${approvalId}:0000000000000000000000000000ffff:approve`,
      clickedBy: OWNER,
      messageId: "m1",
    });
    expect(r.ok).toBe(false);
    expect(r.replyText).toContain("nonce");
    // Approval still pending — wrap up.
    await h.service.handleButtonInteraction({
      customId: `approval:${approvalId}:${await startPendingApprovalNonceFromDb(h.db, approvalId)}:deny`,
      clickedBy: OWNER,
      messageId: "m1",
    });
    await decisionPromise;
  });

  it("rejects a wrong user (non-owner)", async () => {
    h = await setupHarness();
    const { approvalId, nonce, decisionPromise } = await startPendingApproval();
    const r = await h.service.handleButtonInteraction({
      customId: `approval:${approvalId}:${nonce}:approve`,
      clickedBy: OTHER,
      messageId: "m1",
    });
    expect(r.ok).toBe(false);
    expect(r.replyText).toContain("owner");
    // Clean up by having the owner deny.
    await h.service.handleButtonInteraction({
      customId: `approval:${approvalId}:${nonce}:deny`,
      clickedBy: OWNER,
      messageId: "m1",
    });
    await decisionPromise;
  });

  it("rejects a replay (already decided)", async () => {
    h = await setupHarness();
    const { approvalId, nonce, decisionPromise } = await startPendingApproval();
    const first = await h.service.handleButtonInteraction({
      customId: `approval:${approvalId}:${nonce}:approve`,
      clickedBy: OWNER,
      messageId: "m1",
    });
    expect(first.ok).toBe(true);
    const second = await h.service.handleButtonInteraction({
      customId: `approval:${approvalId}:${nonce}:approve`,
      clickedBy: OWNER,
      messageId: "m1",
    });
    expect(second.ok).toBe(false);
    expect(second.replyText).toContain("approved");
    await decisionPromise;
  });

  it("expires after timeoutMs and the waiter resolves with status='expired'", async () => {
    // git.push on a non-protected branch classifies as `medium`, so we need
    // a short medium timeout to drive an expiration within test budget.
    h = await setupHarness({ timeouts: { medium: 200 } });
    const decisionPromise = h.service.requireApprovalForDirectCommand({
      workspaceId: WS_ID,
      jobId: null,
      action: "git.push",
      normalizedArgs: {},
      targetRef: "feature/x",
      requestedBy: OWNER,
    });
    const r = await decisionPromise;
    expect(r.status).toBe("expired");
    expect(r.reason).toBe("timeout");
  });

  it("approves cleanly and resolves the waiter", async () => {
    h = await setupHarness();
    const { approvalId, nonce, decisionPromise } = await startPendingApproval();
    await h.service.handleButtonInteraction({
      customId: `approval:${approvalId}:${nonce}:approve`,
      clickedBy: OWNER,
      messageId: "m1",
    });
    const decision = await decisionPromise;
    expect(decision.status).toBe("approved");
    expect(decision.decidedBy).toBe(OWNER);
  });
});

describe("ApprovalService — external change gate", () => {
  let h: Harness;
  afterEach(async () => {
    await h.cleanup();
  });

  it("returns true when user clicks proceed", async () => {
    h = await setupHarness();
    const jobs = createJobRepo(h.db);
    const job = jobs.insert({
      workspaceId: WS_ID,
      requestedBy: OWNER,
      command: "instruction",
      logPath: "/tmp/job.log",
    });
    const decisionPromise = h.service.confirmExternalChanges({
      workspaceId: WS_ID,
      jobId: job.id,
      details: { modifiedFiles: 3 },
    });
    await sleep(50);
    const approvals = createApprovalRepo(h.db);
    const pending = approvals.listPending();
    expect(pending).toHaveLength(1);
    const row = pending[0];
    assert.ok(row);
    expect(row.action).toBe("external_change");
    const r = await h.service.handleButtonInteraction({
      customId: `external_change:${row.id}:${row.nonce}:proceed`,
      clickedBy: OWNER,
      messageId: "m1",
    });
    expect(r.ok).toBe(true);
    const proceed = await decisionPromise;
    expect(proceed).toBe(true);
  });

  it("returns false when user clicks abort", async () => {
    h = await setupHarness();
    const jobs = createJobRepo(h.db);
    const job = jobs.insert({
      workspaceId: WS_ID,
      requestedBy: OWNER,
      command: "instruction",
      logPath: "/tmp/job.log",
    });
    const decisionPromise = h.service.confirmExternalChanges({
      workspaceId: WS_ID,
      jobId: job.id,
      details: {},
    });
    await sleep(50);
    const approvals = createApprovalRepo(h.db);
    const row = approvals.listPending()[0];
    assert.ok(row);
    await h.service.handleButtonInteraction({
      customId: `external_change:${row.id}:${row.nonce}:abort`,
      clickedBy: OWNER,
      messageId: "m1",
    });
    const proceed = await decisionPromise;
    expect(proceed).toBe(false);
  });

  it("enqueues an outbox row with the external_change template", async () => {
    h = await setupHarness();
    const jobs = createJobRepo(h.db);
    const job = jobs.insert({
      workspaceId: WS_ID,
      requestedBy: OWNER,
      command: "instruction",
      logPath: "/tmp/job.log",
    });
    void h.service.confirmExternalChanges({
      workspaceId: WS_ID,
      jobId: job.id,
      details: {},
    });
    await sleep(50);
    const outbox = createOutboxRepo(h.db);
    const pending = outbox.listPending(10);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.kind).toBe("approval");
    const payload = JSON.parse(pending[0]?.payloadJson ?? "{}") as {
      templateId: string;
    };
    expect(payload.templateId).toBe("approval.external_change");
  });
});

describe("ApprovalService — grants", () => {
  let h: Harness;
  afterEach(async () => {
    await h.cleanup();
  });

  it("action_only grant short-circuits the next approval", async () => {
    h = await setupHarness();
    h.service.grantTimeScoped({
      workspaceId: WS_ID,
      action: "git.push",
      scope: "action_only",
      grantedBy: OWNER,
      durationMs: 60_000,
    });
    const r = await h.service.requireApprovalForDirectCommand({
      workspaceId: WS_ID,
      jobId: null,
      action: "git.push",
      normalizedArgs: {},
      targetRef: "feature/x",
      requestedBy: OWNER,
    });
    expect(r.status).toBe("approved");
    expect(r.decidedBy).toMatch(/^grant:/);
  });
});

describe("ApprovalService — handleExtensionUiRequest (M12 P4 / DV-003 trigger)", () => {
  let h: Awaited<ReturnType<typeof setupHarness>>;

  beforeEach(async () => {
    h = await setupHarness();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it("low-risk action auto-approves via JSON-fallback meta parse", async () => {
    // git.commit is mapped to "low" in classifyDirectAction → auto-approved,
    // no DB row written → FK constraint never tested.
    const meta = {
      tool: "bash",
      action: "git.commit",
      args: { command: "git commit -m 'hi'" },
      workspaceId: WS_ID,
      jobId: "job-1",
      requestedBy: OWNER,
    };
    const r = await h.service.handleExtensionUiRequest({
      jobId: "job-1",
      workspaceId: WS_ID,
      requestedBy: OWNER,
      request: {
        type: "extension_ui_request",
        id: "req-1",
        method: "confirm",
        message: JSON.stringify(meta),
      },
    });
    expect(r.type).toBe("extension_ui_response");
    expect(r.confirmed).toBe(true);
    expect(r.value).toBeUndefined();
  });

  it("safe-deny when neither meta nor message body provides usable shape", async () => {
    const r = await h.service.handleExtensionUiRequest({
      jobId: "job-1",
      workspaceId: WS_ID,
      requestedBy: OWNER,
      request: {
        type: "extension_ui_request",
        id: "req-2",
        method: "confirm",
        // No meta, no JSON message — adhoc confirm path.
      },
    });
    expect(r.confirmed).toBe(false);
    expect(r.value).toBeUndefined();
    expect(r.error?.message).toMatch(/policy extension metadata/);
  });

  it("derives action from bash command containing 'git push --force'", async () => {
    // Seed a job row so the approvals.job_id FK passes.
    const jobs = createJobRepo(h.db);
    const job = jobs.insert({
      workspaceId: WS_ID,
      requestedBy: OWNER,
      command: "instruction",
      logPath: "/tmp/job.log",
    });
    const meta = {
      tool: "bash",
      args: { command: "git push --force origin main" },
      workspaceId: WS_ID,
      jobId: job.id,
      requestedBy: OWNER,
    };
    const handlerPromise = h.service.handleExtensionUiRequest({
      jobId: job.id,
      workspaceId: WS_ID,
      requestedBy: OWNER,
      request: {
        type: "extension_ui_request",
        id: "req-3",
        method: "confirm",
        message: JSON.stringify(meta),
      },
    });
    await sleep(50);
    const pending = createApprovalRepo(h.db).listPending(WS_ID);
    expect(pending.length).toBeGreaterThan(0);
    expect(pending[0]?.action).toBe("git.force_push");
    expect(pending[0]?.risk).toBe("critical");
    const row = pending[0];
    if (!row) throw new Error("expected at least one pending approval");
    await h.service.handleButtonInteraction({
      customId: `approval:${row.id}:${row.nonce}:deny`,
      clickedBy: OWNER,
      messageId: "msg-1",
    });
    const result = await handlerPromise;
    expect(result.confirmed).toBe(false);
    expect(result.value).toBeUndefined();
  });
});

async function startPendingApprovalNonceFromDb(db: Database, approvalId: string): Promise<string> {
  return createApprovalRepo(db).getById(approvalId)?.nonce ?? "";
}
