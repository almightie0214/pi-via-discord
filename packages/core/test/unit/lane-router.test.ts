import type { Config } from "@pi-via-discord/config";
import { createNoopLogger } from "@pi-via-discord/observability";
import type { WorkspaceRow } from "@pi-via-discord/storage";
import { describe, expect, it } from "vitest";
import {
  createLaneRouter,
  type NLClassification,
} from "../../src/message-pipeline/index.js";

const stubConfig: Partial<Config> = {};
const router = createLaneRouter({
  config: stubConfig as Config,
  logger: createNoopLogger(),
});

function nl(
  partial: Partial<NLClassification> & { lane: NLClassification["lane"] },
): NLClassification {
  return {
    lane: partial.lane,
    matched: partial.matched ?? null,
    affirmative: partial.affirmative ?? true,
    hasNegation: partial.hasNegation ?? false,
    containsDestructiveVerb: partial.containsDestructiveVerb ?? false,
    fallback: partial.fallback ?? "none",
    reason: partial.reason ?? "affirmative",
    ...(partial.commandAlias ? { commandAlias: partial.commandAlias } : {}),
  };
}

function ws(status: WorkspaceRow["status"]): WorkspaceRow {
  return {
    id: "ws-1",
    projectId: "p-1",
    threadId: "t-1",
    threadName: "n",
    branchName: "discord/t1-x",
    worktreePath: "",
    baseBranch: "main",
    status,
    quarantineReason: null,
    origin: "task_start",
    ignoredMessageCount: 0,
    piSessionId: null,
    baselineCommit: null,
    lastIntegrityCheckAt: null,
    lastJobFinishedAt: null,
    externalChanges: false,
    externalChangesDetectedAt: null,
    createdBy: "u-1",
    createdAt: "2026-05-12T00:00:00.000Z",
    updatedAt: "2026-05-12T00:00:00.000Z",
  };
}

const msg = {
  messageId: "100",
  channelId: "t-1",
  channelType: "THREAD_PUBLIC",
  parentChannelId: null,
  guildId: null,
  authorId: "u-1",
  isBot: false,
  isWebhook: false,
  content: "x",
  attachments: [],
  mentionsBot: false,
} as const;

describe("LaneRouter", () => {
  it("passes through the NL lane when workspace is active", () => {
    const out = router.route({
      msg,
      nl: nl({ lane: "mutate", commandAlias: { command: "git.push", args: {} } }),
      workspace: ws("active"),
      role: "owner",
    });
    expect(out.lane).toBe("mutate");
    expect(out.commandAlias?.command).toBe("git.push");
  });

  it("returns workspace_not_active when status is not active", () => {
    const out = router.route({
      msg,
      nl: nl({ lane: "mutate" }),
      workspace: ws("closed"),
      role: "owner",
    });
    expect(out.lane).toBe("ignored");
    expect(out.ignoreReason).toBe("workspace_not_active");
  });

  it("returns workspace_ignored when status is ignored", () => {
    const out = router.route({
      msg,
      nl: nl({ lane: "mutate" }),
      workspace: ws("ignored"),
      role: "owner",
    });
    expect(out.lane).toBe("ignored");
    expect(out.ignoreReason).toBe("workspace_ignored");
  });

  it("blocks mutate for viewer role", () => {
    const out = router.route({
      msg,
      nl: nl({ lane: "mutate" }),
      workspace: ws("active"),
      role: "viewer",
    });
    expect(out.lane).toBe("ignored");
    expect(out.ignoreReason).toBe("unauthorized_user");
  });

  it("allows read lane for viewer role", () => {
    const out = router.route({
      msg,
      nl: nl({ lane: "read" }),
      workspace: ws("active"),
      role: "viewer",
    });
    expect(out.lane).toBe("read");
  });

  it("propagates lane=ignored as lane_negation", () => {
    const out = router.route({
      msg,
      nl: nl({
        lane: "ignored",
        hasNegation: true,
        affirmative: false,
        commandAlias: { command: "git.push", args: {} },
      }),
      workspace: ws("active"),
      role: "owner",
    });
    expect(out.lane).toBe("ignored");
    expect(out.ignoreReason).toBe("lane_negation");
    expect(out.commandAlias?.command).toBe("git.push");
  });

  it("flags riskRaised when nl.fallback === 'raise_risk'", () => {
    const out = router.route({
      msg,
      nl: nl({
        lane: "mutate",
        fallback: "raise_risk",
        containsDestructiveVerb: true,
      }),
      workspace: ws("active"),
      role: "owner",
    });
    expect(out.lane).toBe("mutate");
    expect(out.riskRaised).toBe(true);
  });
});
