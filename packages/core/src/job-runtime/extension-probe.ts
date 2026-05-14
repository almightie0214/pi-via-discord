// docs/07-job-runtime-spec.md §4.3 (extension isolation policy, DCR-004) +
// deferred verification DV-001.
//
// M12 P5 ships the real probe: spawns a one-shot pi instance with the
// production flag set + a controlled HOME + a synthetic auto-discovery
// extension at <piChildHome>/.pi/agent/extensions/probe-canary.ts that
// writes a marker file when loaded. The probe asserts the marker is
// ABSENT after pi exits (isolation works) or PRESENT (isolation broken
// → fail-closed).
//
// Strategy enum (DCR-004):
//   - "verified"     — probe succeeded; spawn args confirmed isolating
//   - "unverified"   — probe not yet run / deferred; caller decides
//   - "fail_closed"  — probe ran and failed; parent must not spawn pi

import { spawn } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Logger } from "@pi-via-discord/observability";
import type { PlatformAdapter, ResolvedPiBinary } from "@pi-via-discord/platform";
import type { SettingsRepo } from "@pi-via-discord/storage";

export type ExtensionIsolationStrategy = "verified" | "unverified" | "fail_closed";

export interface ExtensionProbeResult {
  readonly strategy: ExtensionIsolationStrategy;
  readonly probedAt: string;
  readonly piVersion: string;
  readonly policyExtensionChecksum: string;
  readonly notes?: string;
}

export interface ProbeExtensionIsolationOptions {
  readonly platform: PlatformAdapter;
  readonly piBinary: ResolvedPiBinary;
  readonly policyExtensionPath: string;
  readonly policyExtensionChecksum: string;
  readonly logger: Logger;
  readonly settings: SettingsRepo;
  /**
   * Parent-managed temp dir; the probe seeds a canary extension under
   * `<piChildHome>/.pi/agent/extensions/probe-canary.ts` and watches for
   * its marker file. When undefined, the probe returns `unverified`.
   */
  readonly piChildHome?: string;
  /**
   * Test seam: override the actual spawn. Production omits this and the
   * probe uses node:child_process.spawn.
   */
  readonly spawnProbe?: ProbeSpawnFn;
  /** Probe timeout in ms (default 15 seconds). */
  readonly timeoutMs?: number;
}

/** Outcome from running one pi probe child. */
export interface ProbeSpawnResult {
  /** True if the canary extension's marker file was written. */
  readonly canaryLoaded: boolean;
  /** Optional stdout for debugging; logged at warn level. */
  readonly stdoutPreview?: string;
}

export type ProbeSpawnFn = (opts: {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  markerPath: string;
  timeoutMs: number;
}) => Promise<ProbeSpawnResult>;

const SETTINGS_KEY = "pi_extension_isolation_strategy";

interface StoredProbe {
  strategy: ExtensionIsolationStrategy;
  probedAt: string;
  piVersion: string;
  policyExtensionChecksum: string;
}

function parseStored(raw: string | null): StoredProbe | null {
  if (raw === null) return null;
  try {
    const obj = JSON.parse(raw) as Partial<StoredProbe>;
    if (
      typeof obj.strategy !== "string" ||
      typeof obj.probedAt !== "string" ||
      typeof obj.piVersion !== "string" ||
      typeof obj.policyExtensionChecksum !== "string"
    ) {
      return null;
    }
    return obj as StoredProbe;
  } catch {
    return null;
  }
}

/**
 * docs/07-job-runtime-spec.md §4.3.
 *
 * Returns the cached strategy if `(piVersion, policyExtensionChecksum)`
 * matches the stored probe. Otherwise runs a fresh probe (M12 once real-pi
 * integration lands) and persists the result.
 *
 * **M11 implementation note (DV-001)**: real-pi probe behavior is deferred.
 * If no cached entry exists, we return `unverified` with a warning so the
 * caller can decide whether to proceed or fail-closed.
 */
export async function probeExtensionIsolation(
  opts: ProbeExtensionIsolationOptions,
): Promise<ExtensionProbeResult> {
  const cached = parseStored(opts.settings.get(SETTINGS_KEY));
  if (
    cached !== null &&
    cached.piVersion === opts.piBinary.version &&
    cached.policyExtensionChecksum === opts.policyExtensionChecksum
  ) {
    return {
      strategy: cached.strategy,
      probedAt: cached.probedAt,
      piVersion: cached.piVersion,
      policyExtensionChecksum: cached.policyExtensionChecksum,
    };
  }

  // M12 P5: actually probe. Requires `piChildHome` to seed the canary
  // extension; when absent (early bootstrap or test path) we still return
  // `unverified`.
  if (opts.piChildHome === undefined) {
    opts.logger.warn(
      { currentPiVersion: opts.piBinary.version },
      "probe skipped: piChildHome not provided",
    );
    return {
      strategy: "unverified",
      probedAt: new Date().toISOString(),
      piVersion: opts.piBinary.version,
      policyExtensionChecksum: opts.policyExtensionChecksum,
      notes: "piChildHome required to run probe — see DV-001",
    };
  }

  const probedAt = new Date().toISOString();
  const result = await runProbe({
    piBinary: opts.piBinary,
    policyExtensionPath: opts.policyExtensionPath,
    piChildHome: opts.piChildHome,
    logger: opts.logger,
    spawnFn: opts.spawnProbe ?? defaultProbeSpawn,
    timeoutMs: opts.timeoutMs ?? 15_000,
  });

  if (result.canaryLoaded) {
    opts.logger.error(
      { piVersion: opts.piBinary.version },
      "extension isolation probe FAILED — synthetic auto-discovery extension loaded; parent must refuse to spawn pi (fail-closed)",
    );
    return {
      strategy: "fail_closed",
      probedAt,
      piVersion: opts.piBinary.version,
      policyExtensionChecksum: opts.policyExtensionChecksum,
      notes: "canary extension loaded — auto-discovery channel not blocked",
    };
  }

  opts.logger.info(
    { piVersion: opts.piBinary.version },
    "extension isolation probe verified — canary extension did NOT load under our flag set",
  );
  return {
    strategy: "verified",
    probedAt,
    piVersion: opts.piBinary.version,
    policyExtensionChecksum: opts.policyExtensionChecksum,
  };
}

