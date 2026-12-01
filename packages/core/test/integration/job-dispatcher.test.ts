import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "@pi-via-discord/config";
import {
  type GitService,
  type WorktreeService,
  createCommitAuthorBuilder,
} from "@pi-via-discord/git";
import { createMetricsRegistry, createNoopLogger } from "@pi-via-discord/observability";
import type { ManagedChild, PlatformAdapter, ProcessHandle } from "@pi-via-discord/platform";
import {
  type AuditContext,
  type Database,
  MIGRATIONS_DIR,
  createJobEventRepo,
  createJobRepo,
  createProjectRepo,
  createWorkspaceRepo,
  openDatabase,
  runMigrations,
} from "@pi-via-discord/storage";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ChildExitInfo,
  type CreatePiRpcClientOptions,
  type PiRpcClient,
  type RpcEvent,
  type RpcExtensionUiResponse,
  createJobDispatcher,
} from "../../src/job-runtime/index.js";
import type { DebounceBatch } from "../../src/message-pipeline/index.js";

const GUILD = "555555555555555555";
const CHANNEL = "777777777777777777";
const THREAD = "888888888888888888";
const PROJECT_ID = "01HPROJECTAAAAAAAAAAAAAAAA";
const WS_ID = "01HWSAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "999999999999999999";
const TEST_AUDIT: AuditContext = { source: "test", actor: "test:job" };

interface FakeRpcClient extends PiRpcClient {
  emitReady(): void;
  emitEvent(event: RpcEvent): void;
  emitExit(info: ChildExitInfo): void;
  emitRpcError(err: Error): void;
}

function makeFakeClient(): FakeRpcClient {
  const ee = new EventEmitter();
  const fakeHandle: ProcessHandle = {
    pid: 12345,
    startTime: 1n,
    platformData: null,
  };
  let exitListener: ((info: ChildExitInfo) => void) | null = null;
  const client: FakeRpcClient = {
    processHandle: fakeHandle,
    pid: 12345,
    startTime: 1n,
    sessionId: null,
    readyPromise: Promise.resolve(),
    on(event: string, handler: (...args: unknown[]) => void) {
      if (event === "exit") exitListener = handler as (info: ChildExitInfo) => void;
      else ee.on(event, handler);
      return client;
    },
    off(event: string, handler: (...args: unknown[]) => void) {
      ee.off(event, handler);
      return client;
    },
    async call(command: string) {
      if (command === "prompt") return undefined;
      return undefined;
    },
    sendUiResponse(_: RpcExtensionUiResponse) {},
    closeStdin() {},
    isWriterClosed() {
      return false;
    },
    forceSyntheticExit(info: ChildExitInfo) {
      if (exitListener !== null) exitListener(info);
    },
    dispose() {
      ee.removeAllListeners();
    },
    emitReady() {},
    emitEvent(event: RpcEvent) {
      ee.emit("event", event);
    },
    emitExit(info: ChildExitInfo) {
      if (exitListener !== null) exitListener(info);
    },
    emitRpcError(err: Error) {
      ee.emit("rpc_error", err);
    },
  };
  return client;
}

function makeConfig(): Config {
  return {
    discord: {
      token: "t",
      applicationId: "111111111111111111",
      messageContentMode: "required",
    },
    pi: {
      command: "pi",
      allowNpxFallback: false,
      tools: [],
      extraExtensions: [],
      readyTimeoutMs: 5_000,
      providerEnvAllow: [],
    },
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
      protectedBranchPolicy: "block_with_override",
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
  };
}

function fakeGit(): GitService {
  const stub = {
    revParse: async () => "deadbeefcafe1234567890abcdef1234567890ab",
  };
  return stub as unknown as GitService;
}

function fakeWorktree(): WorktreeService {
  return {} as unknown as WorktreeService;
}

interface FakePlatform extends PlatformAdapter {
  readonly killCount: () => number;
}

function fakePlatform(): FakePlatform {
  let killed = 0;
  return {
    id: "win32",
    nodeVersion: "20",
    osRelease: "test",
    isWsl: false,
    async resolvePiBinary() {
      return {
        command: "pi",
        args: [],
        version: "0.0.0-fake",
        source: "path",
      };
    },
    buildChildEnv: ({ baseEnv, inject }) => ({ ...baseEnv, ...inject }),
    async killProcessTree() {
      killed += 1;
      return {
        attempted: 1,
        killed: 1,
        remaining: 0,
        durationMs: 0,
      };
    },
    async isProcessAlive() {
      return false;
    },
    async getProcessStartTime() {
      return null;
    },
    resolvePath(p: string) {
      return p;
    },
    normalizeRepoPath(p: string) {
      return p;
    },
    pathsEqual(a: string, b: string) {
      return a === b;
    },
    toPosixPath(p: string) {
      return p;
    },
    toLongPathIfNeeded(p: string) {
      return p;
    },
    async retryIO<T>(fn: () => Promise<T>) {
      return fn();
    },
    async isLongPathEnabled() {
      return true;
    },
    async spawnChild(): Promise<ManagedChild> {
      throw new Error("spawnChild should not be called via fake dispatcher");
    },
    killCount: () => killed,
  } as unknown as FakePlatform;
}

