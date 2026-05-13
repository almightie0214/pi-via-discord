import { ulid } from "ulid";
import type { Database } from "../db.js";
import { InvalidStateTransitionError, JobNotFoundError } from "../errors.js";

export type JobStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "success"
  | "failed"
  | "cancelled"
  | "timed_out";

interface JobRowDb {
  id: string;
  workspace_id: string;
  discord_message_id: string | null;
  requested_by: string;
  command: string;
  prompt_summary: string | null;
  status: string;
  child_pid: number | null;
  child_start_time: string | null;
  process_handle_json: string | null;
  cleanup_uncertain: number;
  baseline_commit: string | null;
  started_at: string | null;
  finished_at: string | null;
  exit_code: number | null;
  termination_reason: string | null;
  log_path: string;
}

export interface JobRow {
  id: string;
  workspaceId: string;
  discordMessageId: string | null;
  requestedBy: string;
  command: string;
  promptSummary: string | null;
  status: JobStatus;
  childPid: number | null;
  childStartTime: string | null;
  processHandleJson: string | null;
  cleanupUncertain: boolean;
  baselineCommit: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  terminationReason: string | null;
  logPath: string;
}

export interface JobInsert {
  id?: string;
  workspaceId: string;
  discordMessageId?: string | null;
  requestedBy: string;
  command: string;
  promptSummary?: string | null;
  logPath: string;
}

export interface JobRepo {
  insert(input: JobInsert): JobRow;
  getById(id: string): JobRow | null;
  listByWorkspace(workspaceId: string): JobRow[];
  listRunning(workspaceId?: string): JobRow[];
  listUnfinished(): JobRow[];
  /** docs/05-workspace-spec.md §2 — first non-terminal job for the workspace. */
  findActiveByWorkspace(workspaceId: string): JobRow | null;
  /** docs/05-workspace-spec.md §2 — most recently inserted job for the workspace. */
  lastForWorkspace(workspaceId: string): JobRow | null;
  /** docs/14-recovery-spec.md §4.2.5 — rows that may have a surviving child pid. */
  findOrphanCandidates(): JobRow[];
  /** Most recent activity timestamp for any job whose workspace belongs to the given project. */
  lastActivityForProject(projectId: string): string | null;

  transitionToRunning(id: string): void;
  transitionToWaitingApproval(id: string): void;
  transitionFromWaitingApproval(id: string): void;
  finishSuccess(id: string, exitCode: number): void;
  finishFailed(id: string, exitCode: number | null, reason: string): void;
  finishCancelled(id: string, reason: string): void;
  finishTimedOut(id: string): void;

  updateBaselineCommit(id: string, commit: string): void;
  updateChildProcess(id: string, pid: number, startTime: string, processHandleJson: string): void;
  updateCleanupUncertain(id: string, value: boolean): void;
  updateDiscordMessageId(id: string, messageId: string): void;
}

function rowFromDb(r: JobRowDb): JobRow {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    discordMessageId: r.discord_message_id,
    requestedBy: r.requested_by,
    command: r.command,
    promptSummary: r.prompt_summary,
    status: r.status as JobStatus,
    childPid: r.child_pid,
    childStartTime: r.child_start_time,
    processHandleJson: r.process_handle_json,
    cleanupUncertain: r.cleanup_uncertain === 1,
    baselineCommit: r.baseline_commit,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    exitCode: r.exit_code,
    terminationReason: r.termination_reason,
    logPath: r.log_path,
  };
}

