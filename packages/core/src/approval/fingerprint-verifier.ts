// docs/08-approval-spec.md §4.2 lines 602–631 (deferred verification DV-003).
//
// TOCTOU defense: immediately before the pi child runs a tool that was
// gated on an approval row, re-compute the fingerprint against the *current*
// args/targetRef/risk. If the recomputed hash differs from the row's
// `action_fingerprint`, mark the row `superseded` and refuse execution.
//
// M11 ships the verifier function and the supersede path. M12 wires the
// trigger inside the policy extension hook so the real pi child actually
// calls this just before running the tool.

import type { Logger, MetricsRegistry } from "@pi-via-discord/observability";
import {
  type ApprovalRepo,
  type Database,
  type JobEventRepo,
  createApprovalRepo,
  createJobEventRepo,
} from "@pi-via-discord/storage";
import { computeActionFingerprint } from "./fingerprint.js";
import type { RiskClass } from "./types.js";

export interface VerifyFingerprintOptions {
  readonly db: Database;
  readonly logger: Logger;
  readonly metrics: MetricsRegistry;
}

export interface VerifyFingerprintRequest {
  readonly approvalId: string;
  readonly currentArgs: Record<string, unknown>;
  readonly currentTargetRef: string | null;
  readonly currentRisk: RiskClass;
}

export interface VerifyFingerprintResult {
  readonly ok: boolean;
  readonly reason?: "approval_missing" | "not_approved" | "fingerprint_mismatch";
  readonly expected?: string;
  readonly actual?: string;
}

export interface FingerprintVerifier {
  verify(req: VerifyFingerprintRequest): VerifyFingerprintResult;
}

export function createFingerprintVerifier(opts: VerifyFingerprintOptions): FingerprintVerifier {
  const approvals: ApprovalRepo = createApprovalRepo(opts.db);
  const jobEvents: JobEventRepo = createJobEventRepo(opts.db);

  return {
    verify(req) {
      const row = approvals.getById(req.approvalId);
      if (row === null) {
        return { ok: false, reason: "approval_missing" };
      }
      if (row.status !== "approved") {
        return { ok: false, reason: "not_approved" };
      }
      const recomputed = computeActionFingerprint({
        workspaceId: row.workspaceId,
        action: row.action,
        normalizedArgs: req.currentArgs,
        targetRef: req.currentTargetRef,
        risk: req.currentRisk,
      });
      if (recomputed.fingerprint === row.actionFingerprint) {
        return { ok: true };
      }
      // Mismatch — record audit and supersede.
      try {
        jobEvents.insert({
          jobId: row.jobId ?? "system",
          kind: "approval_fingerprint_mismatch",
          payloadJson: JSON.stringify({
            approvalId: row.id,
            expected: row.actionFingerprint,
            actual: recomputed.fingerprint,
          }),
        });
      } catch (err) {
        opts.logger.warn({ err, approvalId: row.id }, "fingerprint mismatch audit insert failed");
      }
      try {
        approvals.transitionToSuperseded(row.id);
      } catch {
        /* already superseded — idempotent */
      }
      opts.metrics
        .counter("approval.fingerprint_mismatch_total", {
          action: row.action,
        })
        .inc();
      return {
        ok: false,
        reason: "fingerprint_mismatch",
        expected: row.actionFingerprint,
        actual: recomputed.fingerprint,
      };
    },
  };
}
