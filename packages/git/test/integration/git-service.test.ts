import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { getPlatformAdapter } from "@pi-via-discord/platform";
import { execa } from "execa";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGitService } from "../../src/index.js";
import { type TestRepo, makeBareRemote, makeTestRepo } from "../helpers/repo.js";

describe("GitService — real git CLI", () => {
  let repo: TestRepo;
  const platform = getPlatformAdapter();
  const git = createGitService({ platform });

  beforeAll(async () => {
    repo = await makeTestRepo({ initialBranch: "main" });
  });

  afterAll(async () => {
    await repo.cleanup();
  });

  it("detectRepository returns isRepo=true and the main branch candidate", async () => {
    const r = await git.detectRepository({ cwd: repo.repoPath });
    expect(r.isRepo).toBe(true);
    expect(r.repoRoot.length).toBeGreaterThan(0);
    expect(r.mainBranchCandidate).toBe("main");
  });

  it("detectRepository returns isRepo=false outside a repo", async () => {
    const r = await git.detectRepository({ cwd: path.dirname(repo.repoPath) });
    expect(r.isRepo).toBe(false);
  });

  it("currentBranch returns the branch name", async () => {
    const b = await git.currentBranch({ cwd: repo.repoPath });
    expect(b).toBe("main");
  });

  it("revParse resolves HEAD to a SHA", async () => {
    const sha = await git.revParse({ cwd: repo.repoPath, ref: "HEAD" });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("branchExists reports correctly", async () => {
    expect(await git.branchExists({ cwd: repo.repoPath, branch: "main" })).toBe(true);
    expect(await git.branchExists({ cwd: repo.repoPath, branch: "nonexistent" })).toBe(false);
  });

  it("fullStatus reports clean on initial repo", async () => {
    const s = await git.fullStatus({ cwd: repo.repoPath });
    expect(s.currentBranch).toBe("main");
    expect(s.dirty).toBe(false);
    expect(s.staged).toBe(0);
    expect(s.unstaged).toBe(0);
    expect(s.untracked).toBe(0);
  });

  it("fullStatus reports dirty after edit", async () => {
    const file = path.join(repo.repoPath, "README.md");
    await fsp.writeFile(file, "changed\n");
    const s = await git.fullStatus({ cwd: repo.repoPath });
    expect(s.dirty).toBe(true);
    expect(s.unstaged).toBeGreaterThan(0);
    await execa("git", ["checkout", "--", "README.md"], { cwd: repo.repoPath });
  });

  it("configGet returns null for unset keys", async () => {
    const v = await git.configGet({
      cwd: repo.repoPath,
      key: "nonexistent.key",
    });
    expect(v).toBeNull();
  });

  it("configGet reads existing keys", async () => {
    const v = await git.configGet({ cwd: repo.repoPath, key: "user.email" });
    expect(v).toBe("test@example.com");
  });

  it("hooksPath returns null when core.hooksPath is unset", async () => {
    expect(await git.hooksPath({ cwd: repo.repoPath })).toBeNull();
  });

  it("isAncestor returns true for self", async () => {
    const head = await git.revParse({ cwd: repo.repoPath, ref: "HEAD" });
    expect(
      await git.isAncestor({
        cwd: repo.repoPath,
        ancestor: head,
        descendant: head,
      }),
    ).toBe(true);
  });

  it("fetchRemote works with a bare remote", async () => {
    const remote = await makeBareRemote(repo.repoPath);
    try {
      await expect(
        git.fetchRemote({
          cwd: repo.repoPath,
          remote: "origin",
          refspec: "main",
          timeoutMs: 10_000,
        }),
      ).resolves.toBeUndefined();
      expect(
        await git.remoteBranchExists({
          cwd: repo.repoPath,
          remote: "origin",
          branch: "main",
        }),
      ).toBe(true);
    } finally {
      await remote.cleanup();
    }
  });
});
