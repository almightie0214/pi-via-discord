import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "@pi-via-discord/config";
import type { DetectRepositoryResult, GitService } from "@pi-via-discord/git";
import { createNoopLogger } from "@pi-via-discord/observability";
import { type PlatformAdapter, getPlatformAdapter } from "@pi-via-discord/platform";
import {
  type Database,
  MIGRATIONS_DIR,
  openDatabase,
  runMigrations,
} from "@pi-via-discord/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CreateProjectServiceOptions, createProjectService } from "../../src/index.js";

const TEST_AUDIT = { source: "test", actor: "test:harness" } as const;

function makeConfig(): Config {
  return {
    discord: { token: "t", applicationId: "111111111111111111" },
    pi: {},
    paths: { home: "/tmp/.pi-via-discord" },
    pairing: {
      autoEnrollFirstGuild: false,
      allowDmCode: true,
      dmCodeTtlMs: 300_000,
    },
    platform: { mode: "windows-native" },
    security: { bannedRepoPathPrefixes: ["/etc", "C:\\Windows"] },
    git: { protectedBranches: ["main"] },
    storage: {},
  };
}

interface FakeRepo {
  isRepo: boolean;
  originUrl?: string;
  remoteName?: string;
  isSubmodule?: boolean;
}

function makeFakeGit(repos: Map<string, FakeRepo>): GitService {
  return {
    async detectRepository({ cwd }): Promise<DetectRepositoryResult> {
      const cfg = repos.get(cwd);
      if (cfg === undefined || !cfg.isRepo) {
        return {
          isRepo: false,
          repoRoot: cwd,
          originUrl: null,
          remotes: [],
          mainBranchCandidate: null,
          isSubmodule: false,
          isBareRepo: false,
        };
      }
      const remoteName = cfg.remoteName ?? "origin";
      const url = cfg.originUrl ?? "";
      return {
        isRepo: true,
        repoRoot: cwd,
        originUrl: url === "" ? null : url,
        remotes: [{ name: remoteName, fetchUrl: url, pushUrl: url }],
        mainBranchCandidate: "main",
        isSubmodule: cfg.isSubmodule ?? false,
        isBareRepo: false,
      };
    },
    async status() {
      return { currentBranch: "main", aheadBehind: { ahead: 0, behind: 0 }, dirty: false };
    },
  };
}

async function makeHandle(): Promise<{
  db: Database;
  dir: string;
  platform: PlatformAdapter;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-project-"));
  const dbPath = path.join(dir, "test.sqlite");
  const db = await openDatabase({ path: dbPath });
  await runMigrations({ db, migrationsDir: MIGRATIONS_DIR, backupBeforeApply: false });
  const platform = getPlatformAdapter();
  return {
    db,
    dir,
    platform,
    async cleanup() {
      db.close();
      await sleep(50);
      try {
        await rm(dir, { recursive: true, force: true });
      } catch {
        /* */
      }
    },
  };
}

function makeService(
  opts: Omit<CreateProjectServiceOptions, "logger" | "config"> & {
    config?: Config;
  },
) {
  return createProjectService({
    ...opts,
    config: opts.config ?? makeConfig(),
    logger: createNoopLogger(),
  });
}

