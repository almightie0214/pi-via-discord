export type {
  AdoptButtonDecision,
  ApprovalButtonDecision,
  ApprovalDecision,
  ApprovalDecisionStatus,
  ApprovalGrant,
  ApprovalRecord,
  ApprovalStatus,
  ButtonInteractionResult,
  ButtonKind,
  ExternalChangeButtonDecision,
  FingerprintInput,
  FingerprintResult,
  GrantScope,
  ParsedCustomId,
  RiskClass,
} from "./types.js";

export {
  ApprovalDeniedByPolicy,
  ApprovalDuplicateNonce,
  ApprovalError,
  ApprovalExpired,
  ApprovalFingerprintMismatch,
} from "./errors.js";

export {
  computeActionFingerprint,
  normalizeArgsForFingerprint,
} from "./fingerprint.js";

export {
  createFingerprintVerifier,
  type FingerprintVerifier,
  type VerifyFingerprintOptions,
  type VerifyFingerprintRequest,
  type VerifyFingerprintResult,
} from "./fingerprint-verifier.js";

export {
  builtinRiskRules,
  createRiskClassifier,
  type CreateRiskClassifierOptions,
  type DirectActionInput,
  type DirectActionRisk,
  type RiskClassifier,
  type RiskClassifyResult,
  type RiskRule,
} from "./risk-classifier.js";

export {
  createApprovalService,
  type ApprovalService,
  type ApprovalUiRequest,
  type ApprovalUiResponse,
  type CreateApprovalServiceOptions,
} from "./service.js";
