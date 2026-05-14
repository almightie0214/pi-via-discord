import { BaseError, InvariantViolation, PermanentError } from "@pi-via-discord/types";

export class PlatformError extends BaseError {}
export class PiBinaryNotFound extends PlatformError {}
export class UnsupportedPlatform extends InvariantViolation {}
export class ProcessSupervisorStartFailed extends PlatformError {}
export class ProcessKillFailed extends PlatformError {}
export class PathResolutionFailed extends PermanentError {}
