import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "@pi-via-discord/config";
import {
  type GitService,
  type HookManager,
  type WorktreeService,
  createGitService,
  createHookManager,
  createWorktreeService,
} from "@pi-via-discord/git";
import { createNoopLogger } from "@pi-via-discord/observability";
import { type PlatformAdapter, getPlatformAdapter } from "@pi-via-discord/platform";
import {
  type AuditContext,
  type Database,
  MIGRATIONS_DIR,
  createProjectRepo,
  openDatabase,
  runMigrations,
} from "@pi-via-discord/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TestRepo, makeTestRepo } from "../../../git/test/helpers/repo.js";
import { createWorkspaceService } from "../../src/workspace/index.js";

const TEST_AUDIT: AuditContext = {
  source: "test",
  actor: "test:workspace",
};

const PROJECT_CHANNEL = "777777777777777777";
const GUILD = "555555555555555555";

function makeConfig(home: string): Config {
  return {
    discord: { token: "t", applicationId: "111111111111111111" },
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
      botIdentity: { name: "bot", email: "bot@x" },
      discordUserMapping: {},
      commitTrailer: { enabled: false },
      autoInitSubmodules: false,
    },
    storage: {
      worktreeRoot: path.join(home, "worktrees"),
      quarantineRoot: path.join(home, "quarantine"),
    },
    workspace: { maxActive: 0 },
    project: {
      threadAutoArchiveMinutes: 60 * 24,
      autoAdoptThread: true,
      forumTagMapping: { enabled: false, tagToBaseBranch: {} },
    },
    policy: {
      gitHooks: {
        hooksToInstall: ["pre-push"],
        installMode: "auto",
        failOpenOnError: false,
      },
    },
  };
}

interface Harness {
  db: Database;
  homeDir: string;
  platform: PlatformAdapter;
  config: Config;
  git: GitService;
  worktree: WorktreeService;
  hook: HookManager;
  repo: TestRepo;
  cleanup: () => Promise<void>;
}

