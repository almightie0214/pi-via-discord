import { readFileSync } from "node:fs";
import process from "node:process";
import { UnsupportedPlatform } from "./errors.js";
import type { PlatformId } from "./types.js";

export function detectPlatform(): PlatformId {
  if (process.platform === "win32") return "win32";
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "linux") {
    try {
      const release = readFileSync("/proc/version", "utf8").toLowerCase();
      if (release.includes("microsoft") || release.includes("wsl")) return "wsl";
    } catch {
      /* fall through */
    }
    return "linux";
  }
  throw new UnsupportedPlatform(`Unsupported platform: ${process.platform}`);
}
