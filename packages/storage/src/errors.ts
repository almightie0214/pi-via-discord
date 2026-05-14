import { BaseError, PermanentError, UserDataError } from "@pi-via-discord/types";

export class StorageError extends BaseError {}

export class SingleWriterViolation extends StorageError {}
export class SchemaDowngradeError extends StorageError {}
export class MigrationGapError extends StorageError {}
export class MigrationCodeMismatch extends StorageError {}
export class MigrationFailed extends StorageError {}
export class InvalidStateTransitionError extends StorageError {}
export class InvalidSnowflake extends PermanentError {}
export class RestoreLockError extends UserDataError {}
export class ProjectNotFoundError extends StorageError {}
export class WorkspaceNotFoundError extends StorageError {}
export class JobNotFoundError extends StorageError {}
export class ApprovalNotFoundError extends StorageError {}
export class ApprovalDuplicateNonceError extends StorageError {}
