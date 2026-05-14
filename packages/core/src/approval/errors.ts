import { BaseError, PermanentError } from "@pi-via-discord/types";

export class ApprovalError extends BaseError {}
export class ApprovalExpired extends ApprovalError {}
export class ApprovalDuplicateNonce extends ApprovalError {}
export class ApprovalFingerprintMismatch extends ApprovalError {}
export class ApprovalDeniedByPolicy extends PermanentError {}
