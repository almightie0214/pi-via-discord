// PlatformAdapter type surface — docs/13-platform-spec.md §2. M2 ships the
// interface and the path/retryIO subset; spawn/kill/pi-resolve are implemented
// in M3.

export type PlatformId = "win32" | "linux" | "darwin" | "wsl";

export type KillSignal = "graceful" | "force";

export interface StdioConfig {
  stdin: "pipe" | "ignore" | "inherit";
  stdout: "pipe" | "ignore" | "inherit";
  stderr: "pipe" | "ignore" | "inherit";
}

export interface SpawnOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio?: "pipe" | "inherit" | StdioConfig;
  detach?: boolean;
  jobName?: string;
  abortSignal?: AbortSignal;
}

export interface ProcessHandle {
  readonly pid: number;
  readonly startTime: bigint;
  readonly platformData: unknown;
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  killedByUs: boolean;
  durationMs: number;
}

export interface ManagedChild {
  readonly pid: number;
  readonly startTime: bigint;
  readonly handle: ProcessHandle;
  readonly processHandle: ProcessHandle;
  readonly stdin: NodeJS.WritableStream | null;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  exit: Promise<ExitInfo>;
  detach(): void;
}

export interface KillResult {
  attempted: number;
  killed: number;
  remaining: number;
  durationMs: number;
}

export interface PiResolveOptions {
  configured?: string;
  allowNpx?: boolean;
  cacheKey: string;
}

export interface ResolvedPiBinary {
  command: string;
  args: readonly string[];
  version: string;
  source: "configured" | "path" | "npm-global" | "npx-fallback";
}

export interface BuildEnvOptions {
  baseEnv: NodeJS.ProcessEnv;
  inject: Record<string, string>;
  preservePath: boolean;
  injectLocale: boolean;
}

export interface RetryIOOptions {
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  jitter?: boolean;
  retryableErrnos?: readonly string[];
}

export interface PlatformAdapter {
  readonly id: PlatformId;
  readonly nodeVersion: string;
  readonly osRelease: string;
  readonly isWsl: boolean;

  spawnChild(opts: SpawnOptions): Promise<ManagedChild>;
  killProcessTree(handle: ProcessHandle, signal: KillSignal): Promise<KillResult>;
  isProcessAlive(handle: ProcessHandle): Promise<boolean>;
  getProcessStartTime(pid: number): Promise<bigint | null>;

  resolvePath(p: string): string;
  normalizeRepoPath(p: string): string;
  pathsEqual(a: string, b: string): boolean;
  toPosixPath(p: string): string;
  toLongPathIfNeeded(p: string): string;

  resolvePiBinary(opts: PiResolveOptions): Promise<ResolvedPiBinary>;
  buildChildEnv(opts: BuildEnvOptions): NodeJS.ProcessEnv;

  retryIO<T>(op: () => Promise<T>, opts?: RetryIOOptions): Promise<T>;

  isLongPathEnabled(): Promise<boolean>;
}
