import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { ProcessSupervisorStartFailed } from "./errors.js";
import { getProcessStartTime } from "./process-info.js";
import type { ExitInfo, ManagedChild, ProcessHandle, SpawnOptions } from "./types.js";

const PROTOCOL_VERSION = 1;
const DEFAULT_START_TIMEOUT_MS = 5000;
const DEFAULT_GRACEFUL_STOP_MS = 5000;

export interface WinSupervisorHandle {
  readonly kind: "win32-supervisor";
  readonly supervisorPid: number;
  readonly supervisorStartTime: bigint;
  readonly childPid: number;
  readonly childStartTime: bigint;
  readonly jobName: string;
  readonly controlPipeName: string;
  readonly protocolVersion: 1;
}

export function isWinSupervisorHandle(data: unknown): data is WinSupervisorHandle {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { kind?: unknown }).kind === "win32-supervisor"
  );
}

interface ReadyFrame {
  type: "ready";
  supervisorPid: number;
  childPid: number;
  jobName: string;
}
interface ChildExitFrame {
  type: "child_exit";
  code: number | null;
  signal: string | null;
  durationMs: number;
}
interface ErrorFrame {
  type: "error";
  code: string;
  message: string;
  retryable: boolean;
}
type SupervisorFrame = ReadyFrame | ChildExitFrame | ErrorFrame;

export type WinSupervisorCommand =
  | { type: "stop"; mode: "graceful" | "force"; deadlineMs: number }
  | { type: "close_stdin" };

export interface WinSupervisorSpawnOptions {
  readonly opts: SpawnOptions;
  readonly supervisorBinary: string;
  readonly startTimeoutMs?: number;
  readonly gracefulStopMs?: number;
}

export interface WinSupervisorSpawnResult {
  readonly managedChild: ManagedChild;
  sendCommand(command: WinSupervisorCommand): void;
  terminateSupervisorProcess(): void;
}

interface SupervisorExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

const DEBUG = process.env.PI_VIA_DISCORD_DEBUG_SUPERVISOR === "1";
function dlog(msg: string): void {
  if (DEBUG) process.stderr.write(`[wsup] ${msg}\n`);
}