async function setupHarness(): Promise<Harness> {
  const homeDir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-ws-"));
  const dbPath = path.join(homeDir, "test.sqlite");
  const db = await openDatabase({ path: dbPath });
  await runMigrations({
    db,
    migrationsDir: MIGRATIONS_DIR,
    backupBeforeApply: false,
  });
  const platform = getPlatformAdapter();
  const config = makeConfig(homeDir);
  const git = createGitService({ platform });
  const logger = createNoopLogger();
  const worktree = createWorktreeService({ platform, git, logger });
  const hook = createHookManager({ git, logger });
  const repo = await makeTestRepo({ initialBranch: "main" });

  const projects = createProjectRepo(db);
  projects.insert({
    id: "01HPROJECTAAAAAAAAAAAAAAAA",
    guildId: GUILD,
    channelId: PROJECT_CHANNEL,
    name: "test-project",
    type: "text",
    repoPath: repo.repoPath,
    originUrl: null,
    canonicalRemote: "origin",
    mainBranch: "main",
    runtimeMode: "windows-native",
  });

  return {
    db,
    homeDir,
    platform,
    config,
    git,
    worktree,
    hook,
    repo,
    async cleanup() {
      db.close();
      await sleep(50);
      await repo.cleanup();
      await rm(homeDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

function makeService(h: Harness) {
  return createWorkspaceService({
    db: h.db,
    config: h.config,
    git: h.git,
    worktree: h.worktree,
    hook: h.hook,
    logger: createNoopLogger(),
    hookBinPath: () => "/usr/bin/true",
  });
}

describe("WorkspaceService — startTask", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await setupHarness();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("creates a workspace and transitions to active", async () => {
    const svc = makeService(h);
    let threadCalls = 0;
    const result = await svc.startTask(
      {
        guildId: GUILD,
        parentChannelId: PROJECT_CHANNEL,
        requestedBy: "u-1",
        slug: "fix-login",
        createThread: async () => {
          threadCalls += 1;
          return { threadId: "200", threadName: "fix-login" };
        },
      },
      TEST_AUDIT,
    );
    expect(threadCalls).toBe(1);
    if (!result.ok) {
      throw new Error(`startTask failed: ${result.reason}`);
    }
    expect(result.workspace.status).toBe("active");
    expect(result.branchName).toBe("discord/200-fix-login");
  });

  it("returns channel_not_bound when the channel has no project", async () => {
    const svc = makeService(h);
    const result = await svc.startTask(
      {
        guildId: GUILD,
        parentChannelId: "999999999999999999",
        requestedBy: "u-1",
        createThread: async () => ({
          threadId: "200",
          threadName: "x",
        }),
      },
      TEST_AUDIT,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("channel_not_bound");
  });

  it("enforces maxActive when configured", async () => {
    h.config.workspace = { maxActive: 1 };
    const svc = makeService(h);
    const first = await svc.startTask(
      {
        guildId: GUILD,
        parentChannelId: PROJECT_CHANNEL,
        requestedBy: "u-1",
        slug: "a",
        createThread: async () => ({ threadId: "300", threadName: "a" }),
      },
      TEST_AUDIT,
    );
    expect(first.ok).toBe(true);
    const second = await svc.startTask(
      {
        guildId: GUILD,
        parentChannelId: PROJECT_CHANNEL,
        requestedBy: "u-1",
        slug: "b",
        createThread: async () => ({ threadId: "301", threadName: "b" }),
      },
      TEST_AUDIT,
    );
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("max_active_workspaces_reached");
  });
});

describe("WorkspaceService — tryAdoptThread", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await setupHarness();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("auto-adopts when autoAdoptThread=true and creates a workspace", async () => {
    const svc = makeService(h);
    const result = await svc.tryAdoptThread(
      {
        guildId: GUILD,
        parentChannelId: PROJECT_CHANNEL,
        threadId: "400",
        threadName: "auto adopt",
        threadType: "TEXT",
      },
      TEST_AUDIT,
    );
    expect(result.ok).toBe(true);
    if (result.ok === true) {
      expect(result.created).toBe(true);
    }
  });

  it("returns deferred when autoAdoptThread=false", async () => {
    h.config.project = {
      ...h.config.project,
      autoAdoptThread: false,
    };
    const svc = makeService(h);
    const result = await svc.tryAdoptThread(
      {
        guildId: GUILD,
        parentChannelId: PROJECT_CHANNEL,
        threadId: "401",
        threadName: "needs confirm",
        threadType: "TEXT",
      },
      TEST_AUDIT,
    );
    expect(result.ok).toBe("deferred");
  });

  it("re-entry returns existing workspace with created=false", async () => {
    const svc = makeService(h);
    const r1 = await svc.tryAdoptThread(
      {
        guildId: GUILD,
        parentChannelId: PROJECT_CHANNEL,
        threadId: "402",
        threadName: "re-entry",
        threadType: "TEXT",
      },
      TEST_AUDIT,
    );
    expect(r1.ok).toBe(true);
    const r2 = await svc.tryAdoptThread(
      {
        guildId: GUILD,
        parentChannelId: PROJECT_CHANNEL,
        threadId: "402",
        threadName: "re-entry",
        threadType: "TEXT",
      },
      TEST_AUDIT,
    );
    expect(r2.ok).toBe(true);
    if (r2.ok === true) {
      expect(r2.created).toBe(false);
    }
  });
});

describe("WorkspaceService — closeTask", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await setupHarness();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("closes an active workspace", async () => {
    const svc = makeService(h);
    const start = await svc.startTask(
      {
        guildId: GUILD,
        parentChannelId: PROJECT_CHANNEL,
        requestedBy: "u-1",
        slug: "close-me",
        createThread: async () => ({
          threadId: "500",
          threadName: "close-me",
        }),
      },
      TEST_AUDIT,
    );
    if (!start.ok) throw new Error(`start failed: ${start.reason}`);

    const result = await svc.closeTask(
      { workspaceId: start.workspace.id, requestedBy: "u-1" },
      TEST_AUDIT,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.status).toBe("closed");
    const reloaded = svc.getById(start.workspace.id);
    expect(reloaded?.status).toBe("closed");
  });

  it("is idempotent for already-closed workspaces", async () => {
    const svc = makeService(h);
    const start = await svc.startTask(
      {
        guildId: GUILD,
        parentChannelId: PROJECT_CHANNEL,
        requestedBy: "u-1",
        slug: "twice",
        createThread: async () => ({
          threadId: "501",
          threadName: "twice",
        }),
      },
      TEST_AUDIT,
    );
    if (!start.ok) throw new Error(`start failed: ${start.reason}`);
    await svc.closeTask({ workspaceId: start.workspace.id, requestedBy: "u-1" }, TEST_AUDIT);
    const r = await svc.closeTask(
      { workspaceId: start.workspace.id, requestedBy: "u-1" },
      TEST_AUDIT,
    );
    expect(r.ok).toBe(true);
  });
});

describe("WorkspaceService — markOrphaned", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await setupHarness();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("transitions to orphaned with reason recorded", async () => {
    const svc = makeService(h);
    const start = await svc.startTask(
      {
        guildId: GUILD,
        parentChannelId: PROJECT_CHANNEL,
        requestedBy: "u-1",
        slug: "orphan-me",
        createThread: async () => ({
          threadId: "600",
          threadName: "orphan-me",
        }),
      },
      TEST_AUDIT,
    );
    if (!start.ok) throw new Error(`start failed: ${start.reason}`);
    svc.markOrphaned("600", "thread_deleted", TEST_AUDIT);
    const ws = svc.getById(start.workspace.id);
    expect(ws?.status).toBe("orphaned");
    expect(ws?.quarantineReason).toBe("thread_deleted");
  });
});

describe("WorkspaceService — cleanupCreatingFromRecovery", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await setupHarness();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("transitions stale creating rows to failed_create", async () => {
    const svc = makeService(h);
    h.db
      .prepare(
        `INSERT INTO workspaces (id, project_id, thread_id, thread_name, branch_name,
        worktree_path, base_branch, status, origin, created_by, created_at, updated_at)
       VALUES ('01HCREATING1', '01HPROJECTAAAAAAAAAAAAAAAA', '700', 'stale',
         'discord/700-x', '', 'main', 'creating', 'task_start', 'u-x',
         '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run();
    const r = await svc.cleanupCreatingFromRecovery();
    expect(r.cleanedUp).toBe(1);
    const row = svc.getById("01HCREATING1");
    expect(row?.status).toBe("failed_create");
  });
});
