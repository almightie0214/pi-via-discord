import { BaseError } from "@pi-discord/types";

export class ObservabilityError extends BaseError {}
export class LogRotationFailed extends ObservabilityError {}
export class LogWriteFailed extends ObservabilityError {}