export async function spawnViaWinSupervisor(
  options: WinSupervisorSpawnOptions,
): Promise<WinSupervisorSpawnResult> {
  const uuid = randomUUID();
  const jobName = `pi-via-discord:${uuid}`;
  const pipeName = `pi-via-discord-${uuid}`;
  const pipePath = `\\\\.\\pipe\\${pipeName}`;
  dlog(`start uuid=${uuid}`);

  const specDir = path.join(tmpdir(), "pi-via-discord", "supervisor-specs");
  await mkdir(specDir, { recursive: true });
  dlog("mkdir done");
  const specFile = path.join(specDir, `${uuid}.json`);
  const spec = {
    protocolVersion: PROTOCOL_VERSION,
    jobName,
    command: options.opts.command,
    args: [...options.opts.args],
    cwd: options.opts.cwd,
    env: normalizeEnv(options.opts.env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    gracefulStopMs: options.gracefulStopMs ?? DEFAULT_GRACEFUL_STOP_MS,
    parentHeartbeatMs: 1000,
  };
  await writeFile(specFile, JSON.stringify(spec), { encoding: "utf8" });
  dlog(`spec written ${specFile}`);

  const server = net.createServer();
  const connectionPromise = new Promise<net.Socket>((resolve, reject) => {
    server.once("connection", (s) => {
      dlog("server got connection");
      resolve(s);
    });
    server.once("error", (e) => {
      dlog(`server error: ${e.message}`);
      reject(e);
    });
  });
  dlog(`server.listen(${pipePath})`);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => {
      dlog("server listening event fired");
      resolve();
    });
    server.once("error", reject);
    server.listen(pipePath);
  });

  dlog(`spawn ${options.supervisorBinary}`);
  const subprocess = spawn(
    options.supervisorBinary,
    ["--spec-file", specFile, "--control-pipe", pipePath],
    {
      stdio: ["pipe", "pipe", "pipe"],
      // The bot is typically run hidden (PM2 with hidden window, NSSM
      // service, etc.) but Windows attaches a console to any spawned
      // child that's a console subsystem app. That makes the supervisor
      // — and the pi child it spawns underneath — pop a transient
      // command window on every workspace spawn. Suppress.
      windowsHide: true,
    },
  );
  const supervisorPid = subprocess.pid;
  dlog(`supervisor spawned pid=${supervisorPid ?? "undefined"}`);
  if (supervisorPid === undefined) {
    server.close();
    throw new ProcessSupervisorStartFailed("supervisor failed to start (no pid)");
  }

  if (DEBUG) {
    subprocess.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(`[sup-stderr] ${chunk.toString("utf8")}`);
    });
    subprocess.stdout?.on("data", (chunk: Buffer) => {
      process.stderr.write(
        `[sup-stdout] ${chunk.length}b: ${chunk.toString("utf8").replace(/\n/g, "\\n")}\n`,
      );
    });
    subprocess.on("error", (err) => {
      dlog(`subprocess error event: ${err.message}`);
    });
    subprocess.on("close", (code, signal) => {
      dlog(`subprocess close code=${code} signal=${signal}`);
    });
    subprocess.on("disconnect", () => dlog("subprocess disconnect"));
    setInterval(() => {
      if (subprocess.exitCode !== null || subprocess.signalCode !== null) {
        dlog(
          `subprocess state: exitCode=${subprocess.exitCode} signal=${subprocess.signalCode} killed=${subprocess.killed}`,
        );
      }
    }, 2000).unref();
  }

  const supervisorExitPromise = new Promise<SupervisorExitInfo>((resolve) => {
    subprocess.on("exit", (code, signal) => {
      dlog(`supervisor exit code=${code ?? "null"} signal=${signal ?? "null"}`);
      resolve({ code, signal });
    });
  });

  // Forward supervisor stdout/stderr through PassThrough streams so the OS
  // pipe drains immediately (preventing back-pressure on the supervisor's
  // `io.Copy(os.Stdout, childStdout)`) while still buffering any bytes that
  // arrive before the caller wires its own listener.
  const stdoutPass = new PassThrough();
  const stderrPass = new PassThrough();
  subprocess.stdout?.pipe(stdoutPass);
  subprocess.stderr?.pipe(stderrPass);

  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  dlog(`awaiting control pipe connection (timeout ${startTimeoutMs}ms)`);
  let socket: net.Socket;
  try {
    socket = await raceWithTimeout(
      connectionPromise,
      startTimeoutMs,
      "supervisor control pipe connect",
    );
  } catch (err) {
    server.close();
    killSupervisor(subprocess);
    throw err;
  }

  const reader = createFrameReader(socket);

  let readyFrame: ReadyFrame;
  try {
    const first = await reader.next(startTimeoutMs);
    if (first.type === "ready") {
      readyFrame = first;
    } else if (first.type === "error") {
      throw new ProcessSupervisorStartFailed(
        `supervisor error before ready: ${first.code}: ${first.message}`,
      );
    } else {
      throw new ProcessSupervisorStartFailed(
        `unexpected first frame from supervisor: ${first.type}`,
      );
    }
  } catch (err) {
    server.close();
    socket.destroy();
    killSupervisor(subprocess);
    throw err;
  }

  dlog(`querying childStartTime pid=${readyFrame.childPid}`);
  const childStartTime = (await getProcessStartTime(readyFrame.childPid, "win32")) ?? 0n;
  dlog(`childStartTime=${childStartTime}`);
  dlog(`querying supervisorStartTime pid=${supervisorPid}`);
  const supervisorStartTime = (await getProcessStartTime(supervisorPid, "win32")) ?? 0n;
  dlog(`supervisorStartTime=${supervisorStartTime}`);

  const winHandle: WinSupervisorHandle = {
    kind: "win32-supervisor",
    supervisorPid,
    supervisorStartTime,
    childPid: readyFrame.childPid,
    childStartTime,
    jobName,
    controlPipeName: pipePath,
    protocolVersion: PROTOCOL_VERSION,
  };
  const processHandle: ProcessHandle = {
    pid: readyFrame.childPid,
    startTime: childStartTime,
    platformData: winHandle,
  };

  const startedAt = Date.now();
  const exit: Promise<ExitInfo> = (async () => {
    dlog("exit promise start");
    let childExitCode: number | null = null;
    const childExitSignal: NodeJS.Signals | null = null;

    const framePromise = (async () => {
      while (!reader.isClosed()) {
        try {
          const frame = await reader.next(60_000);
          dlog(`exit-loop frame type=${frame.type}`);
          if (frame.type === "child_exit") return frame;
        } catch (e) {
          dlog(`exit-loop caught: ${(e as Error).message}`);
          break;
        }
      }
      dlog("exit-loop done (reader closed)");
      return null;
    })();

    const supervisorExited = supervisorExitPromise.then(() => {
      dlog("supervisorExitPromise resolved");
      return null as ChildExitFrame | null;
    });

    const exitFrame = await Promise.race([framePromise, supervisorExited]);
    dlog(`race resolved exitFrame=${exitFrame !== null ? exitFrame.type : "null"}`);
    if (exitFrame !== null && exitFrame.type === "child_exit") {
      childExitCode = exitFrame.code;
    }

    await supervisorExitPromise.catch(() => undefined);
    dlog("after final supervisorExitPromise await");

    server.close();
    socket.destroy();
    dlog("exit promise returning");

    return {
      code: childExitCode,
      signal: childExitSignal,
      killedByUs: false,
      durationMs: Date.now() - startedAt,
    };
  })();

  function sendCommand(command: WinSupervisorCommand): void {
    if (reader.isClosed()) return;
    try {
      socket.write(`${JSON.stringify(command)}\n`);
    } catch {
      /* socket already closed */
    }
  }

  function terminateSupervisorProcess(): void {
    killSupervisor(subprocess);
  }

  const managedChild: ManagedChild = {
    pid: readyFrame.childPid,
    startTime: childStartTime,
    handle: processHandle,
    processHandle,
    stdin: subprocess.stdin,
    stdout: stdoutPass,
    stderr: stderrPass,
    exit,
    detach() {
      subprocess.unref();
    },
  };

  return { managedChild, sendCommand, terminateSupervisorProcess };
}

