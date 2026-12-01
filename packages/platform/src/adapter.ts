import os from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { detectPlatform } from "./detect.js";
import { buildChildEnv } from "./env.js";
import { PathResolutionFailed, PlatformError, ProcessKillFailed } from "./errors.js";
import { type PiResolver, createPiResolver } from "./pi-resolve.js";
import {
  isProcessAlive as checkProcessAlive,
  getProcessStartTime as readProcessStartTime,
} from "./process-info.js";
import type {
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
} from "./types.js";
import {
  type WinSupervisorCommand,
  isWinSupervisorHandle,
  spawnViaWinSupervisor,
} from "./win-supervisor.js";

const DEFAULT_RETRYABLE_ERRNOS: readonly string[] = [
  "EBUSY",
  "EACCES",
  "EPERM",
  "ENOTEMPTY",
  "EAGAIN",
  "EMFILE",
  "ENFILE",
];

const DEFAULT_GRACE_MS = 5000;
const DEFAULT_WAIT_FOR_EXIT_MS = 5000;

interface SupervisorRegistration {
  sendCommand(command: WinSupervisorCommand): void;
  terminateSupervisorProcess(): void;
}

const supervisorBinaryPath = (() => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // `here` resolves to `<platform>/dist/` (where tsup writes index.js).
  // The supervisor exe lives in a SIBLING dir `<platform>/bin/win32-x64/`
  // — deliberately outside the tsup output tree so the pre-build
  // `clean` step doesn't try to unlink an in-use exe during /admin
  // self-update. Go's build writes the new exe via MoveFileEx-rename,
  // which Windows permits even when the old file is locked by a
  // running supervisor process.
  return path.resolve(here, "..", "bin", "win32-x64", "pi-via-discord-win-supervisor.exe");
})();

class AdapterImpl implements PlatformAdapter {
  readonly id: PlatformId;
  readonly nodeVersion: string = process.version;
  readonly osRelease: string = os.release();
  readonly isWsl: boolean;
  readonly #piResolver: PiResolver;
  readonly #supervisors = new Map<string, SupervisorRegistration>();

