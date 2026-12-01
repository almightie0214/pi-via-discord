import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createNoopLogger } from "@pi-via-discord/observability";
import { getPlatformAdapter } from "@pi-via-discord/platform";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type WorktreeService, createGitService, createWorktreeService } from "../../src/index.js";
import { type TestRepo, makeTestRepo } from "../helpers/repo.js";

describe("WorktreeService — real git CLI", () => {
  const platform = getPlatformAdapter();
  const git = createGitService({ platform });
  const logger = createNoopLogger();
  let repo: TestRepo;
  let worktreeRoot: string;
  let worktree: WorktreeService;

  beforeEach(async () => {
    repo = await makeTestRepo({ initialBranch: "main" });
    worktreeRoot = await fsp.mkdtemp(path.join(tmpdir(), "pi-via-discord-wt-"));
    worktree = createWorktreeService({ platform, git, logger });
  });

  afterEach(async () => {
    await fsp.rm(worktreeRoot, { recursive: true, force: true }).catch(() => {});
    await repo.cleanup();
  });

  it("create produces a worktree on the given branch", async () => {
    const projectId = "01HABCDEFGHIJKLMNOPQRSTUVW";
    const workspaceId = "01HZYXWVUTSRQPONMLKJIHGFED";
    const result = await worktree.create({
      workspaceId,
      projectId,
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "feature",
      baseBranch: "main",
      canonicalRemote: "origin",
      worktreeRoot,
    });
    if (!result.ok) {
      throw new Error(`worktree.create failed: ${result.reason}`);
    }
    expect(result.branchName).toBe("discord/100-feature");
    const hasWtPath = await fsp
      .access(result.worktreePath)
      .then(() => true)
      .catch(() => false);
    expect(hasWtPath).toBe(true);
    const onBranch = await git.currentBranch({ cwd: result.worktreePath });
    expect(onBranch).toBe("discord/100-feature");
  });

  it("create returns base_branch_not_found for an unknown base", async () => {
    const result = await worktree.create({
      workspaceId: "ws-1",
      projectId: "p-1",
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "feature",
      baseBranch: "does-not-exist",
      canonicalRemote: "origin",
      worktreeRoot,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("base_branch_not_found");
  });

  it("create detects branch collisions and fails by default", async () => {
    const first = await worktree.create({
      workspaceId: "ws-1",
      projectId: "p-1",
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "x",
      baseBranch: "main",
      canonicalRemote: "origin",
      worktreeRoot,
    });
    expect(first.ok).toBe(true);
    const second = await worktree.create({
      workspaceId: "ws-2",
      projectId: "p-1",
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "x",
      baseBranch: "main",
      canonicalRemote: "origin",
      worktreeRoot,
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("branch_collision");
  });

  it("create with rename_suffix produces a unique branch", async () => {
    const first = await worktree.create({
      workspaceId: "ws-1",
      projectId: "p-1",
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "x",
      baseBranch: "main",
      canonicalRemote: "origin",
      worktreeRoot,
    });
    expect(first.ok).toBe(true);
    const second = await worktree.create({
      workspaceId: "ws-2",
      projectId: "p-1",
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "x",
      baseBranch: "main",
      canonicalRemote: "origin",
      worktreeRoot,
      branchConflictPolicy: "rename_suffix",
      pathConflictPolicy: "rename_suffix",
    });
    if (!second.ok) {
      throw new Error(`second create failed: ${second.reason}`);
    }
    expect(second.branchName).toBe("discord/100-x-2");
  });

  it("computeBaseline returns the current HEAD SHA", async () => {
    const created = await worktree.create({
      workspaceId: "ws-1",
      projectId: "p-1",
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "x",
      baseBranch: "main",
      canonicalRemote: "origin",
      worktreeRoot,
    });
    if (!created.ok) throw new Error(`create failed: ${created.reason}`);
    const baseline = await worktree.computeBaseline({
      worktreePath: created.worktreePath,
    });
    expect(baseline.baselineCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(baseline.branchName).toBe("discord/100-x");
  });

  it("integrityCheck returns ok=true for a fresh worktree", async () => {
    const created = await worktree.create({
      workspaceId: "ws-1",
      projectId: "p-1",
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "x",
      baseBranch: "main",
      canonicalRemote: "origin",
      worktreeRoot,
    });
    if (!created.ok) throw new Error(`create failed: ${created.reason}`);
    const r = await worktree.integrityCheck({
      workspaceId: "ws-1",
      repoPath: repo.repoPath,
      worktreePath: created.worktreePath,
      branchName: created.branchName,
      baseBranch: "main",
      baselineCommit: created.baselineCommit,
      lastJobFinishedAt: null,
    });
    expect(r.ok).toBe(true);
  });

  it("integrityCheck returns external_changes after an uncommitted edit", async () => {
    const created = await worktree.create({
      workspaceId: "ws-1",
      projectId: "p-1",
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "x",
      baseBranch: "main",
      canonicalRemote: "origin",
      worktreeRoot,
    });
    if (!created.ok) throw new Error(`create failed: ${created.reason}`);
    await fsp.writeFile(path.join(created.worktreePath, "README.md"), "edited\n");
    const r = await worktree.integrityCheck({
      workspaceId: "ws-1",
      repoPath: repo.repoPath,
      worktreePath: created.worktreePath,
      branchName: created.branchName,
      baseBranch: "main",
      baselineCommit: created.baselineCommit,
      lastJobFinishedAt: null,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("external_changes");
  });

  it("integrityCheck returns worktree_missing when the path is gone", async () => {
    const r = await worktree.integrityCheck({
      workspaceId: "ws-1",
      repoPath: repo.repoPath,
      worktreePath: path.join(worktreeRoot, "absent"),
      branchName: "discord/0-nope",
      baseBranch: "main",
      baselineCommit: null,
      lastJobFinishedAt: null,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("worktree_missing");
  });

  it("remove succeeds on a clean worktree", async () => {
    const created = await worktree.create({
      workspaceId: "ws-1",
      projectId: "p-1",
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "x",
      baseBranch: "main",
      canonicalRemote: "origin",
      worktreeRoot,
    });
    if (!created.ok) throw new Error(`create failed: ${created.reason}`);
    const r = await worktree.remove({
      repoPath: repo.repoPath,
      worktreePath: created.worktreePath,
    });
    expect(r.ok).toBe(true);
    const stillExists = await fsp
      .access(created.worktreePath)
      .then(() => true)
      .catch(() => false);
    expect(stillExists).toBe(false);
  });

  it("remove rejects a dirty worktree without force", async () => {
    const created = await worktree.create({
      workspaceId: "ws-1",
      projectId: "p-1",
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "x",
      baseBranch: "main",
      canonicalRemote: "origin",
      worktreeRoot,
    });
    if (!created.ok) throw new Error(`create failed: ${created.reason}`);
    await fsp.writeFile(path.join(created.worktreePath, "README.md"), "edited\n");
    const r = await worktree.remove({
      repoPath: repo.repoPath,
      worktreePath: created.worktreePath,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("dirty_worktree");
  });

  it("computeChangedFiles reports edited files", async () => {
    const created = await worktree.create({
      workspaceId: "ws-1",
      projectId: "p-1",
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "x",
      baseBranch: "main",
      canonicalRemote: "origin",
      worktreeRoot,
    });
    if (!created.ok) throw new Error(`create failed: ${created.reason}`);
    await fsp.writeFile(path.join(created.worktreePath, "new.txt"), "hello\n");
    await execa("git", ["add", "."], { cwd: created.worktreePath });
    await execa("git", ["commit", "-m", "add file"], {
      cwd: created.worktreePath,
    });
    const changed = await worktree.computeChangedFiles({
      worktreePath: created.worktreePath,
      baselineCommit: created.baselineCommit,
    });
    const paths = changed.map((c) => c.path);
    expect(paths).toContain("new.txt");
  });
});