interface FrameReader {
  next(timeoutMs?: number): Promise<SupervisorFrame>;
  isClosed(): boolean;
}

function createFrameReader(socket: net.Socket): FrameReader {
  const queue: SupervisorFrame[] = [];
  const waiters: ((frame: SupervisorFrame) => void)[] = [];
  const rejecters: ((err: Error) => void)[] = [];
  let pending: Buffer[] = [];
  let closed = false;

  const flushFrame = (frame: SupervisorFrame) => {
    if (DEBUG) process.stderr.write(`[wsup] flushFrame type=${frame.type}\n`);
    const waiter = waiters.shift();
    if (waiter !== undefined) {
      rejecters.shift();
      waiter(frame);
      return;
    }
    queue.push(frame);
  };

  socket.on("data", (chunk: Buffer) => {
    if (DEBUG) process.stderr.write(`[wsup] socket data ${chunk.length}b\n`);
    let start = 0;
    while (true) {
      const newlineIdx = chunk.indexOf(0x0a, start);
      if (newlineIdx < 0) {
        if (start < chunk.length) pending.push(chunk.subarray(start));
        return;
      }
      const linePart = chunk.subarray(start, newlineIdx);
      const merged = pending.length === 0 ? linePart : Buffer.concat([...pending, linePart]);
      pending = [];
      const text = merged.toString("utf8").trim();
      if (text.length > 0) {
        try {
          const frame = JSON.parse(text) as SupervisorFrame;
          flushFrame(frame);
        } catch {
          /* ignore malformed line */
        }
      }
      start = newlineIdx + 1;
    }
  });

  socket.on("close", () => {
    if (DEBUG) process.stderr.write("[wsup] socket close\n");
    closed = true;
    const err = new ProcessSupervisorStartFailed("supervisor control pipe closed");
    for (const reject of rejecters) reject(err);
    waiters.length = 0;
    rejecters.length = 0;
  });

  socket.on("end", () => {
    if (DEBUG) process.stderr.write("[wsup] socket end\n");
  });
  socket.on("error", (err) => {
    if (DEBUG) process.stderr.write(`[wsup] socket error: ${err.message}\n`);
  });
  if (DEBUG) {
    process.stderr.write(
      `[wsup] reader installed, socket.readable=${socket.readable}, socket.readyState=${socket.readyState}\n`,
    );
  }

  return {
    next(timeoutMs?: number) {
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      if (closed) {
        return Promise.reject(new ProcessSupervisorStartFailed("supervisor pipe is closed"));
      }
      return new Promise<SupervisorFrame>((resolve, reject) => {
        let timer: NodeJS.Timeout | null = null;
        const resolver = (frame: SupervisorFrame) => {
          if (timer !== null) clearTimeout(timer);
          resolve(frame);
        };
        const rejecter = (err: Error) => {
          if (timer !== null) clearTimeout(timer);
          reject(err);
        };
        waiters.push(resolver);
        rejecters.push(rejecter);
        if (timeoutMs !== undefined && timeoutMs > 0) {
          timer = setTimeout(() => {
            const idx = waiters.indexOf(resolver);
            if (idx >= 0) {
              waiters.splice(idx, 1);
              rejecters.splice(idx, 1);
            }
            reject(
              new ProcessSupervisorStartFailed(
                `timeout waiting for supervisor frame (${timeoutMs}ms)`,
              ),
            );
          }, timeoutMs);
        }
      });
    },
    isClosed() {
      return closed;
    },
  };
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ProcessSupervisorStartFailed(`timeout: ${label} (${timeoutMs}ms)`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function normalizeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function killSupervisor(subprocess: ChildProcess): void {
  try {
    subprocess.kill();
  } catch {
    /* already exited */
  }
}
