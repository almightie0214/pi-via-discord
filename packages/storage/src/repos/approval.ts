import { ulid } from "ulid";
import type { Database } from "../db.js";
import {
  ApprovalDuplicateNonceError,
  ApprovalNotFoundError,
  InvalidStateTransitionError,
} from "../errors.js";

export type ApprovalRisk = "low" | "medium" | "high" | "critical";
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "superseded";

interface ApprovalRowDb {
  id: string;
  job_id: string | null;
  workspace_id: string;
  action: string;
  risk: string;
  details: string | null;
  action_fingerprint: string;
  normalized_args_json: string;
  target_ref: string | null;
  nonce: string;
  discord_message_id: string | null;
  status: string;
  requested_at: string;
  decided_at: string | null;
  decided_by: string | null;
  timeout_at: string;
}

export interface ApprovalRow {
  id: string;
  jobId: string | null;
  workspaceId: string;
  action: string;
  risk: ApprovalRisk;
  details: string | null;
  actionFingerprint: string;
  normalizedArgsJson: string;
  targetRef: string | null;
  nonce: string;
  discordMessageId: string | null;
  status: ApprovalStatus;
  requestedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  timeoutAt: string;
}

export interface ApprovalInsert {
  id?: string;
  jobId?: string | null;
  workspaceId: string;
  action: string;
  risk: ApprovalRisk;
  details?: string | null;
  actionFingerprint: string;
  normalizedArgsJson: string;
  targetRef?: string | null;
  nonce: string;
  timeoutAt: string;
}

export interface ApprovalRepo {
  insert(input: ApprovalInsert): ApprovalRow;
  getById(id: string): ApprovalRow | null;
  getByNonce(nonce: string): ApprovalRow | null;
  listPending(workspaceId?: string): ApprovalRow[];
  findByFingerprint(workspaceId: string, fingerprint: string): ApprovalRow[];
  findPendingByFingerprint(workspaceId: string, fingerprint: string): ApprovalRow | null;

  transitionToApproved(id: string, decidedBy: string): void;
  transitionToDenied(id: string, decidedBy: string): void;
  transitionToExpired(id: string): void;
  transitionToSuperseded(id: string): void;
  expireOverdue(now?: string): number;

  updateDiscordMessageId(id: string, messageId: string): void;

  /** docs/14-recovery-spec.md §4.2.9 — pending approvals whose job already terminated. */
  findPendingWithJobStatus(jobStatuses: readonly string[]): ApprovalRow[];
  /** docs/14-recovery-spec.md §4.2.13 — mark every pending row as superseded
   *  (used when paired_application_id changes and old buttons stop working). */
  markAllPendingSuperseded(reason: string): number;
}

function rowFromDb(r: ApprovalRowDb): ApprovalRow {
  return {
    id: r.id,
    jobId: r.job_id,
    workspaceId: r.workspace_id,
    action: r.action,
    risk: r.risk as ApprovalRisk,
    details: r.details,
    actionFingerprint: r.action_fingerprint,
    normalizedArgsJson: r.normalized_args_json,
    targetRef: r.target_ref,
    nonce: r.nonce,
    discordMessageId: r.discord_message_id,
    status: r.status as ApprovalStatus,
    requestedAt: r.requested_at,
    decidedAt: r.decided_at,
    decidedBy: r.decided_by,
    timeoutAt: r.timeout_at,
  };
}

