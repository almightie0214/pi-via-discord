import { BaseError, TransientError } from "@pi-via-discord/types";

export class ReplyError extends BaseError {}
export class ReplyBufferOverflow extends ReplyError {}
export class ContinuationOverflow extends ReplyError {}
export class OutboxSendFailed extends TransientError {}
