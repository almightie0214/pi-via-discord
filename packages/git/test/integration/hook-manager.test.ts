import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createNoopLogger } from "@pi-via-discord/observability";
import { getPlatformAdapter } from "@pi-via-discord/platform";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type HookManager,
  type WorktreeService,
  createGitService,
  createHookManager,
  createWorktreeService,
} from "../../src/index.js";
import { type TestRepo, makeTestRepo } from "../helpers/repo.js";

describe("HookManager — real git CLI", () => {
  const platform = getPlatformAdapter();
  const git = createGitService({ platform });
  const logger = createNoopLogger();
  let repo: TestRepo;
  let worktreeRoot: string;
  let worktree: WorktreeService;
  let hook: HookManager;
  let createdWorktreePath: string;

  beforeEach(async () => {
    repo = await makeTestRepo({ initialBranch: "main" });
    worktreeRoot = await fsp.mkdtemp(path.join(tmpdir(), "pi-via-discord-wt-"));
    worktree = createWorktreeService({ platform, git, logger });
    hook = createHookManager({ git, logger });

    const created = await worktree.create({
      workspaceId: "ws-1",
      projectId: "p-1",
      repoPath: repo.repoPath,
      threadId: "100",
      slug: "feature",
      baseBranch: "main",
      canonicalRemote: "origin",
      worktreeRoot,
    });
    if (!created.ok) throw new Error(`create failed: ${created.reason}`);
    createdWorktreePath = created.worktreePath;
  });

  afterEach(async () => {
    await fsp.rm(worktreeRoot, { recursive: true, force: true }).catch(() => {});
    await repo.cleanup();
  });

  it("install creates a managed pre-push hook", async () => {
    const r = await hook.install({
      workspaceId: "ws-1",
      worktreePath: createdWorktreePath,
      hooks: ["pre-push"],
      mode: "auto",
      hookBin: "/usr/bin/true",
    });
    expect(r.installed).toHaveLength(1);
    expect(r.installed[0]?.mode).toBe("managed");
    const content = await fsp.readFile(r.installed[0]?.path, "utf8");
    expect(content).toContain("pi-via-discord-managed-hook v1");
    expect(content).toContain("pre-push");
  });

  it("install in disabled mode skips all hooks", async () => {
    const r = await hook.install({
      workspaceId: "ws-1",
      worktreePath: createdWorktreePath,
      hooks: ["pre-push"],
      mode: "disabled",
      hookBin: "/usr/bin/true",
    });
    expect(r.installed).toHaveLength(0);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]?.reason).toBe("mode_disabled");
  });

  it("install with auto mode wraps a pre-existing user hook", async () => {
    const diag = await hook.diagnose({ worktreePath: createdWorktreePath });
    const userHookPath = path.join(diag.hooksPath, "pre-push");
    await fsp.mkdir(diag.hooksPath, { recursive: true });
    await fsp.writeFile(userHookPath, "#!/bin/sh\necho user-hook\n");
    await fsp.chmod(userHookPath, 0o755).catch(() => {});
    const r = await hook.install({
      workspaceId: "ws-1",
      worktreePath: createdWorktreePath,
      hooks: ["pre-push"],
      mode: "auto",
      hookBin: "/usr/bin/true",
    });
    expect(r.installed).toHaveLength(1);
    expect(r.installed[0]?.mode).toBe("wrapper");
    const content = await fsp.readFile(r.installed[0]?.path, "utf8");
    expect(content).toContain("pi-via-discord-managed-hook v1 (wrapper)");
  });

  it("install in prompt mode without callback skips existing user hook", async () => {
    const diag = await hook.diagnose({ worktreePath: createdWorktreePath });
    const userHookPath = path.join(diag.hooksPath, "pre-push");
    await fsp.mkdir(diag.hooksPath, { recursive: true });
    await fsp.writeFile(userHookPath, "#!/bin/sh\necho user-hook\n");
    const r = await hook.install({
      workspaceId: "ws-1",
      worktreePath: createdWorktreePath,
      hooks: ["pre-push"],
      mode: "prompt",
      hookBin: "/usr/bin/true",
    });
    expect(r.installed).toHaveLength(0);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]?.reason).toBe("user_skipped_existing_hook");
  });

  it("uninstall removes a managed hook", async () => {
    await hook.install({
      workspaceId: "ws-1",
      worktreePath: createdWorktreePath,
      hooks: ["pre-push"],
      mode: "auto",
      hookBin: "/usr/bin/true",
    });
    const r = await hook.uninstall({
      worktreePath: createdWorktreePath,
      hooks: ["pre-push"],
    });
    expect(r.removed).toEqual(["pre-push"]);
    expect(r.preserved).toEqual([]);
  });

  it("uninstall preserves non-managed user hooks", async () => {
    const diag = await hook.diagnose({ worktreePath: createdWorktreePath });
    const userHookPath = path.join(diag.hooksPath, "pre-push");
    await fsp.mkdir(diag.hooksPath, { recursive: true });
    await fsp.writeFile(userHookPath, "#!/bin/sh\necho user-hook\n");
    const r = await hook.uninstall({
      worktreePath: createdWorktreePath,
      hooks: ["pre-push"],
    });
    expect(r.removed).toEqual([]);
    expect(r.preserved).toEqual(["pre-push"]);
  });

  it("diagnose reports the hook status", async () => {
    await hook.install({
      workspaceId: "ws-1",
      worktreePath: createdWorktreePath,
      hooks: ["pre-push"],
      mode: "auto",
      hookBin: "/usr/bin/true",
    });
    const r = await hook.diagnose({ worktreePath: createdWorktreePath });
    const prePush = r.hooks.find((h) => h.name === "pre-push");
    expect(prePush?.present).toBe(true);
    expect(prePush?.managed).toBe(true);
    expect(prePush?.wrapped).toBe(false);
  });
});
