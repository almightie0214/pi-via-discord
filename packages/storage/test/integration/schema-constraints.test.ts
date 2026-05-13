import { describe, expect, it } from "vitest";
import {
  InvalidStateTransitionError,
  createInboxRepo,
  createProjectRepo,
  createWorkspaceRepo,
} from "../../src/index.js";
import { makeTestDb } from "../helpers/make-test-db.js";

describe("schema constraints — acceptance gate A2", () => {
  it("rejects invalid workspace status via CHECK", async () => {
    const handle = await makeTestDb();
    try {
      expect(() =>
        handle.db
          .prepare<
            [
              string,
              string,
              string,
              string,
              string,
              string,
              string,
              string,
              string,
              string,
              string,
              string,
            ]
          >(
            `INSERT INTO workspaces (id, project_id, thread_id, thread_name, branch_name,
                worktree_path, base_branch, status, origin, created_by, created_at, updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            "ws_bad",
            "proj_x",
            "thread_x",
            "name",
            "branch",
            "/tmp/wt",
            "main",
            "totally_invalid_status",
            "task_start",
            "user",
            new Date().toISOString(),
            new Date().toISOString(),
          ),
      ).toThrowError(/CHECK constraint failed/);
    } finally {
      await handle.cleanup();
    }
  });

  it("rejects invalid inbox lane via CHECK", async () => {
    const handle = await makeTestDb();
    try {
      expect(() =>
        handle.db
          .prepare<[string, string, string, string, string, string]>(
            `INSERT INTO inbox (discord_message_id, thread_id, author_id, content, lane, received_at)
               VALUES (?,?,?,?,?,?)`,
          )
          .run("123", "t1", "u1", "hi", "question", new Date().toISOString()),
      ).toThrowError(/CHECK constraint failed/);
    } finally {
      await handle.cleanup();
    }
  });

  it("rejects invalid approval risk via CHECK", async () => {
    const handle = await makeTestDb();
    try {
      expect(() =>
        handle.db
          .prepare<
            [string, string, string, string, string, string, string, string, string, string]
          >(
            `INSERT INTO approvals (id, workspace_id, action, risk, action_fingerprint,
                normalized_args_json, nonce, status, requested_at, timeout_at)
               VALUES (?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            "a1",
            "ws_x",
            "git.push",
            "extreme", // invalid
            "fp",
            "{}",
            "nonce1",
            "pending",
            new Date().toISOString(),
            new Date().toISOString(),
          ),
      ).toThrowError(/CHECK constraint failed/);
    } finally {
      await handle.cleanup();
    }
  });

  it("transition out of non-matching state is rejected by repo (UPDATE ... WHERE status = expected)", async () => {
    const handle = await makeTestDb();
    try {
      const projects = createProjectRepo(handle.db);
      const workspaces = createWorkspaceRepo(handle.db);
      const project = projects.insert({
        guildId: "g1",
        channelId: "c1",
        name: "p",
        repoPath: "/tmp/repo",
      });
      const ws = workspaces.insertCreating({
        projectId: project.id,
        threadId: "t1",
        threadName: "n",
        branchName: "b",
        worktreePath: "/tmp/wt",
        baseBranch: "main",
        origin: "task_start",
        createdBy: "u1",
      });
      if (ws === null) throw new Error("expected workspace to be inserted");
      // creating → active OK
      workspaces.transitionToActive(ws.id);
      // active → active again is NOT a valid creating → active transition
      expect(() => workspaces.transitionToActive(ws.id)).toThrow(InvalidStateTransitionError);
    } finally {
      await handle.cleanup();
    }
  });

  it("FK violation: inserting workspace with unknown project is rejected", async () => {
    const handle = await makeTestDb();
    try {
      // workspaces inherit FK to projects, and `creating` lock is per-thread.
      const workspaces = createWorkspaceRepo(handle.db);
      expect(() =>
        workspaces.insertCreating({
          projectId: "nonexistent_project",
          threadId: "t1",
          threadName: "n",
          branchName: "b",
          worktreePath: "/tmp/wt",
          baseBranch: "main",
          origin: "task_start",
          createdBy: "u1",
        }),
      ).toThrowError(/FOREIGN KEY/);
    } finally {
      await handle.cleanup();
    }
  });

  it("inbox PK idempotency (same discord_message_id is no-op)", async () => {
    const handle = await makeTestDb();
    try {
      const inbox = createInboxRepo(handle.db);
      const first = inbox.insertIfAbsent({
        discordMessageId: "msg1",
        threadId: "t1",
        authorId: "u1",
        content: "hi",
        lane: "read",
      });
      expect(first.inserted).toBe(true);
      const second = inbox.insertIfAbsent({
        discordMessageId: "msg1",
        threadId: "t1",
        authorId: "u1",
        content: "different content",
        lane: "control",
      });
      expect(second.inserted).toBe(false);
      expect(second.row.content).toBe("hi"); // original kept
    } finally {
      await handle.cleanup();
    }
  });
});
