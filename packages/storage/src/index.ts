import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
/** Absolute path to the SQL migrations directory shipped with this package. */
export const MIGRATIONS_DIR = path.resolve(here, "..", "migrations");

export { openDatabase } from "./db.js";
export type { Database, DatabaseOptions, PreparedStatement } from "./db.js";

export { runMigrations } from "./migrations.js";
export type {
  AppliedMigration,
  MigrationResult,
  RunMigrationsOptions,
} from "./migrations.js";
export { MAX_KNOWN_MIGRATION_VERSION } from "./migrations-manifest.js";

export { backup, restore } from "./backup.js";
export type { BackupInfo, BackupOptions, RestoreOptions } from "./backup.js";

export { compareSnowflake, isSnowflake, pad19 } from "./snowflake.js";

export {
  auditContext,
  getAuditContext,
  redactValueForAudit,
} from "./audit-context.js";
export type { AuditContext } from "./audit-context.js";

export {
  ApprovalDuplicateNonceError,
  ApprovalNotFoundError,
  InvalidSnowflake,
  InvalidStateTransitionError,
  JobNotFoundError,
  MigrationCodeMismatch,
  MigrationFailed,
  MigrationGapError,
  ProjectNotFoundError,
  RestoreLockError,
  SchemaDowngradeError,
  SingleWriterViolation,
  StorageError,
  WorkspaceNotFoundError,
} from "./errors.js";

export { createProjectRepo } from "./repos/project.js";
export type {
  ProjectInsert,
  ProjectRepo,
  ProjectRow,
} from "./repos/project.js";

export { createWorkspaceRepo } from "./repos/workspace.js";
export type {
  WorkspaceCreatingInsert,
  WorkspaceOrigin,
  WorkspaceRepo,
  WorkspaceRow,
  WorkspaceStatus,
} from "./repos/workspace.js";

export { createJobRepo } from "./repos/job.js";
export type { JobInsert, JobRepo, JobRow, JobStatus } from "./repos/job.js";

export { createJobEventRepo } from "./repos/job-event.js";
export type {
  JobEventInsert,
  JobEventRepo,
  JobEventRow,
} from "./repos/job-event.js";

export { createApprovalRepo } from "./repos/approval.js";
export type {
  ApprovalInsert,
  ApprovalRepo,
  ApprovalRisk,
  ApprovalRow,
  ApprovalStatus,
} from "./repos/approval.js";

export { createApprovalGrantRepo } from "./repos/approval-grant.js";
export type {
  ApprovalGrantInsert,
  ApprovalGrantRepo,
  ApprovalGrantRow,
  ApprovalGrantScope,
} from "./repos/approval-grant.js";

export { createSafePathRepo } from "./repos/safe-path.js";
export type { SafePathInsert, SafePathRepo, SafePathRow } from "./repos/safe-path.js";

export { createInboxRepo } from "./repos/inbox.js";
export type {
  InboxInsert,
  InboxInsertResult,
  InboxLane,
  InboxRepo,
  InboxRow,
} from "./repos/inbox.js";

export { createOutboxRepo } from "./repos/outbox.js";
export type {
  OutboxInsert,
  OutboxKind,
  OutboxRepo,
  OutboxRow,
  OutboxStatus,
} from "./repos/outbox.js";

export { createArtifactRepo } from "./repos/artifact.js";
export type {
  ArtifactInsert,
  ArtifactRepo,
  ArtifactRow,
} from "./repos/artifact.js";

export { createSettingsRepo } from "./repos/settings.js";
export type { SettingsRepo, SettingsRow } from "./repos/settings.js";

export { createSettingsAuditRepo } from "./repos/settings-audit.js";
export type {
  SettingsAuditRepo,
  SettingsAuditRow,
} from "./repos/settings-audit.js";

export { createMessageCursorRepo } from "./repos/message-cursor.js";
export type {
  MessageCursorRepo,
  MessageCursorRow,
  MessageCursorSource,
  MessageCursorUpsertResult,
} from "./repos/message-cursor.js";
