import { BaseError, PermanentError, TransientError } from "@pi-via-discord/types";

export class JobRuntimeError extends BaseError {}
export class PiChildSpawnFailed extends PermanentError {}
export class PiRpcReadyTimeout extends TransientError {}
export class PiRpcProtocolError extends JobRuntimeError {}
export class PiChildCrashed extends JobRuntimeError {}
export class JobAborted extends JobRuntimeError {}
export class JobWatchdogTimeout extends JobRuntimeError {}
