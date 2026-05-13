import { ulid } from "ulid";
import type { Database } from "../db.js";
import { InvalidStateTransitionError, WorkspaceNotFoundError } from "../errors.js";

export type WorkspaceStatus =
  | "creating"
  | "active"
  | "failed_create"
  | "closed"
  | "quarantined"
  | "orphaned"
  | "ignored";

export type WorkspaceOrigin = "task_start" | "adopt" | "re_adopt";

interface WorkspaceRowDb {
  id: string;
  project_id: string;
  thread_id: string;
  thread_name: string;
  branch_name: string;
  worktree_path: string;
  base_branch: string;
  status: string;
  quarantine_reason: string | null;
  origin: string;
  ignored_message_count: number;
  pi_session_id: string | null;
  baseline_commit: string | null;
  last_integrity_check_at: string | null;
  last_job_finished_at: string | null;
  external_changes: number;
  external_changes_detected_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceRow {
  id: string;
  projectId: string;
  threadId: string;
  threadName: string;
  branchName: string;
  worktreePath: string;
  baseBranch: string;
  status: WorkspaceStatus;
  quarantineReason: string | null;
  origin: WorkspaceOrigin;
  ignoredMessageCount: number;
  piSessionId: string | null;
  baselineCommit: string | null;
  lastIntegrityCheckAt: string | null;
  lastJobFinishedAt: string | null;
  externalChanges: boolean;
  externalChangesDetectedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceCreatingInsert {
  id?: string;
  projectId: string;
  threadId: string;
  threadName: string;
  branchName: string;
  worktreePath: string;
  baseBranch: string;
  origin: WorkspaceOrigin;
  createdBy: string;
}

export interface WorkspaceIgnoredInsert {
  id?: string;
  projectId: string;
  threadId: string;
  threadName: string;
  createdBy: string;
}

export type TryInsertCreatingResult =
  | { acquired: true; row: WorkspaceRow }
  | { acquired: false; row: WorkspaceRow };

export interface UpdateGitBindingPatch {
  worktreePath: string;
  branchName: string;
  baselineCommit: string;
  externalChanges: boolean;
  lastIntegrityCheckAt: string;
}

export interface MarkExternalChangesPatch {
  detectedAt: string;
  lastIntegrityCheckAt: string;
}

export interface ClearExternalChangesPatch {
  lastIntegrityCheckAt: string;
}

export interface WorkspaceListOptions {
  readonly projectId?: string;
  readonly statuses?: readonly WorkspaceStatus[];
  readonly limit?: number;
  readonly order?: "updated_desc" | "created_desc";
}

export interface WorkspaceRepo {
  /**
   * Idempotency lock — docs/02-storage-spec.md §7.3. Inserts a row in
   * `creating` state. Returns null when another caller already inserted a
   * row for the same (project_id, thread_id); the caller looks up that
   * existing row to decide its action.
   */
  insertCreating(input: WorkspaceCreatingInsert): WorkspaceRow | null;
  /** docs/05-workspace-spec.md §2.1. Idempotent insert that returns existing row on conflict. */
  tryInsertCreating(input: WorkspaceCreatingInsert): TryInsertCreatingResult;
  insertIgnored(input: WorkspaceIgnoredInsert): WorkspaceRow;
  getById(id: string): WorkspaceRow | null;
  getByThread(projectId: string, threadId: string): WorkspaceRow | null;
  getByThreadId(threadId: string): WorkspaceRow | null;
  listByProject(projectId: string): WorkspaceRow[];
  listByStatus(status: WorkspaceStatus): WorkspaceRow[];
  findByStatus(statuses: readonly WorkspaceStatus[]): WorkspaceRow[];
  countByProjectId(projectId: string): number;
  countByStatus(statuses: readonly WorkspaceStatus[]): number;
  countByStatusForProject(projectId: string): Partial<Record<WorkspaceStatus, number>>;
  list(opts: WorkspaceListOptions): WorkspaceRow[];

  transitionToActive(id: string): void;
  transitionToFailedCreate(id: string, reason: string): void;
  transitionToClosed(id: string): void;
  transitionToQuarantined(id: string, reason: string): void;
  transitionToOrphaned(id: string, reason?: string): void;
  transitionToIgnored(id: string): void;
  resetToCreating(id: string, patch: { quarantineReason: null }): void;

  updateBaselineCommit(id: string, commit: string): void;
  updateLastJobFinishedAt(id: string, ts: string): void;
  updatePiSessionId(id: string, sessionId: string): void;
  updateGitBinding(id: string, patch: UpdateGitBindingPatch): void;
  updateThreadName(id: string, threadName: string): void;
  markExternalChanges(id: string, patch: MarkExternalChangesPatch): void;
  clearExternalChanges(id: string, patch: ClearExternalChangesPatch): void;
  setExternalChanges(id: string, present: boolean): void;
  incrementIgnoredMessageCount(id: string): void;
}

function rowFromDb(r: WorkspaceRowDb): WorkspaceRow {
  return {
    id: r.id,
    projectId: r.project_id,
    threadId: r.thread_id,
    threadName: r.thread_name,
    branchName: r.branch_name,
    worktreePath: r.worktree_path,
    baseBranch: r.base_branch,
    status: r.status as WorkspaceStatus,
    quarantineReason: r.quarantine_reason,
    origin: r.origin as WorkspaceOrigin,
    ignoredMessageCount: r.ignored_message_count,
    piSessionId: r.pi_session_id,
    baselineCommit: r.baseline_commit,
    lastIntegrityCheckAt: r.last_integrity_check_at,
    lastJobFinishedAt: r.last_job_finished_at,
    externalChanges: r.external_changes === 1,
    externalChangesDetectedAt: r.external_changes_detected_at,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function createWorkspaceRepo(db: Database): WorkspaceRepo {
  const stmtInsertCreating = db.prepare<
    [string, string, string, string, string, string, string, string, string, string, string]
  >(
    `INSERT INTO workspaces (id, project_id, thread_id, thread_name, branch_name,
        worktree_path, base_branch, status, origin, created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,'creating',?,?,?,?)
     ON CONFLICT(project_id, thread_id) DO NOTHING`,
  );
  const stmtGetById = db.prepare<[string], WorkspaceRowDb>("SELECT * FROM workspaces WHERE id = ?");
  const stmtGetByThread = db.prepare<[string, string], WorkspaceRowDb>(
    "SELECT * FROM workspaces WHERE project_id = ? AND thread_id = ?",
  );
  const stmtListByProject = db.prepare<[string], WorkspaceRowDb>(
    "SELECT * FROM workspaces WHERE project_id = ?",
  );
  const stmtListByStatus = db.prepare<[string], WorkspaceRowDb>(
    "SELECT * FROM workspaces WHERE status = ?",
  );
  const stmtGetByThreadId = db.prepare<[string], WorkspaceRowDb>(
    "SELECT * FROM workspaces WHERE thread_id = ? LIMIT 1",
  );
  const stmtInsertIgnored = db.prepare<[string, string, string, string, string, string, string]>(
    `INSERT INTO workspaces (id, project_id, thread_id, thread_name, branch_name,
        worktree_path, base_branch, status, origin, created_by, created_at, updated_at)
       VALUES (?,?,?,?,'','','','ignored','adopt',?,?,?)`,
  );
  const stmtUpdateGitBinding = db.prepare<[string, string, string, number, string, string, string]>(
    `UPDATE workspaces
        SET worktree_path = ?, branch_name = ?, baseline_commit = ?,
            external_changes = ?, last_integrity_check_at = ?, updated_at = ?
      WHERE id = ?`,
  );
  const stmtUpdateThreadName = db.prepare<[string, string, string]>(
    "UPDATE workspaces SET thread_name = ?, updated_at = ? WHERE id = ?",
  );
  const stmtMarkExternalChanges = db.prepare<[string, string, string, string]>(
    "UPDATE workspaces SET external_changes = 1, external_changes_detected_at = ?, last_integrity_check_at = ?, updated_at = ? WHERE id = ?",
  );
  const stmtClearExternalChanges = db.prepare<[string, string, string]>(
    "UPDATE workspaces SET external_changes = 0, external_changes_detected_at = NULL, last_integrity_check_at = ?, updated_at = ? WHERE id = ?",
  );
  const stmtResetToCreating = db.prepare<[string, string]>(
    "UPDATE workspaces SET status = 'creating', quarantine_reason = NULL, updated_at = ? WHERE id = ?",
  );
  const stmtUpdateStatusToOrphanedWithReason = db.prepare<[string | null, string, string]>(
    "UPDATE workspaces SET status = 'orphaned', quarantine_reason = ?, updated_at = ? WHERE id = ?",
  );

  const stmtUpdateStatus = db.prepare<[string, string, string, string]>(
    "UPDATE workspaces SET status = ?, updated_at = ? WHERE id = ? AND status = ?",
  );
  const stmtUpdateStatusWithReason = db.prepare<[string, string, string, string, string]>(
    "UPDATE workspaces SET status = ?, quarantine_reason = ?, updated_at = ? WHERE id = ? AND status = ?",
  );
  const stmtUpdateBaseline = db.prepare<[string, string, string]>(
    "UPDATE workspaces SET baseline_commit = ?, updated_at = ? WHERE id = ?",
  );
  const stmtUpdateLastJobFinished = db.prepare<[string, string, string]>(
    "UPDATE workspaces SET last_job_finished_at = ?, updated_at = ? WHERE id = ?",
  );
  const stmtUpdatePiSession = db.prepare<[string, string, string]>(
    "UPDATE workspaces SET pi_session_id = ?, updated_at = ? WHERE id = ?",
  );
  const stmtSetExternalChanges = db.prepare<[number, string | null, string, string]>(
    "UPDATE workspaces SET external_changes = ?, external_changes_detected_at = ?, updated_at = ? WHERE id = ?",
  );
  const stmtIncrementIgnored = db.prepare<[string, string]>(
    "UPDATE workspaces SET ignored_message_count = ignored_message_count + 1, updated_at = ? WHERE id = ?",
  );
  const stmtCountByProject = db.prepare<[string], { c: number }>(
    "SELECT COUNT(*) AS c FROM workspaces WHERE project_id = ?",
  );
  const stmtCountByStatusForProject = db.prepare<[string], { status: string; c: number }>(
    "SELECT status, COUNT(*) AS c FROM workspaces WHERE project_id = ? GROUP BY status",
  );

  function transition(id: string, from: WorkspaceStatus, to: WorkspaceStatus): void {
    const r = stmtUpdateStatus.run(to, new Date().toISOString(), id, from);
    if (r.changes === 0) {
      throw new InvalidStateTransitionError(
        `workspace ${id} not in ${from} state (cannot transition to ${to})`,
      );
    }
  }

  return {
    insertCreating(input) {
      const id = input.id ?? ulid();
      const now = new Date().toISOString();
      const r = stmtInsertCreating.run(
        id,
        input.projectId,
        input.threadId,
        input.threadName,
        input.branchName,
        input.worktreePath,
        input.baseBranch,
        input.origin,
        input.createdBy,
        now,
        now,
      );
      if (r.changes === 0) return null;
      const row = stmtGetById.get(id);
      return row === undefined ? null : rowFromDb(row);
    },
    tryInsertCreating(input) {
      const id = input.id ?? ulid();
      const now = new Date().toISOString();
      const r = stmtInsertCreating.run(
        id,
        input.projectId,
        input.threadId,
        input.threadName,
        input.branchName,
        input.worktreePath,
        input.baseBranch,
        input.origin,
        input.createdBy,
        now,
        now,
      );
      if (r.changes !== 0) {
        const row = stmtGetById.get(id);
        if (row === undefined) {
          throw new WorkspaceNotFoundError(`tryInsertCreating: row not found after insert (${id})`);
        }
        return { acquired: true, row: rowFromDb(row) };
      }
      const existing = stmtGetByThread.get(input.projectId, input.threadId);
      if (existing === undefined) {
        throw new WorkspaceNotFoundError(
          `tryInsertCreating: conflict but no existing row (${input.projectId}, ${input.threadId})`,
        );
      }
      return { acquired: false, row: rowFromDb(existing) };
    },
    insertIgnored(input) {
      const id = input.id ?? ulid();
      const now = new Date().toISOString();
      stmtInsertIgnored.run(
        id,
        input.projectId,
        input.threadId,
        input.threadName,
        input.createdBy,
        now,
        now,
      );
      const row = stmtGetById.get(id);
      if (row === undefined) {
        throw new WorkspaceNotFoundError(`insertIgnored: row not found after insert (${id})`);
      }
      return rowFromDb(row);
    },
    getByThreadId(threadId) {
      const r = stmtGetByThreadId.get(threadId);
      return r === undefined ? null : rowFromDb(r);
    },
    findByStatus(statuses) {
      if (statuses.length === 0) return [];
      const placeholders = statuses.map(() => "?").join(",");
      const rows = db
        .prepare<unknown[], WorkspaceRowDb>(
          `SELECT * FROM workspaces WHERE status IN (${placeholders})`,
        )
        .all(...(statuses as unknown[]));
      return rows.map(rowFromDb);
    },
    countByStatus(statuses) {
      if (statuses.length === 0) return 0;
      const placeholders = statuses.map(() => "?").join(",");
      const r = db
        .prepare<unknown[], { c: number }>(
          `SELECT COUNT(*) AS c FROM workspaces WHERE status IN (${placeholders})`,
        )
        .get(...(statuses as unknown[]));
      return r?.c ?? 0;
    },
    list(opts) {
      const wheres: string[] = [];
      const args: unknown[] = [];
      if (opts.projectId !== undefined) {
        wheres.push("project_id = ?");
        args.push(opts.projectId);
      }
      if (opts.statuses !== undefined && opts.statuses.length > 0) {
        const placeholders = opts.statuses.map(() => "?").join(",");
        wheres.push(`status IN (${placeholders})`);
        for (const s of opts.statuses) args.push(s);
      }
      const whereClause = wheres.length > 0 ? `WHERE ${wheres.join(" AND ")}` : "";
      const orderClause =
        opts.order === "created_desc" ? "ORDER BY created_at DESC" : "ORDER BY updated_at DESC";
      const limit = opts.limit && opts.limit > 0 ? opts.limit : 100;
      args.push(limit);
      const sql = `SELECT * FROM workspaces ${whereClause} ${orderClause} LIMIT ?`;
      const rows = db.prepare<unknown[], WorkspaceRowDb>(sql).all(...args);
      return rows.map(rowFromDb);
    },
    getById(id) {
      const r = stmtGetById.get(id);
      return r === undefined ? null : rowFromDb(r);
    },
    getByThread(projectId, threadId) {
      const r = stmtGetByThread.get(projectId, threadId);
      return r === undefined ? null : rowFromDb(r);
    },
    listByProject(projectId) {
      return stmtListByProject.all(projectId).map(rowFromDb);
    },
    listByStatus(status) {
      return stmtListByStatus.all(status).map(rowFromDb);
    },
    countByProjectId(projectId) {
      return stmtCountByProject.get(projectId)?.c ?? 0;
    },
    countByStatusForProject(projectId) {
      const out: Partial<Record<WorkspaceStatus, number>> = {};
      for (const row of stmtCountByStatusForProject.all(projectId)) {
        out[row.status as WorkspaceStatus] = row.c;
      }
      return out;
    },
    transitionToActive(id) {
      transition(id, "creating", "active");
    },
    transitionToFailedCreate(id, reason) {
      const r = stmtUpdateStatusWithReason.run(
        "failed_create",
        reason,
        new Date().toISOString(),
        id,
        "creating",
      );
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `workspace ${id} not in creating state (cannot transition to failed_create)`,
        );
      }
    },
    transitionToClosed(id) {
      transition(id, "active", "closed");
    },
    transitionToQuarantined(id, reason) {
      const now = new Date().toISOString();
      const r = db
        .prepare<[string, string, string, string]>(
          "UPDATE workspaces SET status = 'quarantined', quarantine_reason = ?, updated_at = ? WHERE id = ? AND status IN (?, 'creating')",
        )
        .run(reason, now, id, "active");
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `workspace ${id} cannot transition to quarantined from current status`,
        );
      }
    },
    transitionToOrphaned(id, reason) {
      const now = new Date().toISOString();
      const r = stmtUpdateStatusToOrphanedWithReason.run(reason ?? null, now, id);
      if (r.changes === 0) {
        throw new WorkspaceNotFoundError(`workspace ${id} not found`);
      }
    },
    transitionToIgnored(id) {
      transition(id, "creating", "ignored");
    },
    resetToCreating(id, _patch) {
      const r = stmtResetToCreating.run(new Date().toISOString(), id);
      if (r.changes === 0) {
        throw new WorkspaceNotFoundError(`workspace ${id} not found`);
      }
    },
    updateBaselineCommit(id, commit) {
      const r = stmtUpdateBaseline.run(commit, new Date().toISOString(), id);
      if (r.changes === 0) {
        throw new WorkspaceNotFoundError(`workspace ${id} not found`);
      }
    },
    updateLastJobFinishedAt(id, ts) {
      const r = stmtUpdateLastJobFinished.run(ts, new Date().toISOString(), id);
      if (r.changes === 0) {
        throw new WorkspaceNotFoundError(`workspace ${id} not found`);
      }
    },
    updatePiSessionId(id, sessionId) {
      const r = stmtUpdatePiSession.run(sessionId, new Date().toISOString(), id);
      if (r.changes === 0) {
        throw new WorkspaceNotFoundError(`workspace ${id} not found`);
      }
    },
    setExternalChanges(id, present) {
      const now = new Date().toISOString();
      const detected = present ? now : null;
      const r = stmtSetExternalChanges.run(present ? 1 : 0, detected, now, id);
      if (r.changes === 0) {
        throw new WorkspaceNotFoundError(`workspace ${id} not found`);
      }
    },
    updateGitBinding(id, patch) {
      const now = new Date().toISOString();
      const r = stmtUpdateGitBinding.run(
        patch.worktreePath,
        patch.branchName,
        patch.baselineCommit,
        patch.externalChanges ? 1 : 0,
        patch.lastIntegrityCheckAt,
        now,
        id,
      );
      if (r.changes === 0) {
        throw new WorkspaceNotFoundError(`workspace ${id} not found`);
      }
    },
    updateThreadName(id, threadName) {
      const r = stmtUpdateThreadName.run(threadName, new Date().toISOString(), id);
      if (r.changes === 0) {
        throw new WorkspaceNotFoundError(`workspace ${id} not found`);
      }
    },
    markExternalChanges(id, patch) {
      const r = stmtMarkExternalChanges.run(
        patch.detectedAt,
        patch.lastIntegrityCheckAt,
        new Date().toISOString(),
        id,
      );
      if (r.changes === 0) {
        throw new WorkspaceNotFoundError(`workspace ${id} not found`);
      }
    },
    clearExternalChanges(id, patch) {
      const r = stmtClearExternalChanges.run(
        patch.lastIntegrityCheckAt,
        new Date().toISOString(),
        id,
      );
      if (r.changes === 0) {
        throw new WorkspaceNotFoundError(`workspace ${id} not found`);
      }
    },
    incrementIgnoredMessageCount(id) {
      const r = stmtIncrementIgnored.run(new Date().toISOString(), id);
      if (r.changes === 0) {
        throw new WorkspaceNotFoundError(`workspace ${id} not found`);
      }
    },
  };
}