export function createApprovalRepo(db: Database): ApprovalRepo {
  const stmtInsert = db.prepare<
    [
      string,
      string | null,
      string,
      string,
      string,
      string | null,
      string,
      string,
      string | null,
      string,
      string,
      string,
    ]
  >(
    `INSERT INTO approvals (id, job_id, workspace_id, action, risk, details,
        action_fingerprint, normalized_args_json, target_ref, nonce, status,
        requested_at, timeout_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?,?)`,
  );
  const stmtGetById = db.prepare<[string], ApprovalRowDb>("SELECT * FROM approvals WHERE id = ?");
  const stmtGetByNonce = db.prepare<[string], ApprovalRowDb>(
    "SELECT * FROM approvals WHERE nonce = ?",
  );
  const stmtListPendingAll = db.prepare<[], ApprovalRowDb>(
    "SELECT * FROM approvals WHERE status = 'pending'",
  );
  const stmtListPendingByWs = db.prepare<[string], ApprovalRowDb>(
    "SELECT * FROM approvals WHERE status = 'pending' AND workspace_id = ?",
  );
  const stmtFindByFingerprint = db.prepare<[string, string], ApprovalRowDb>(
    "SELECT * FROM approvals WHERE workspace_id = ? AND action_fingerprint = ?",
  );
  const stmtFindPendingByFingerprint = db.prepare<[string, string], ApprovalRowDb>(
    "SELECT * FROM approvals WHERE workspace_id = ? AND action_fingerprint = ? AND status = 'pending' ORDER BY requested_at DESC LIMIT 1",
  );
  const stmtMarkAllPendingSuperseded = db.prepare<[]>(
    "UPDATE approvals SET status = 'superseded' WHERE status = 'pending'",
  );
  const stmtDecide = db.prepare<[string, string, string, string, string]>(
    "UPDATE approvals SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = ?",
  );
  const stmtExpire = db.prepare<[string, string]>(
    "UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'pending'",
  );
  const stmtSupersede = db.prepare<[string]>(
    // docs/08-approval-spec.md §4.2 — TOCTOU mismatch (DV-003) may supersede
    // an already-approved row, so we accept both 'pending' and 'approved'.
    "UPDATE approvals SET status = 'superseded' WHERE id = ? AND status IN ('pending','approved')",
  );
  const stmtExpireOverdue = db.prepare<[string, string]>(
    "UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending' AND timeout_at <= ?",
  );
  const stmtUpdateDiscordMessageId = db.prepare<[string, string]>(
    "UPDATE approvals SET discord_message_id = ? WHERE id = ?",
  );

  return {
    insert(input) {
      const id = input.id ?? ulid();
      const requestedAt = new Date().toISOString();
      try {
        stmtInsert.run(
          id,
          input.jobId ?? null,
          input.workspaceId,
          input.action,
          input.risk,
          input.details ?? null,
          input.actionFingerprint,
          input.normalizedArgsJson,
          input.targetRef ?? null,
          input.nonce,
          requestedAt,
          input.timeoutAt,
        );
      } catch (err) {
        const code =
          err && typeof err === "object" && "code" in err
            ? (err as { code: unknown }).code
            : undefined;
        if (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
          throw new ApprovalDuplicateNonceError(`approval nonce collision: ${input.nonce}`);
        }
        throw err;
      }
      const row = stmtGetById.get(id);
      if (row === undefined) {
        throw new ApprovalNotFoundError(`approval ${id} inserted but row not found`);
      }
      return rowFromDb(row);
    },
    getById(id) {
      const r = stmtGetById.get(id);
      return r === undefined ? null : rowFromDb(r);
    },
    getByNonce(nonce) {
      const r = stmtGetByNonce.get(nonce);
      return r === undefined ? null : rowFromDb(r);
    },
    listPending(workspaceId) {
      const rows =
        workspaceId === undefined ? stmtListPendingAll.all() : stmtListPendingByWs.all(workspaceId);
      return rows.map(rowFromDb);
    },
    findByFingerprint(workspaceId, fingerprint) {
      return stmtFindByFingerprint.all(workspaceId, fingerprint).map(rowFromDb);
    },
    findPendingByFingerprint(workspaceId, fingerprint) {
      const r = stmtFindPendingByFingerprint.get(workspaceId, fingerprint);
      return r === undefined ? null : rowFromDb(r);
    },
    findPendingWithJobStatus(jobStatuses) {
      if (jobStatuses.length === 0) return [];
      const placeholders = jobStatuses.map(() => "?").join(",");
      const sql = `SELECT a.* FROM approvals a
        INNER JOIN jobs j ON j.id = a.job_id
        WHERE a.status = 'pending' AND j.status IN (${placeholders})`;
      const rows = db.prepare<unknown[], ApprovalRowDb>(sql).all(...(jobStatuses as unknown[]));
      return rows.map(rowFromDb);
    },
    markAllPendingSuperseded(_reason) {
      // The `superseded` status is the audit signal. Reason is logged via
      // job_events / settings_audit by the caller (recovery stage 13).
      const r = stmtMarkAllPendingSuperseded.run();
      return r.changes;
    },
    transitionToApproved(id, decidedBy) {
      const r = stmtDecide.run("approved", new Date().toISOString(), decidedBy, id, "pending");
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `approval ${id} not in pending state (cannot approve)`,
        );
      }
    },
    transitionToDenied(id, decidedBy) {
      const r = stmtDecide.run("denied", new Date().toISOString(), decidedBy, id, "pending");
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(`approval ${id} not in pending state (cannot deny)`);
      }
    },
    transitionToExpired(id) {
      const r = stmtExpire.run(new Date().toISOString(), id);
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `approval ${id} not in pending state (cannot expire)`,
        );
      }
    },
    transitionToSuperseded(id) {
      const r = stmtSupersede.run(id);
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(
          `approval ${id} not in pending state (cannot supersede)`,
        );
      }
    },
    expireOverdue(now) {
      const ts = now ?? new Date().toISOString();
      const r = stmtExpireOverdue.run(ts, ts);
      return r.changes;
    },
    updateDiscordMessageId(id, messageId) {
      const r = stmtUpdateDiscordMessageId.run(messageId, id);
      if (r.changes === 0) {
        throw new ApprovalNotFoundError(`approval ${id} not found`);
      }
    },
  };
}
