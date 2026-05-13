// docs/15-observability-spec.md §2 + §4.4.
//
// The full `buildInfoSnapshot` helper in §4.4 reads from the storage,
// discord, and platform packages — wiring that up here would introduce a
// circular `observability ↔ storage` dependency. This package therefore
// publishes only the snapshot shape and a passthrough builder; the call site
// (cli / core in milestone M11) fetches the data and constructs the
// `InfoSnapshot` directly.

export interface InfoSnapshot {
  pi_discord: {
    version: string;
    buildDate: string;
    nodeVersion: string;
    platform: string;
  };
  pairing: {
    ownerId: string | null;
    applicationId: string | null;
    pairedAt: string | null;
    deviceHostname: string | null;
  };
  runtime: {
    pid: number;
    uptimeSec: number;
    cwd: string;
    runtimeMode: string;
  };
  discord: {
    connectionStatus: "ready" | "reconnecting" | "degraded" | "disconnected";
    latencyMs: number | null;
    activeGuilds: number;
    lastReady: string | null;
  };
  pi: {
    binary: string;
    version: string;
    source: string;
  };
  workspaces: {
    active: number;
    running: number;
    queued: number;
    quarantined: number;
    failedCreate: number;
  };
  approvals: {
    pending: number;
    decided24h: number;
    expired24h: number;
  };
  jobs: {
    last24h: {
      success: number;
      failed: number;
      cancelled: number;
      timedOut: number;
    };
  };
  policy: {
    enforcement: "strong" | "mediated" | "best_effort";
    protectedBranches: readonly string[];
    childPiToolHook: boolean;
    commandWrapper: boolean;
  };
  redaction: {
    matchesLast24h: Record<string, number>;
    blockedLast24h: number;
  };
}

export function buildInfoSnapshot(snapshot: InfoSnapshot): InfoSnapshot {
  return snapshot;
}