export function createJobRepo(db: Database): JobRepo {
  const stmtInsert = db.prepare<
    [string, string, string | null, string, string, string | null, string]
  >(
    `INSERT INTO jobs (id, workspace_id, discord_message_id, requested_by, command,
        prompt_summary, status, log_path)
       VALUES (?,?,?,?,?,?,'queued',?)`,
  );
  const stmtGetById = db.prepare<[string], JobRowDb>("SELECT * FROM jobs WHERE id = ?");
  const stmtListByWorkspace = db.prepare<[string], JobRowDb>(
    "SELECT * FROM jobs WHERE workspace_id = ? ORDER BY id",
  );
  const stmtListRunningAll = db.prepare<[], JobRowDb>(
    "SELECT * FROM jobs WHERE status IN ('queued','running','waiting_approval')",
  );
  const stmtListRunningByWs = db.prepare<[string], JobRowDb>(
    "SELECT * FROM jobs WHERE workspace_id = ? AND status IN ('queued','running','waiting_approval')",
  );
  const stmtListUnfinished = db.prepare<[], JobRowDb>(
    "SELECT * FROM jobs WHERE status IN ('queued','running','waiting_approval')",
  );
  const stmtFindActiveByWorkspace = db.prepare<[string], JobRowDb>(
    "SELECT * FROM jobs WHERE workspace_id = ? AND status IN ('queued','running','waiting_approval') ORDER BY id LIMIT 1",
  );
  const stmtLastForWorkspace = db.prepare<[string], JobRowDb>(
    "SELECT * FROM jobs WHERE workspace_id = ? ORDER BY id DESC LIMIT 1",
  );
  const stmtFindOrphanCandidates = db.prepare<[], JobRowDb>(
    "SELECT * FROM jobs WHERE status IN ('queued','running','waiting_approval') AND child_pid IS NOT NULL",
  );
  const stmtLastActivityForProject = db.prepare<[string], { ts: string | null }>(
    `SELECT MAX(COALESCE(j.finished_at, j.started_at)) AS ts
       FROM jobs j
       JOIN workspaces w ON w.id = j.workspace_id
      WHERE w.project_id = ?`,
  );
  const stmtUpdateStatusFrom = db.prepare<[string, string, string, string]>(
    "UPDATE jobs SET status = ?, started_at = COALESCE(started_at, ?) WHERE id = ? AND status = ?",
  );
  const stmtFinish = db.prepare<[string, string, number | null, string | null, string]>(
    "UPDATE jobs SET status = ?, finished_at = ?, exit_code = ?, termination_reason = ? WHERE id = ? AND status IN ('queued','running','waiting_approval')",
  );
  const stmtUpdateBaseline = db.prepare<[string, string]>(
    "UPDATE jobs SET baseline_commit = ? WHERE id = ?",
  );
  const stmtUpdateChildProcess = db.prepare<[number, string, string, string]>(
    "UPDATE jobs SET child_pid = ?, child_start_time = ?, process_handle_json = ? WHERE id = ?",
  );
  const stmtUpdateCleanupUncertain = db.prepare<[number, string]>(
    "UPDATE jobs SET cleanup_uncertain = ? WHERE id = ?",
  );
  const stmtUpdateDiscordMessageId = db.prepare<[string, string]>(
    "UPDATE jobs SET discord_message_id = ? WHERE id = ?",
  );

  function requireExistingJob(id: string): void {
    if (stmtGetById.get(id) === undefined) {
      throw new JobNotFoundError(`job ${id} not found`);
    }
  }

  return {
    insert(input) {
      const id = input.id ?? ulid();
      stmtInsert.run(
        id,
        input.workspaceId,
        input.discordMessageId ?? null,
        input.requestedBy,
        input.command,
        input.promptSummary ?? null,
        input.logPath,
      );
      const row = stmtGetById.get(id);
      if (row === undefined) {
        throw new JobNotFoundError(`job ${id} inserted but row not found`);
      }
      return rowFromDb(row);
    },
    getById(id) {
      const r = stmtGetById.get(id);
      return r === undefined ? null : rowFromDb(r);
    },
    listByWorkspace(workspaceId) {
      return stmtListByWorkspace.all(workspaceId).map(rowFromDb);
    },
    listRunning(workspaceId) {
      const rows =
        workspaceId === undefined ? stmtListRunningAll.all() : stmtListRunningByWs.all(workspaceId);
      return rows.map(rowFromDb);
    },
    listUnfinished() {
      return stmtListUnfinished.all().map(rowFromDb);
    },
    findActiveByWorkspace(workspaceId) {
      const r = stmtFindActiveByWorkspace.get(workspaceId);
      return r === undefined ? null : rowFromDb(r);
    },
    lastForWorkspace(workspaceId) {
      const r = stmtLastForWorkspace.get(workspaceId);
      return r === undefined ? null : rowFromDb(r);
    },
    findOrphanCandidates() {
      return stmtFindOrphanCandidates.all().map(rowFromDb);
    },
    lastActivityForProject(projectId) {
      return stmtLastActivityForProject.get(projectId)?.ts ?? null;
    },
    transitionToRunning(id) {
      const now = new Date().toISOString();
      const r = stmtUpdateStatusFrom.run("running", now, id, "queued");
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `job ${id} not in queued state (cannot transition to running)`,
        );
      }
    },
    transitionToWaitingApproval(id) {
      const r = stmtUpdateStatusFrom.run(
        "waiting_approval",
        new Date().toISOString(),
        id,
        "running",
      );
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `job ${id} not in running state (cannot transition to waiting_approval)`,
        );
      }
    },
    transitionFromWaitingApproval(id) {
      const r = stmtUpdateStatusFrom.run(
        "running",
        new Date().toISOString(),
        id,
        "waiting_approval",
      );
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(`job ${id} not in waiting_approval state`);
      }
    },
    finishSuccess(id, exitCode) {
      const r = stmtFinish.run("success", new Date().toISOString(), exitCode, null, id);
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `job ${id} cannot transition to success from current state`,
        );
      }
    },
    finishFailed(id, exitCode, reason) {
      const r = stmtFinish.run("failed", new Date().toISOString(), exitCode, reason, id);
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `job ${id} cannot transition to failed from current state`,
        );
      }
    },
    finishCancelled(id, reason) {
      const r = stmtFinish.run("cancelled", new Date().toISOString(), null, reason, id);
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `job ${id} cannot transition to cancelled from current state`,
        );
      }
    },
    finishTimedOut(id) {
      const r = stmtFinish.run("timed_out", new Date().toISOString(), null, "timeout", id);
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `job ${id} cannot transition to timed_out from current state`,
        );
      }
    },
    updateBaselineCommit(id, commit) {
      requireExistingJob(id);
      stmtUpdateBaseline.run(commit, id);
    },
    updateChildProcess(id, pid, startTime, processHandleJson) {
      requireExistingJob(id);
      stmtUpdateChildProcess.run(pid, startTime, processHandleJson, id);
    },
    updateCleanupUncertain(id, value) {
      requireExistingJob(id);
      stmtUpdateCleanupUncertain.run(value ? 1 : 0, id);
    },
    updateDiscordMessageId(id, messageId) {
      requireExistingJob(id);
      stmtUpdateDiscordMessageId.run(messageId, id);
    },
  };
}
