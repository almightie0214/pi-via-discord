import { stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { describe, expect, it } from "vitest";
import { createAdapter } from "../../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const supervisorBinary = path.resolve(
  here,
  "..",
  "..",
  "dist",
  "win32-x64",
  "pi-via-discord-win-supervisor.exe",
);

const isWindows = process.platform === "win32";

describe("supervisor binary release artifact", () => {
  it("dist/win32-x64/pi-via-discord-win-supervisor.exe is present and non-empty", async () => {
    const stats = await stat(supervisorBinary);
    expect(stats.isFile()).toBe(true);
    expect(stats.size).toBeGreaterThan(100_000);
  });
});

const describeWin = isWindows ? describe : describe.skip;
const nodeBin = process.execPath;

function baseEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    SYSTEMROOT: process.env.SYSTEMROOT,
    SYSTEMDRIVE: process.env.SYSTEMDRIVE,
    WINDIR: process.env.WINDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
  };
}

/**
 * Verify a Windows PID is still in the live process table. Uses `tasklist`
 * because `process.kill(pid, 0)` on Windows can succeed against a zombie
 * (just-exited) PID until the handle is reaped — exactly the false-positive
 * window we are testing against.
 */
async function isPidAlive(pid: number): Promise<boolean> {
  try {
    const { stdout } = await execa("tasklist.exe", ["/NH", "/FI", `PID eq ${pid}`], {
      reject: false,
    });
    return new RegExp(`\\b${pid}\\b`).test(stdout);
  } catch {
    return false;
  }
}

async function waitForPidDead(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPidAlive(pid))) return true;
    await sleep(150);
  }
  return false;
}

describeWin("Windows supervisor — orphan-free invariant", () => {
  it("ready frame + stdout proxy; force-kill terminates child", async () => {
    const adapter = createAdapter("win32");
    const child = await adapter.spawnChild({
      command: nodeBin,
      // Long-running child: writes hello then idles forever on a timer.
      args: ["-e", "process.stdout.write('hello-from-child\\n');setInterval(()=>{},1000);"],
      cwd: process.cwd(),
      env: baseEnv(),
    });

    let stdoutContent = "";
    if (child.stdout !== null) {
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutContent += chunk.toString("utf8");
      });
    }
    expect(child.pid).toBeGreaterThan(0);

    // Allow stdout to arrive.
    await sleep(500);
    expect(stdoutContent).toContain("hello-from-child");
    expect(await isPidAlive(child.pid)).toBe(true);

    // Force kill via supervisor (Job Object close).
    const result = await adapter.killProcessTree(child.processHandle, "force");
    expect(result.remaining).toBe(0);

    // Real invariant: child process is gone.
    expect(await waitForPidDead(child.pid)).toBe(true);
  }, 20_000);

  it("graceful kill terminates child (stdin EOF or escalation)", async () => {
    const adapter = createAdapter("win32");
    const child = await adapter.spawnChild({
      command: nodeBin,
      // Idles until stdin closes; should exit cleanly under `stop:graceful`.
      args: [
        "-e",
        "process.stdin.on('end',()=>process.exit(0));process.stdin.resume();setInterval(()=>{},1000);",
      ],
      cwd: process.cwd(),
      env: baseEnv(),
    });
    if (child.stdout !== null) child.stdout.on("data", () => {});

    const result = await adapter.killProcessTree(child.processHandle, "graceful");
    expect(result.remaining).toBe(0);
    expect(await waitForPidDead(child.pid)).toBe(true);
  }, 20_000);

  it("force kill leaves no orphan child (the Job Object kill-on-close guarantee)", async () => {
    // This is the same scenario as the first test viewed from the
    // "no orphan" angle. We assert both the kill result and the OS-level
    // absence of the PID afterwards, which is the only way `taskkill`-free
    // process-tree cleanup can be observed end-to-end.
    const adapter = createAdapter("win32");
    const child = await adapter.spawnChild({
      command: nodeBin,
      args: ["-e", "setInterval(()=>{},1000);"],
      cwd: process.cwd(),
      env: baseEnv(),
    });
    if (child.stdout !== null) child.stdout.on("data", () => {});
    if (child.stderr !== null) child.stderr.on("data", () => {});

    expect(await isPidAlive(child.pid)).toBe(true);
    await adapter.killProcessTree(child.processHandle, "force");
    expect(await waitForPidDead(child.pid)).toBe(true);
  }, 20_000);

  it("child-of-child: killing parent terminates the entire process tree", async () => {
    const adapter = createAdapter("win32");
    // Child spawns a grandchild and prints its PID prefixed with `gc:` so
    // the test can capture it.
    const grandchildScript =
      "const {spawn}=require('node:child_process');" +
      "const gc=spawn(process.execPath,['-e','setInterval(()=>{},1000);'],{stdio:'ignore'});" +
      "process.stdout.write('gc:'+gc.pid+'\\n');" +
      "setInterval(()=>{},1000);";
    const child = await adapter.spawnChild({
      command: nodeBin,
      args: ["-e", grandchildScript],
      cwd: process.cwd(),
      env: baseEnv(),
    });

    let grandchildPid = 0;
    if (child.stdout !== null) {
      child.stdout.on("data", (chunk: Buffer) => {
        const m = /gc:(\d+)/.exec(chunk.toString("utf8"));
        if (m?.[1] !== undefined) grandchildPid = Number.parseInt(m[1], 10);
      });
    }
    if (child.stderr !== null) child.stderr.on("data", () => {});

    // Wait for grandchild to spawn and announce.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && grandchildPid === 0) {
      await sleep(100);
    }
    expect(grandchildPid).toBeGreaterThan(0);
    expect(await isPidAlive(grandchildPid)).toBe(true);

    // Kill the immediate child via the Job Object.
    await adapter.killProcessTree(child.processHandle, "force");

    // Both child and grandchild must be gone — this is the entire reason
    // the Job Object supervisor pattern exists (docs/13 §4.1.1 + ADR-022).
    expect(await waitForPidDead(child.pid)).toBe(true);
    expect(await waitForPidDead(grandchildPid)).toBe(true);
  }, 30_000);
});

describe("happy-path taskkill invariant", () => {
  it("Node platform source contains no 'taskkill' references", async () => {
    const { readFile } = await import("node:fs/promises");
    const adapterSrc = await readFile(path.resolve(here, "..", "..", "src", "adapter.ts"), "utf8");
    const winSrc = await readFile(
      path.resolve(here, "..", "..", "src", "win-supervisor.ts"),
      "utf8",
    );
    expect(adapterSrc).not.toContain("taskkill");
    expect(winSrc).not.toContain("taskkill");
  });
});
