export type {
  BuildEnvOptions,
  ExitInfo,
  KillResult,
  KillSignal,
  ManagedChild,
  PiResolveOptions,
  PlatformAdapter,
  PlatformId,
  ProcessHandle,
  ResolvedPiBinary,
  RetryIOOptions,
  SpawnOptions,
  StdioConfig,
} from "./types.js";

export {
  PathResolutionFailed,
  PiBinaryNotFound,
  PlatformError,
  ProcessKillFailed,
  ProcessSupervisorStartFailed,
  UnsupportedPlatform,
} from "./errors.js";

export { detectPlatform } from "./detect.js";
export {
  createAdapter,
  getPlatformAdapter,
  resetPlatformAdapterForTest,
} from "./adapter.js";