interface Harness {
  db: Database;
  dir: string;
  dispatcher: ReturnType<typeof createJobDispatcher>;
  config: Config;
  fakeClient: FakeRpcClient;
  platform: FakePlatform;
  cleanup: () => Promise<void>;
}

async function setupHarness(): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-job-"));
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

  const config = makeConfig();
  const platform = fakePlatform();
  const commitAuthor = createCommitAuthorBuilder({
    mode: "user",
    botIdentity: { name: "b", email: "b@x" },
    discordUserMapping: {},
    trailer: { enabled: false },
  });
  const fakeClient = makeFakeClient();

  const dispatcher = createJobDispatcher({
    db,
    config,
    platform,
    git: fakeGit(),
    worktree: fakeWorktree(),
    commitAuthor,
    logger: createNoopLogger(),
    metrics: createMetricsRegistry(),
    policyExtensionPath: "/fake/policy.ext",
    piChildHome: "/fake/pi-child-home",
    sessionDirFor: (id) => `/fake/sessions/${id}`,
    logPathFor: (wsId, jobId) => `/fake/logs/${wsId}/${jobId}.log`,
    createRpcClient: async (_opts: CreatePiRpcClientOptions) => fakeClient,
  });

  return {
    db,
    dir,
    dispatcher,
    config,
    fakeClient,
    platform,
    async cleanup() {
      db.close();
      await sleep(50);
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

function makeBatch(): DebounceBatch {
  return {
    threadId: THREAD,
    messageIds: ["1001"],
    authorIds: ["u-1001"],
    combinedContent: "commit the changes",
    flushedAt: Date.now(),
    reason: "timeout",
  };
}

describe("JobDispatcher — mutate", () => {
  let h: Harness;
  afterEach(async () => {
    await h.cleanup();
  });

  it("writes jobs.baseline_commit before spawning the child", async () => {
    h = await setupHarness();
    const jobs = createJobRepo(h.db);
    const workspaces = createWorkspaceRepo(h.db);
    const ws = workspaces.getById(WS_ID);
    assert.ok(ws);
    const result = await h.dispatcher.dispatchMutateJob({
      workspace: ws,
      role: "owner",
      batch: makeBatch(),
      riskRaised: false,
    });
    if (!result.ok) throw new Error(`dispatch failed: ${result.reason}`);
    // Let runJob progress to baseline write.
    await sleep(50);
    const jobRow = jobs.getById(result.jobId);
    expect(jobRow?.baselineCommit).toBe("deadbeefcafe1234567890abcdef1234567890ab");
    // Drive the job through to completion.
    h.fakeClient.emitExit({
      code: 0,
      signal: null,
      durationMs: 100,
      killedByUs: false,
      reason: "completed",
    });
    await sleep(50);
    expect(h.dispatcher.getActiveJob(WS_ID)).toBeNull();
    const final = jobs.getById(result.jobId);
    expect(final?.status).toBe("success");
  });

  it("appends queued + rpc_ready + finished job_events", async () => {
    h = await setupHarness();
    const workspaces = createWorkspaceRepo(h.db);
    const ws = workspaces.getById(WS_ID);
    assert.ok(ws);
    const events = createJobEventRepo(h.db);
    const r = await h.dispatcher.dispatchMutateJob({
      workspace: ws,
      role: "owner",
      batch: makeBatch(),
      riskRaised: false,
    });
    if (!r.ok) throw new Error("dispatch failed");
    await sleep(50);
    h.fakeClient.emitExit({
      code: 0,
      signal: null,
      durationMs: 50,
      killedByUs: false,
      reason: "completed",
    });
    await sleep(50);
    const rows = events.listByJob(r.jobId);
    const kinds = rows.map((row) => row.kind);
    expect(kinds).toContain("queued");
    expect(kinds).toContain("rpc_ready");
    expect(kinds).toContain("finished");
  });

  it("returns workspace_not_active when workspace is not active", async () => {
    h = await setupHarness();
    const workspaces = createWorkspaceRepo(h.db);
    const ws = workspaces.getById(WS_ID);
    assert.ok(ws);
    const closedWs = { ...ws, status: "closed" as const };
    const r = await h.dispatcher.dispatchMutateJob({
      workspace: closedWs,
      role: "owner",
      batch: makeBatch(),
      riskRaised: false,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("workspace_not_active");
  });

  it("dedupes a re-dispatched identical batch", async () => {
    h = await setupHarness();
    const workspaces = createWorkspaceRepo(h.db);
    const ws = workspaces.getById(WS_ID);
    assert.ok(ws);
    const batch = makeBatch();
    const r1 = await h.dispatcher.dispatchMutateJob({
      workspace: ws,
      role: "owner",
      batch,
      riskRaised: false,
    });
    expect(r1.ok).toBe(true);
    const r2 = await h.dispatcher.dispatchMutateJob({
      workspace: ws,
      role: "owner",
      batch,
      riskRaised: false,
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe("duplicate_request");
    h.fakeClient.emitExit({
      code: 0,
      signal: null,
      durationMs: 50,
      killedByUs: false,
      reason: "completed",
    });
    await sleep(50);
  });

  it("getActiveJob returns the running handle and clears after exit", async () => {
    h = await setupHarness();
    const workspaces = createWorkspaceRepo(h.db);
    const ws = workspaces.getById(WS_ID);
    assert.ok(ws);
    const r = await h.dispatcher.dispatchMutateJob({
      workspace: ws,
      role: "owner",
      batch: makeBatch(),
      riskRaised: false,
    });
    expect(r.ok).toBe(true);
    await sleep(50);
    const active = h.dispatcher.getActiveJob(WS_ID);
    expect(active).not.toBeNull();
    expect(active?.status).toBe("running");
    h.fakeClient.emitExit({
      code: 0,
      signal: null,
      durationMs: 50,
      killedByUs: false,
      reason: "completed",
    });
    await sleep(50);
    expect(h.dispatcher.getActiveJob(WS_ID)).toBeNull();
  });

  it("DCR-002: rpc_error escalates to job=failed + killProcessTree", async () => {
    h = await setupHarness();
    const workspaces = createWorkspaceRepo(h.db);
    const ws = workspaces.getById(WS_ID);
    assert.ok(ws);
    const jobs = createJobRepo(h.db);
    const events = createJobEventRepo(h.db);
    const r = await h.dispatcher.dispatchMutateJob({
      workspace: ws,
      role: "owner",
      batch: makeBatch(),
      riskRaised: false,
    });
    if (!r.ok) throw new Error("dispatch failed");
    await sleep(50);
    const killsBefore = h.platform.killCount();

    // Simulate a malformed RPC frame surfaced by the reader as rpc_error.
    h.fakeClient.emitRpcError(new Error("malformed JSON frame: SyntaxError"));

    // The dispatcher's rpc_error handler calls cancel(), which after the
    // grace period invokes killProcessTree. Let the grace + force window pass.
    setTimeout(
      () =>
        h.fakeClient.emitExit({
          code: 1,
          signal: null,
          durationMs: 50,
          killedByUs: true,
          reason: "cancelled",
        }),
      300,
    );
    await sleep(700);

    const final = jobs.getById(r.jobId);
    expect(final?.status, "DCR-002: parse error → failed").toBe("failed");
    expect(
      h.platform.killCount(),
      "DCR-002: stopChild=true means killProcessTree was called",
    ).toBeGreaterThan(killsBefore);
    const kinds = events.listByJob(r.jobId).map((row) => row.kind);
    expect(kinds, "audit trail recorded").toContain("parser_failed");
    expect(kinds).toContain("cancel_requested");
    expect(kinds).toContain("finished");
  });

  it("cancel finalizes the job as cancelled when child exits in grace period", async () => {
    h = await setupHarness();
    const workspaces = createWorkspaceRepo(h.db);
    const ws = workspaces.getById(WS_ID);
    assert.ok(ws);
    const jobs = createJobRepo(h.db);
    const r = await h.dispatcher.dispatchMutateJob({
      workspace: ws,
      role: "owner",
      batch: makeBatch(),
      riskRaised: false,
    });
    if (!r.ok) throw new Error("dispatch failed");
    await sleep(50);
    const cancelPromise = h.dispatcher.cancel({
      workspaceId: WS_ID,
      jobId: r.jobId,
      reason: "user_cancel",
      requestedBy: OWNER,
    });
    // The fake child responds to closeStdin / abort by exiting quickly.
    setTimeout(
      () =>
        h.fakeClient.emitExit({
          code: 0,
          signal: null,
          durationMs: 80,
          killedByUs: true,
          reason: "cancelled",
        }),
      30,
    );
    const result = await cancelPromise;
    expect(result.cancelled).toBe(true);
    await sleep(50);
    const final = jobs.getById(r.jobId);
    expect(final?.status).toBe("cancelled");
  });
});
