import { BaseError, PermanentError, TransientError } from "@pi-via-discord/types";

export class MessagePipelineError extends BaseError {}
export class AttachmentTooLarge extends MessagePipelineError {}
export class AttachmentBlocked extends MessagePipelineError {}
export class AttachmentDownloadFailed extends TransientError {}
export class IntentNotAvailable extends PermanentError {}