describe("ProjectService — bind", () => {
  let handle: Awaited<ReturnType<typeof makeHandle>>;

  beforeEach(async () => {
    handle = await makeHandle();
  });

  afterEach(async () => {
    await handle.cleanup();
  });

  it("rejects non-text/forum channel type", async () => {
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(new Map()),
    });
    const result = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "v",
        channelType: "voice" as "text",
        repoPath: "C:\\repo",
      },
      TEST_AUDIT,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("channel_type_mismatch");
  });

  it("rejects path traversal input", async () => {
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(new Map()),
    });
    const result = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "c",
        channelType: "text",
        repoPath: "../../etc/passwd",
      },
      TEST_AUDIT,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("path_traversal");
  });

  it("rejects bannedRepoPathPrefixes", async () => {
    const bannedPath = process.platform === "win32" ? "C:\\Windows\\System32" : "/etc/system";
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(new Map([[bannedPath, { isRepo: true }]])),
    });
    const result = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "c",
        channelType: "text",
        repoPath: bannedPath,
      },
      TEST_AUDIT,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("path_traversal");
  });

  it("rejects not_a_git_repo", async () => {
    const repoPath = handle.platform.normalizeRepoPath(path.join(handle.dir, "no_git"));
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(new Map([[repoPath, { isRepo: false }]])),
    });
    const result = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "c",
        channelType: "text",
        repoPath,
      },
      TEST_AUDIT,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("not_a_git_repo");
  });

  it("rejects remote_not_found when canonical remote missing", async () => {
    const repoPath = handle.platform.normalizeRepoPath(path.join(handle.dir, "no_remote"));
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(
        new Map([[repoPath, { isRepo: true, originUrl: "", remoteName: "upstream" }]]),
      ),
    });
    const result = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "c",
        channelType: "text",
        repoPath,
      },
      TEST_AUDIT,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("remote_not_found");
  });

  it("binds a fresh project with origin warning", async () => {
    const repoPath = handle.platform.normalizeRepoPath(path.join(handle.dir, "proj1"));
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(
        new Map([[repoPath, { isRepo: true, originUrl: "https://github.com/u/r.git" }]]),
      ),
    });
    const result = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "c",
        channelType: "text",
        repoPath,
      },
      TEST_AUDIT,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.project.originUrl).toBe("https://github.com/u/r");
      expect(result.project.status).toBe("active");
      expect(result.warnings.map((w) => w.code)).toContain("main_branch_inferred");
    }
  });

  it("rejects channel_already_bound when active row exists", async () => {
    const repoPath = handle.platform.normalizeRepoPath(path.join(handle.dir, "proj2"));
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(
        new Map([[repoPath, { isRepo: true, originUrl: "https://github.com/u/r" }]]),
      ),
    });
    await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "c",
        channelType: "text",
        repoPath,
      },
      TEST_AUDIT,
    );
    const second = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "c",
        channelType: "text",
        repoPath,
      },
      TEST_AUDIT,
    );
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("channel_already_bound");
  });

  it("rejects origin_already_bound for second channel with same origin", async () => {
    const repoPath = handle.platform.normalizeRepoPath(path.join(handle.dir, "proj3"));
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(
        new Map([[repoPath, { isRepo: true, originUrl: "https://github.com/u/shared.git" }]]),
      ),
    });
    await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "c1",
        channelType: "text",
        repoPath,
      },
      TEST_AUDIT,
    );
    const second = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "777777777777777777",
        channelName: "c2",
        channelType: "text",
        repoPath,
      },
      TEST_AUDIT,
    );
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.reason).toBe("origin_already_bound");
      expect(second.details.conflictingProjects).toBeDefined();
    }
  });

  it("moves existing project via moveExistingProjectId on origin conflict", async () => {
    const repoPath = handle.platform.normalizeRepoPath(path.join(handle.dir, "proj4"));
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(
        new Map([[repoPath, { isRepo: true, originUrl: "https://github.com/u/move.git" }]]),
      ),
    });
    const first = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "old",
        channelType: "text",
        repoPath,
      },
      TEST_AUDIT,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const moved = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "777777777777777777",
        channelName: "new",
        channelType: "text",
        repoPath,
        moveExistingProjectId: first.project.id,
      },
      TEST_AUDIT,
    );
    expect(moved.ok).toBe(true);
    if (moved.ok) {
      expect(moved.project.id).toBe(first.project.id);
      expect(moved.project.channelId).toBe("777777777777777777");
      expect(moved.warnings.map((w) => w.code)).toContain("origin_moved");
    }
  });
});

