import { describe, expect, it } from "vitest";
import { createCommitAuthorBuilder } from "../../src/index.js";

describe("createCommitAuthorBuilder", () => {
  it("returns empty env for mode=user", () => {
    const b = createCommitAuthorBuilder({
      mode: "user",
      botIdentity: { name: "bot", email: "bot@x" },
      discordUserMapping: {},
      trailer: { enabled: false },
    });
    expect(b.build({ requestedBy: "u1", workspaceId: "w1" })).toEqual({});
  });

  it("uses bot identity for mode=bot", () => {
    const b = createCommitAuthorBuilder({
      mode: "bot",
      botIdentity: { name: "bot", email: "bot@x" },
      discordUserMapping: {},
      trailer: { enabled: false },
    });
    expect(b.build({ requestedBy: "u1", workspaceId: "w1" })).toEqual({
      GIT_AUTHOR_NAME: "bot",
      GIT_AUTHOR_EMAIL: "bot@x",
      GIT_COMMITTER_NAME: "bot",
      GIT_COMMITTER_EMAIL: "bot@x",
    });
  });

  it("looks up mapping for discord_user mode", () => {
    const b = createCommitAuthorBuilder({
      mode: "discord_user",
      botIdentity: { name: "bot", email: "bot@x" },
      discordUserMapping: {
        "u-known": { name: "Alice", email: "alice@example.com" },
      },
      trailer: { enabled: false },
    });
    const env = b.build({ requestedBy: "u-known", workspaceId: "w1" });
    expect(env.GIT_AUTHOR_NAME).toBe("Alice");
    expect(env.GIT_AUTHOR_EMAIL).toBe("alice@example.com");
  });

  it("falls back to empty env when discord user is not mapped", () => {
    const b = createCommitAuthorBuilder({
      mode: "discord_user",
      botIdentity: { name: "bot", email: "bot@x" },
      discordUserMapping: {},
      trailer: { enabled: false },
    });
    expect(b.build({ requestedBy: "u-unknown", workspaceId: "w1" })).toEqual({});
  });

  it("returns trailer text when enabled", () => {
    const b = createCommitAuthorBuilder({
      mode: "user",
      botIdentity: { name: "bot", email: "bot@x" },
      discordUserMapping: {},
      trailer: { enabled: true },
    });
    const t = b.buildTrailer({
      workspaceName: "ws1",
      jobId: "job1",
      requestedBy: "u1",
    });
    expect(t).toContain("Pi-Discord-Workspace: ws1");
    expect(t).toContain("Pi-Discord-Job: job1");
    expect(t).toContain("Pi-Discord-Requested-By: u1");
  });

  it("returns empty trailer when disabled", () => {
    const b = createCommitAuthorBuilder({
      mode: "user",
      botIdentity: { name: "bot", email: "bot@x" },
      discordUserMapping: {},
      trailer: { enabled: false },
    });
    expect(b.buildTrailer({ workspaceName: "w", jobId: "j", requestedBy: "u" })).toBe("");
  });
});