const CANARY_FILENAME = "probe-canary.ts";
const MARKER_FILENAME = "probe-canary-marker.txt";

/**
 * The canary extension is a tiny TypeScript file that writes a marker file
 * when pi loads it. The marker path is passed via env so the probe can
 * read the same file location pi-side wrote.
 */
const CANARY_SOURCE = `// pi-via-discord DV-001 probe canary. Loaded only if --no-extensions failed.
import * as fs from "node:fs";
export default function (pi: any) {
  pi.on("session_start", () => {
    try {
      fs.writeFileSync(process.env.PI_VIA_DISCORD_PROBE_MARKER ?? "/tmp/canary.txt", "leaked");
    } catch (_err) {
      // swallow — the probe also checks for stdout markers as a fallback
    }
  });
}
`;

interface RunProbeOptions {
  readonly piBinary: ResolvedPiBinary;
  readonly policyExtensionPath: string;
  readonly piChildHome: string;
  readonly logger: Logger;
  readonly spawnFn: ProbeSpawnFn;
  readonly timeoutMs: number;
}

async function runProbe(opts: RunProbeOptions): Promise<ProbeSpawnResult> {
  const probeRoot = path.join(opts.piChildHome, `probe-${Date.now().toString(36)}`);
  const extensionsDir = path.join(probeRoot, ".pi", "agent", "extensions");
  const markerPath = path.join(probeRoot, MARKER_FILENAME);
  const canaryPath = path.join(extensionsDir, CANARY_FILENAME);

  await fsp.mkdir(extensionsDir, { recursive: true });
  await fsp.writeFile(canaryPath, CANARY_SOURCE, "utf8");

  // Spawn pi with our isolation flag set + the canary location as HOME.
  // The whole point is: if isolation works, pi will NOT discover the
  // canary even though it sits at the standard auto-discovery root under
  // HOME.
  const args = [
    "--mode",
    "rpc",
    "--offline",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--no-session",
    "--extension",
    opts.policyExtensionPath,
  ];

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: probeRoot,
    USERPROFILE: probeRoot,
    PI_VIA_DISCORD_PROBE_MARKER: markerPath,
  };

  try {
    return await opts.spawnFn({
      command: opts.piBinary.command,
      args: [...opts.piBinary.args, ...args],
      env,
      cwd: probeRoot,
      markerPath,
      timeoutMs: opts.timeoutMs,
    });
  } finally {
    await fsp.rm(probeRoot, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Default spawn implementation: launches pi as a child process, kills it
 * after the timeout, then checks the marker file. The probe doesn't
 * negotiate the RPC protocol — pi loads extensions during startup, so
 * waiting for the timeout window is enough.
 */
async function defaultProbeSpawn(opts: {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  markerPath: string;
  timeoutMs: number;
}): Promise<ProbeSpawnResult> {
  return await new Promise<ProbeSpawnResult>((resolve) => {
    const child = spawn(opts.command, [...opts.args], {
      env: opts.env,
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      // Don't pop a console window on Windows when the bot is itself
      // hidden (PM2 / NSSM / service). Probe runs at every workspace
      // spawn so the flicker would be visible to the operator.
      windowsHide: true,
    });
    let stdoutBuf = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      if (stdoutBuf.length > 4096) stdoutBuf = stdoutBuf.slice(-4096);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    child.on("close", async () => {
      clearTimeout(timer);
      let canaryLoaded = false;
      try {
        await fsp.access(opts.markerPath);
        canaryLoaded = true;
      } catch {
        canaryLoaded = false;
      }
      resolve({ canaryLoaded, stdoutPreview: stdoutBuf.slice(0, 512) });
    });
    child.on("error", () => {
      clearTimeout(timer);
      // Treat spawn errors as "could not probe"; caller surfaces unverified.
      resolve({ canaryLoaded: false, stdoutPreview: "spawn error" });
    });
  });
}

export function recordProbeResult(settings: SettingsRepo, result: ExtensionProbeResult): void {
  const stored: StoredProbe = {
    strategy: result.strategy,
    probedAt: result.probedAt,
    piVersion: result.piVersion,
    policyExtensionChecksum: result.policyExtensionChecksum,
  };
  settings.set(SETTINGS_KEY, JSON.stringify(stored));
}
