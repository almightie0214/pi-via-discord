import { ulid } from "ulid";
import type { Database } from "../db.js";

export type ApprovalGrantScope = "action_only" | "exact_args" | "target_ref";

interface ApprovalGrantRowDb {
  id: string;
  workspace_id: string;
  action: string;
  scope: string;
  action_fingerprint: string | null;
  target_ref: string | null;
  granted_by: string;
  granted_at: string;
  expires_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
}

export interface ApprovalGrantRow {
  id: string;
  workspaceId: string;
  action: string;
  scope: ApprovalGrantScope;
  actionFingerprint: string | null;
  targetRef: string | null;
  grantedBy: string;
  grantedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

export interface ApprovalGrantInsert {
  id?: string;
  workspaceId: string;
  action: string;
  scope: ApprovalGrantScope;
  actionFingerprint?: string | null;
  targetRef?: string | null;
  grantedBy: string;
  expiresAt: string;
}

export interface ApprovalGrantRepo {
  insert(input: ApprovalGrantInsert): ApprovalGrantRow;
  listActive(workspaceId: string, action?: string, now?: string): ApprovalGrantRow[];
  findByFingerprint(workspaceId: string, fingerprint: string, now?: string): ApprovalGrantRow[];
  revoke(id: string, reason: string): void;
}

function rowFromDb(r: ApprovalGrantRowDb): ApprovalGrantRow {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    action: r.action,
    scope: r.scope as ApprovalGrantScope,
    actionFingerprint: r.action_fingerprint,
    targetRef: r.target_ref,
    grantedBy: r.granted_by,
    grantedAt: r.granted_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    revokedReason: r.revoked_reason,
  };
}

export function createApprovalGrantRepo(db: Database): ApprovalGrantRepo {
  const stmtInsert = db.prepare<
    [string, string, string, string, string | null, string | null, string, string, string]
  >(
    `INSERT INTO approval_grants (id, workspace_id, action, scope, action_fingerprint,
        target_ref, granted_by, granted_at, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  const stmtListActive = db.prepare<[string, string], ApprovalGrantRowDb>(
    "SELECT * FROM approval_grants WHERE workspace_id = ? AND revoked_at IS NULL AND expires_at > ?",
  );
  const stmtListActiveByAction = db.prepare<[string, string, string], ApprovalGrantRowDb>(
    "SELECT * FROM approval_grants WHERE workspace_id = ? AND action = ? AND revoked_at IS NULL AND expires_at > ?",
  );
  const stmtFindByFingerprint = db.prepare<[string, string, string], ApprovalGrantRowDb>(
    "SELECT * FROM approval_grants WHERE workspace_id = ? AND action_fingerprint = ? AND revoked_at IS NULL AND expires_at > ?",
  );
  const stmtRevoke = db.prepare<[string, string, string]>(
    "UPDATE approval_grants SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL",
  );
  const stmtGetById = db.prepare<[string], ApprovalGrantRowDb>(
    "SELECT * FROM approval_grants WHERE id = ?",
  );

  return {
    insert(input) {
      const id = input.id ?? ulid();
      const now = new Date().toISOString();
      stmtInsert.run(
        id,
        input.workspaceId,
        input.action,
        input.scope,
        input.actionFingerprint ?? null,
        input.targetRef ?? null,
        input.grantedBy,
        now,
        input.expiresAt,
      );
      const row = stmtGetById.get(id);
      if (row === undefined) {
        throw new Error(`approval_grant insert: row not found after insert for ${id}`);
      }
      return rowFromDb(row);
    },
    listActive(workspaceId, action, now) {
      const ts = now ?? new Date().toISOString();
      const rows =
        action === undefined
          ? stmtListActive.all(workspaceId, ts)
          : stmtListActiveByAction.all(workspaceId, action, ts);
      return rows.map(rowFromDb);
    },
    findByFingerprint(workspaceId, fingerprint, now) {
      const ts = now ?? new Date().toISOString();
      return stmtFindByFingerprint.all(workspaceId, fingerprint, ts).map(rowFromDb);
    },
    revoke(id, reason) {
      stmtRevoke.run(new Date().toISOString(), reason, id);
    },
  };
}
