import { readFile } from "node:fs/promises";
import process from "node:process";
import { execa } from "execa";
import type { PlatformId, ProcessHandle } from "./types.js";

export async function isProcessAlive(
  handle: ProcessHandle,
  platformId: PlatformId,
): Promise<boolean> {
  try {
    process.kill(handle.pid, 0);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ESRCH" || code === "EPERM") return false;
    throw err;
  }
  const current = await getProcessStartTime(handle.pid, platformId);
  if (current === null) return false;
  return current === handle.startTime;
}

export async function getProcessStartTime(
  pid: number,
  platformId: PlatformId,
): Promise<bigint | null> {
  switch (platformId) {
    case "linux":
    case "wsl":
      return readLinuxStartTime(pid);
    case "darwin":
      return readDarwinStartTime(pid);
    case "win32":
      return readWin32StartTime(pid);
  }
}

async function readLinuxStartTime(pid: number): Promise<bigint | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const lastParen = stat.lastIndexOf(")");
    if (lastParen < 0) return null;
    const fields = stat.slice(lastParen + 2).split(" ");
    // /proc/<pid>/stat: pid (comm) state ppid pgrp session tty_nr ... starttime
    // After splitting on the substring after ") ", index 19 is starttime (clock ticks since boot).
    const raw = fields[19];
    if (raw === undefined) return null;
    return BigInt(raw);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "EACCES") return null;
    return null;
  }
}

async function readDarwinStartTime(pid: number): Promise<bigint | null> {
  try {
    const { stdout } = await execa("ps", ["-o", "lstart=", "-p", String(pid)]);
    const trimmed = stdout.trim();
    if (trimmed === "") return null;
    return BigInt(Date.parse(trimmed));
  } catch {
    return null;
  }
}

async function readWin32StartTime(pid: number): Promise<bigint | null> {
  try {
    const { stdout } = await execa("powershell.exe", [
      "-NoProfile",
      "-Command",
      `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.Ticks`,
    ]);
    const trimmed = stdout.trim();
    if (trimmed === "") return null;
    return BigInt(trimmed);
  } catch {
    return null;
  }
}
