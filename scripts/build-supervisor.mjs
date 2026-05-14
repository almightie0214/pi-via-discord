#!/usr/bin/env node
// Builds packages/platform/native/win-supervisor with Go and places the
// resulting executable at packages/platform/bin/win32-x64/.
// (Deliberately OUTSIDE `dist/` so tsup's pre-build clean doesn't try
// to unlink the live, in-use exe during `/admin self-update` — Windows
// won't let you delete a locked exe. Go's own build uses MoveFileEx-
// rename-on-write, which IS allowed even on locked targets, so the
// new exe lands cleanly and the running supervisor keeps using the
// old one until the bot restarts.)
// Skipped silently on non-Windows hosts (the binary only matters on Windows).
// docs/13-platform-spec.md §4.1.1 + §5.

import { spawn } from "node:child_process";
import { exec } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const nativeDir = path.join(root, "packages", "platform", "native", "win-supervisor");
const outDir = path.join(root, "packages", "platform", "bin", "win32-x64");

if (!existsSync(path.join(nativeDir, "go.mod"))) {
  process.stderr.write("supervisor native source missing — skipping\n");
  process.exit(0);
}

if (process.platform !== "win32") {
  process.stderr.write(`skipping supervisor build on ${process.platform} (Windows-only target)\n`);
  process.exit(0);
}

const execAsync = promisify(exec);

async function findGoBinary() {
  if (process.env.GO_BIN) return process.env.GO_BIN;
  try {
    const { stdout } = await execAsync("where go", { windowsHide: true });
    const first = stdout.split(/\r?\n/).find((s) => s.trim().length > 0);
    if (first) return first.trim();
  } catch {
    /* not on PATH */
  }
  const candidates = [
    "C:\\Program Files\\Go\\bin\\go.exe",
    "C:\\Program Files (x86)\\Go\\bin\\go.exe",
    "C:\\Go\\bin\\go.exe",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error("Go binary not found. Install Go or set GO_BIN environment variable.");
}

mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, "pi-via-discord-win-supervisor.exe");
const goBin = await findGoBinary();

process.stdout.write(`go build: ${goBin}\n`);
process.stdout.write(`  cwd: ${nativeDir}\n`);
process.stdout.write(`  out: ${outFile}\n`);

const args = [
  "build",
  "-trimpath",
  "-ldflags",
  "-s -w",
  "-o",
  outFile,
  "./cmd/pi-via-discord-win-supervisor",
];

const child = spawn(goBin, args, {
  cwd: nativeDir,
  stdio: "inherit",
});

child.on("exit", (code) => {
  if (code === 0) process.stdout.write(`built: ${outFile}\n`);
  process.exit(code ?? 1);
});

child.on("error", (err) => {
  process.stderr.write(`go build failed to start: ${err.message}\n`);
  process.exit(1);
});
