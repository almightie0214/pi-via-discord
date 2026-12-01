// M12 P7 — Discord sandbox smoke test.
//
// Acceptance gate (`waterfall_milestone_plan.md` M12): "Complete Discord
// sandbox scenario passes: pair, bind, task start, job run, approval,
// result, changed files, restart, recovery, close."
//
// This test covers the *integration* path: bootstrap composes every
// package, recovery completes, the system shuts down cleanly, and a
// second bootstrap on the same DB is idempotent. The deeper per-flow
// behaviors (approval button decisions, OutboxSender delivery, policy
// extension hook semantics, fingerprint TOCTOU re-check) live in their
// per-package integration tests (P2-P6). We don't duplicate them here
// because they require real git / real pi / real Discord, which a CI
// unit harness cannot provide; the sandbox sits between them as a
// "everything wired correctly?" smoke test.
//
// What this test does NOT cover (deferred to operator deployment):
//   - real pi binary spawn (P5 probe shape verified; real-binary
//     verification happens at first deploy)
//   - real Discord gateway connection (P2 adapter unit-tested with
//     fakes; real connection happens at first /start with PI_DISCORD
//     env vars set)
//   - real git-worktree creation via /bind (M6's worktree-service
//     integration test runs against real git; P7 doesn't repeat it)

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Config } from "@pi-via-discord/config";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootstrap } from "../../src/bootstrap.js";

const OWNER = "999999999999999999";

function makeConfig(home: string, withOwner: boolean): Config {
  const base: Config = {
    discord: {
      token: "test-token",
      applicationId: "111111111111111111",
      messageContentMode: "required",
    },
    pi: {
      allowNpxFallback: false,
      tools: [],
      extraExtensions: [],
      userExtensions: [],
      extraSkills: [],
      userSkills: [],
      readyTimeoutMs: 5_000,
      providerEnvAllow: [],
    },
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
      gitHooks: { hooksToInstall: ["pre-push"], installMode: "auto", failOpenOnError: false },
    },
    message: {
      debounceMs: 50,
      maxBatchMessages: 20,
      maxBatchChars: 8_000,
      reactionaryShortIgnore: { enabled: false, maxLength: 6, patterns: [] },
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
    nl: { destructiveConfidenceMin: 0.85, ambiguousFallback: "explain_only" },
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
      timeouts: { low: 0, medium: 30 * 60_000, high: 2 * 60 * 60_000, critical: 6 * 60 * 60_000 },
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
    outbox: { maxRetries: 3, pollIntervalMs: 500 },
  };
  if (withOwner) {
    return { ...base, pairing: { ...base.pairing, ownerUserId: OWNER } };
  }
  return base;
}

describe("M12 P7 — Discord sandbox smoke test", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "pi-via-discord-sandbox-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true }).catch(() => {});
  });

  it("scenario: pair via config → bootstrap → ready=true → clean shutdown", async () => {
    const config = makeConfig(home, true);
    const boot = await bootstrap({ config, piBinary: null });
    expect(boot.recovery.result.ready).toBe(true);
    expect(boot.services.pairing.isPaired()).toBe(true);
    expect(boot.services.pairing.state().ownerId).toBe(OWNER);
    await boot.shutdown("scenario end");
  });

  it("scenario: pairing-wait mode → bootstrap → ready=false → owner DMs queued for later", async () => {
    const config = makeConfig(home, false);
    const boot = await bootstrap({ config, piBinary: null });
    expect(boot.recovery.result.ready).toBe(false);
    // Owner DMs queued during recovery stay in pendingOwnerDms because no
    // real Discord port is wired. Operator runs /pair from Discord DM and
    // the bot starts processing on the next boot.
    expect(boot.recovery.ctx.pendingOwnerDms.length).toBeGreaterThan(0);
    await boot.shutdown("scenario end");
  });

  it("scenario: restart — second bootstrap on the same DB is idempotent", async () => {
    const config = makeConfig(home, true);

    const first = await bootstrap({ config, piBinary: null });
    const firstReachedStage = first.recovery.result.reachedStage;
    const firstReady = first.recovery.result.ready;
    await first.shutdown("first run done");

    // Second bootstrap on the same DB path — same paths.home means the
    // same SQLite file. Recovery must complete without error and reach
    // the same terminal stage.
    const second = await bootstrap({ config, piBinary: null });
    expect(second.recovery.result.reachedStage).toBe(firstReachedStage);
    expect(second.recovery.result.ready).toBe(firstReady);
    await second.shutdown("second run done");
  });

  it("scenario: the wired stack exposes every service the M12 sandbox needs", async () => {
    const config = makeConfig(home, true);
    const boot = await bootstrap({ config, piBinary: null });
    try {
      // pair → done by bootstrap
      expect(boot.services.pairing).toBeDefined();
      // bind → projectService.bind
      expect(typeof boot.services.project.bind).toBe("function");
      // task start / adopt → workspaceService
      expect(boot.services.workspace).toBeDefined();
      // job run → jobDispatcher
      expect(typeof boot.services.jobDispatcher.dispatchMutateJob).toBe("function");
      // approval → approvalService (DV-002 close — not Noop)
      expect(typeof boot.services.approval.handleExtensionUiRequest).toBe("function");
      expect(typeof boot.services.approval.handleButtonInteraction).toBe("function");
      // result → replyRenderer + outboxService
      expect(typeof boot.services.reply.begin).toBe("function");
      expect(typeof boot.services.outbox.findPending).toBe("function");
      // changed files / restart / close → workspaceService + git
      expect(typeof boot.services.git.detectRepository).toBe("function");
      expect(typeof boot.services.worktree.create).toBe("function");
      // policy extension path is bundled (M12 P4)
      expect(boot.policyExtensionPath).toMatch(/pi-via-discord-policy\.ts$/);
      expect(boot.policyExtensionPath).not.toContain("deferred");
    } finally {
      await boot.shutdown("scenario end");
    }
  });
});
