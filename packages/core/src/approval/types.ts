// docs/08-approval-spec.md §2.

export type RiskClass = "low" | "medium" | "high" | "critical";

export type GrantScope = "action_only" | "exact_args" | "target_ref";

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "superseded";

export type ApprovalDecisionStatus = "approved" | "denied" | "expired" | "superseded";

export interface ApprovalDecision {
  readonly status: ApprovalDecisionStatus;
  readonly approvalId: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string;
  readonly reason?: string;
}

export interface FingerprintInput {
  readonly workspaceId: string;
  readonly action: string;
  readonly normalizedArgs: Record<string, unknown>;
  readonly targetRef: string | null;
  readonly risk: RiskClass;
}

export interface FingerprintResult {
  readonly fingerprint: string;
  readonly normalizedJson: string;
}

export interface ApprovalRequest {
  readonly workspaceId: string;
  readonly jobId: string | null;
  readonly action: string;
  readonly normalizedArgs: Record<string, unknown>;
  readonly targetRef: string | null;
  readonly requestedBy: string;
}

export interface ApprovalRecord {
  readonly id: string;
  readonly jobId: string | null;
  readonly workspaceId: string;
  readonly action: string;
  readonly risk: RiskClass;
  readonly details: string | null;
  readonly actionFingerprint: string;
  readonly normalizedArgsJson: string;
  readonly targetRef: string | null;
  readonly nonce: string;
  readonly discordMessageId: string | null;
  readonly status: ApprovalStatus;
  readonly requestedAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
  readonly timeoutAt: string;
}

export interface ApprovalGrant {
  readonly id: string;
  readonly workspaceId: string;
  readonly action: string;
  readonly scope: GrantScope;
  readonly actionFingerprint: string | null;
  readonly targetRef: string | null;
  readonly grantedBy: string;
  readonly grantedAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

export type ButtonKind = "approval" | "adopt" | "external_change";

export type ApprovalButtonDecision = "approve" | "deny" | "expand";
export type AdoptButtonDecision = "start" | "ignore";
export type ExternalChangeButtonDecision = "proceed" | "abort";

export type ParsedCustomId =
  | {
      kind: "approval";
      approvalId: string;
      nonce: string;
      decision: ApprovalButtonDecision;
    }
  | {
      kind: "adopt";
      adoptId: string;
      nonce: string;
      decision: AdoptButtonDecision;
    }
  | {
      kind: "external_change";
      approvalId: string;
      nonce: string;
      decision: ExternalChangeButtonDecision;
    };

export interface ButtonInteractionResult {
  readonly ok: boolean;
  readonly replyText: string;
}