describe("ProjectService — unbind + reactivate + move", () => {
  let handle: Awaited<ReturnType<typeof makeHandle>>;

  beforeEach(async () => {
    handle = await makeHandle();
  });

  afterEach(async () => {
    await handle.cleanup();
  });

  it("unbind succeeds + same channel can be re-bound (active → unbound → active)", async () => {
    const repoPath = handle.platform.normalizeRepoPath(path.join(handle.dir, "proj5"));
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(
        new Map([[repoPath, { isRepo: true, originUrl: "https://github.com/u/r" }]]),
      ),
    });
    const first = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "c",
        channelType: "text",
        repoPath,
      },
      TEST_AUDIT,
    );
    expect(first.ok).toBe(true);

    const unbound = await svc.unbind("666666666666666666", "555555555555555555", TEST_AUDIT);
    expect(unbound.ok).toBe(true);

    const rebind = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "c-renamed",
        channelType: "text",
        repoPath,
      },
      TEST_AUDIT,
    );
    expect(rebind.ok).toBe(true);
    if (rebind.ok) expect(rebind.project.name).toBe("c-renamed");
  });

  it("unbind reports not_bound for unknown channel", async () => {
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(new Map()),
    });
    const r = await svc.unbind("666666666666666666", "555555555555555555", TEST_AUDIT);
    expect(r.ok).toBe(false);
  });

  it("move success leaves project pointing at new channel", async () => {
    const repoPath = handle.platform.normalizeRepoPath(path.join(handle.dir, "proj6"));
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(
        new Map([[repoPath, { isRepo: true, originUrl: "https://github.com/u/r" }]]),
      ),
    });
    const first = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "old",
        channelType: "text",
        repoPath,
      },
      TEST_AUDIT,
    );
    expect(first.ok).toBe(true);
    const r = await svc.move(
      {
        fromChannelId: "666666666666666666",
        toChannelId: "777777777777777777",
        toChannelName: "new",
        toChannelType: "text",
        guildId: "555555555555555555",
      },
      TEST_AUDIT,
    );
    expect(r.ok).toBe(true);
    const moved = svc.getByChannel("555555555555555555", "777777777777777777");
    expect(moved?.name).toBe("new");
  });
});

describe("ProjectService — matchCwd", () => {
  let handle: Awaited<ReturnType<typeof makeHandle>>;

  beforeEach(async () => {
    handle = await makeHandle();
  });

  afterEach(async () => {
    await handle.cleanup();
  });

  it("exact_path match for an already-bound project", async () => {
    const repoPath = handle.platform.normalizeRepoPath(path.join(handle.dir, "proj_match"));
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(
        new Map([[repoPath, { isRepo: true, originUrl: "https://github.com/u/r" }]]),
      ),
    });
    await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "c",
        channelType: "text",
        repoPath,
      },
      TEST_AUDIT,
    );
    const r = await svc.matchCwd(repoPath);
    expect(r.kind).toBe("exact_path");
  });

  it("no_match when cwd has no recognizable repo", async () => {
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(new Map()),
    });
    const r = await svc.matchCwd(handle.dir);
    expect(r.kind).toBe("no_match");
  });

  it("origin_url match updates repoPath via applyMatch", async () => {
    const oldPath = handle.platform.normalizeRepoPath(path.join(handle.dir, "old_loc"));
    const newPath = handle.platform.normalizeRepoPath(path.join(handle.dir, "new_loc"));
    const svc = makeService({
      db: handle.db,
      platform: handle.platform,
      git: makeFakeGit(
        new Map([
          [oldPath, { isRepo: true, originUrl: "https://github.com/u/move" }],
          [newPath, { isRepo: true, originUrl: "https://github.com/u/move" }],
        ]),
      ),
    });
    const first = await svc.bind(
      {
        guildId: "555555555555555555",
        channelId: "666666666666666666",
        channelName: "c",
        channelType: "text",
        repoPath: oldPath,
      },
      TEST_AUDIT,
    );
    expect(first.ok).toBe(true);
    const r = await svc.matchCwd(newPath);
    expect(r.kind).toBe("origin_url");
    if (r.kind === "origin_url") {
      svc.applyMatch(r, TEST_AUDIT);
      const reloaded = svc.getByChannel("555555555555555555", "666666666666666666");
      expect(reloaded?.repoPath).toBe(newPath);
    }
  });
});