  constructor(id: PlatformId) {
    this.id = id;
    this.isWsl = id === "wsl";
    this.#piResolver = createPiResolver({
      platformId: id,
      resolvePath: (p) => this.resolvePath(p),
    });
  }

  spawnChild(opts: SpawnOptions): Promise<ManagedChild> {
    if (this.id === "win32") return this.spawnChildWin32(opts);
    return this.spawnChildPosix(opts);
  }

  private async spawnChildPosix(opts: SpawnOptions): Promise<ManagedChild> {
    const subprocess = execa(opts.command, [...opts.args], {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      cleanup: false,
      reject: false,
      stdio: opts.stdio === "inherit" ? "inherit" : "pipe",
    });
    const pid = subprocess.pid;
    if (pid === undefined) {
      throw new PlatformError("spawn returned no pid");
    }
    const startTime = (await readProcessStartTime(pid, this.id)) ?? 0n;
    const handle: ProcessHandle = {
      pid,
      startTime,
      platformData: { kind: "posix-pgid", pgid: pid },
    };
    const startedAt = Date.now();
    const exit: Promise<ExitInfo> = subprocess.then(
      (result) => ({
        code: result.exitCode ?? null,
        signal: (result.signal as NodeJS.Signals | undefined) ?? null,
        killedByUs: subprocess.killed,
        durationMs: Date.now() - startedAt,
      }),
      (err: unknown) => {
        const e = err as { exitCode?: unknown; signal?: unknown };
        return {
          code: typeof e.exitCode === "number" ? e.exitCode : null,
          signal: typeof e.signal === "string" ? (e.signal as NodeJS.Signals) : null,
          killedByUs: subprocess.killed,
          durationMs: Date.now() - startedAt,
        };
      },
    );
    return {
      pid,
      startTime,
      handle,
      processHandle: handle,
      stdin: subprocess.stdin,
      stdout: subprocess.stdout,
      stderr: subprocess.stderr,
      exit,
      detach() {
        subprocess.unref();
      },
    };
  }

  private async spawnChildWin32(opts: SpawnOptions): Promise<ManagedChild> {
    const result = await spawnViaWinSupervisor({
      opts,
      supervisorBinary: supervisorBinaryPath,
    });
    const platformData = result.managedChild.handle.platformData;
    if (isWinSupervisorHandle(platformData)) {
      const jobName = platformData.jobName;
      this.#supervisors.set(jobName, {
        sendCommand: result.sendCommand,
        terminateSupervisorProcess: result.terminateSupervisorProcess,
      });
      void result.managedChild.exit.finally(() => {
        this.#supervisors.delete(jobName);
      });
    }
    return result.managedChild;
  }

  async killProcessTree(handle: ProcessHandle, signal: KillSignal): Promise<KillResult> {
    const start = Date.now();
    if (!(await this.isProcessAlive(handle))) {
      return { attempted: 0, killed: 0, remaining: 0, durationMs: 0 };
    }
    if (this.id === "win32") return this.killViaSupervisor(handle, signal, start);
    return this.killViaPosixPgid(handle, signal, start);
  }

  private async killViaPosixPgid(
    handle: ProcessHandle,
    signal: KillSignal,
    startedAt: number,
  ): Promise<KillResult> {
    const pgid = handle.pid;
    const sig: NodeJS.Signals = signal === "graceful" ? "SIGTERM" : "SIGKILL";
    try {
      process.kill(-pgid, sig);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ESRCH") {
        return { attempted: 1, killed: 0, remaining: 0, durationMs: Date.now() - startedAt };
      }
      throw err;
    }
    return this.waitForExit(handle, signal, startedAt);
  }

  private async killViaSupervisor(
    handle: ProcessHandle,
    signal: KillSignal,
    startedAt: number,
  ): Promise<KillResult> {
    if (!isWinSupervisorHandle(handle.platformData)) {
      throw new ProcessKillFailed("expected WinSupervisorHandle in platformData");
    }
    const reg = this.#supervisors.get(handle.platformData.jobName);
    const mode = signal === "graceful" ? "graceful" : "force";
    const deadlineMs = mode === "graceful" ? DEFAULT_GRACE_MS : 0;
    if (reg !== undefined) {
      reg.sendCommand({ type: "stop", mode, deadlineMs });
    }
    const gracefulBudget =
      mode === "graceful" ? DEFAULT_GRACE_MS + DEFAULT_WAIT_FOR_EXIT_MS : DEFAULT_WAIT_FOR_EXIT_MS;
    const exitWait = await this.waitForExit(handle, signal, startedAt, gracefulBudget);
    if (exitWait.remaining === 0) return exitWait;

    // Escalation per docs/13-platform-spec.md §4.2: terminate the supervisor
    // process itself so its Job handle closes (KILL_ON_JOB_CLOSE kills the
    // child).
    if (reg !== undefined) reg.terminateSupervisorProcess();
    const final = await this.waitForExit(handle, "force", startedAt, DEFAULT_WAIT_FOR_EXIT_MS);
    if (final.remaining !== 0) {
      throw new ProcessKillFailed(`Windows supervisor failed to terminate child ${handle.pid}`);
    }
    return final;
  }

  private async waitForExit(
    handle: ProcessHandle,
    signal: KillSignal,
    startedAt: number,
    timeoutMs: number = DEFAULT_WAIT_FOR_EXIT_MS,
  ): Promise<KillResult> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await this.isProcessAlive(handle))) {
        return { attempted: 1, killed: 1, remaining: 0, durationMs: Date.now() - startedAt };
      }
      await sleep(100);
    }
    if (signal === "graceful") {
      return this.killProcessTree(handle, "force");
    }
    return { attempted: 1, killed: 0, remaining: 1, durationMs: Date.now() - startedAt };
  }

  isProcessAlive(handle: ProcessHandle): Promise<boolean> {
    return checkProcessAlive(handle, this.id);
  }

  getProcessStartTime(pid: number): Promise<bigint | null> {
    return readProcessStartTime(pid, this.id);
  }

  resolvePath(p: string): string {
    if (typeof p !== "string" || p.length === 0) {
      throw new PathResolutionFailed("empty path");
    }
    const paths = this.id === "win32" ? path.win32 : path.posix;
    const expanded = p.startsWith("~") ? paths.join(os.homedir(), p.slice(1)) : p;
    return paths.resolve(expanded);
  }

  normalizeRepoPath(p: string): string {
    const resolved = this.resolvePath(p);
    if (this.id === "win32") {
      if (resolved.length >= 2 && resolved[1] === ":") {
        return `${resolved.charAt(0).toUpperCase()}${resolved.slice(1)}`;
      }
    }
    return resolved;
  }

  pathsEqual(a: string, b: string): boolean {
    const na = this.normalizeRepoPath(a);
    const nb = this.normalizeRepoPath(b);
    if (this.id === "win32") return na.toLowerCase() === nb.toLowerCase();
    if (this.id === "darwin") {
      return na.normalize("NFC").toLowerCase() === nb.normalize("NFC").toLowerCase();
    }
    return na === nb;
  }

  toPosixPath(p: string): string {
    if (this.id === "win32") return p.replace(/\\/g, "/");
    return p;
  }

  toLongPathIfNeeded(p: string): string {
    if (this.id !== "win32") return p;
    const resolved = this.resolvePath(p);
    if (resolved.length < 240) return resolved;
    if (resolved.startsWith("\\\\?\\")) return resolved;
    if (resolved.startsWith("\\\\")) return `\\\\?\\UNC\\${resolved.slice(2)}`;
    return `\\\\?\\${resolved}`;
  }

  resolvePiBinary(opts: PiResolveOptions): Promise<ResolvedPiBinary> {
    return this.#piResolver.resolve(opts);
  }

  buildChildEnv(opts: BuildEnvOptions): NodeJS.ProcessEnv {
    return buildChildEnv(opts, this.id);
  }

  async retryIO<T>(op: () => Promise<T>, opts?: RetryIOOptions): Promise<T> {
    const max = opts?.maxAttempts ?? 5;
    const initial = opts?.initialDelayMs ?? 100;
    const maxDelay = opts?.maxDelayMs ?? 2000;
    const jitter = opts?.jitter ?? true;
    const retryable = new Set(opts?.retryableErrnos ?? DEFAULT_RETRYABLE_ERRNOS);
    let attempt = 0;
    let delay = initial;
    while (true) {
      try {
        return await op();
      } catch (err: unknown) {
        attempt += 1;
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (attempt >= max || code === undefined || !retryable.has(code)) {
          throw err;
        }
        const actualDelay = jitter ? delay * (0.5 + Math.random()) : delay;
        await sleep(actualDelay);
        delay = Math.min(delay * 2, maxDelay);
      }
    }
  }

  async isLongPathEnabled(): Promise<boolean> {
    if (this.id !== "win32") return true;
    try {
      const { stdout } = await execa("reg", [
        "query",
        "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem",
        "/v",
        "LongPathsEnabled",
      ]);
      return /LongPathsEnabled\s+REG_DWORD\s+0x1/.test(stdout);
    } catch {
      return false;
    }
  }
}

let cached: PlatformAdapter | null = null;

export function getPlatformAdapter(): PlatformAdapter {
  if (cached === null) {
    cached = new AdapterImpl(detectPlatform());
  }
  return cached;
}

export function createAdapter(id: PlatformId): PlatformAdapter {
  return new AdapterImpl(id);
}

export function resetPlatformAdapterForTest(): void {
  cached = null;
}
