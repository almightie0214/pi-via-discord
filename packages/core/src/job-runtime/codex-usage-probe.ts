// Periodically queries ChatGPT's subscription usage endpoint so the
// reply renderer can show "5h X% / W Y%" in Discord on every codex
// turn — same data patlux/pi-chatgpt-limit surfaces in pi's CLI footer.
//
// Reads the operator's `~/.pi/agent/auth.json` directly: pi keeps an
// `openai-codex` OAuth entry there with `{access, refresh, expires,
// accountId}`. We hit `GET https://chatgpt.com/backend-api/wham/usage`
// with `Authorization: Bearer <access>` + `chatgpt-account-id:
// <accountId>` and parse `rate_limit.primary_window` /
// `secondary_window`, distinguishing 5-hour vs weekly by their
// `limit_window_seconds`.
//
// The probe runs out-of-band on a 60 s interval; the renderer reads
// only the latest cached snapshot synchronously so reply latency is
// unaffected. Pi rotates the access token periodically — we re-read
// the auth file on every refresh so a stale token never lingers.
//
// All failures (file missing, token expired, network error, non-2xx
// response) leave the cache empty and are logged at debug. The
// renderer just skips the line when no snapshot is available.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Logger } from "@pi-via-discord/observability";

const USAGE_ENDPOINT = "https://chatgpt.com/backend-api/wham/usage";
const FIVE_HOUR_SECONDS = 5 * 60 * 60;
const WEEK_SECONDS = 7 * 24 * 60 * 60;
const WINDOW_MATCH_TOLERANCE = 120;

export interface CodexUsageWindow {
  readonly usedPercent: number;
  readonly windowSeconds: number;
  /** Unix epoch seconds; null when the upstream didn't report it. */
  readonly resetAt: number | null;
}

export interface CodexUsageSnapshot {
  readonly fiveHour: CodexUsageWindow | null;
  readonly weekly: CodexUsageWindow | null;
  readonly planType: string | null;
  /** Unix epoch ms the snapshot was last fetched. */
  readonly fetchedAt: number;
}

export interface CodexUsageProbe {
  /** Latest cached snapshot, or null if none yet / last fetch failed. */
  getCached(): CodexUsageSnapshot | null;
  /** Force a refresh; resolves with the new snapshot or null on failure. */
  refresh(): Promise<CodexUsageSnapshot | null>;
  /** Start a background refresh timer. Safe to call multiple times. */
  start(intervalMs: number): void;
  /** Cancel the background refresh timer. */
  stop(): void;
}

export interface CreateCodexUsageProbeOptions {
  readonly logger: Logger;
  /** Override for tests. Defaults to `os.homedir()`. */
  readonly homeDir?: string;
  /** Override for tests. Defaults to global `fetch`. */
  readonly fetchImpl?: typeof fetch;
}

interface CodexOAuthEntry {
  readonly access: string;
  readonly accountId: string;
  readonly expires: number;
}

async function readCodexOAuth(authPath: string): Promise<CodexOAuthEntry | null> {
  let raw: string;
  try {
    raw = await fs.readFile(authPath, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const entry = (parsed as Record<string, unknown>)["openai-codex"];
  if (entry === null || typeof entry !== "object") return null;
  const e = entry as Record<string, unknown>;
  if (e.type !== "oauth") return null;
  const access = typeof e.access === "string" ? e.access : null;
  const accountId = typeof e.accountId === "string" ? e.accountId : null;
  const expires = typeof e.expires === "number" ? e.expires : null;
  if (access === null || accountId === null || expires === null) return null;
  return { access, accountId, expires };
}

function parseWindow(value: unknown): CodexUsageWindow | null {
  if (value === null || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const usedPercent = typeof v.used_percent === "number" ? v.used_percent : null;
  const windowSeconds = typeof v.limit_window_seconds === "number" ? v.limit_window_seconds : null;
  if (usedPercent === null || windowSeconds === null) return null;
  const resetAt = typeof v.reset_at === "number" ? v.reset_at : null;
  return { usedPercent, windowSeconds, resetAt };
}

function classifyWindows(windows: readonly CodexUsageWindow[]): {
  fiveHour: CodexUsageWindow | null;
  weekly: CodexUsageWindow | null;
} {
  const fiveHour =
    windows.find((w) => Math.abs(w.windowSeconds - FIVE_HOUR_SECONDS) <= WINDOW_MATCH_TOLERANCE) ??
    null;
  const weekly =
    windows.find((w) => Math.abs(w.windowSeconds - WEEK_SECONDS) <= WINDOW_MATCH_TOLERANCE) ?? null;
  return { fiveHour, weekly };
}

function parseUsagePayload(payload: unknown): CodexUsageSnapshot | null {
  if (payload === null || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  const rateLimit = root.rate_limit;
  if (rateLimit === null || typeof rateLimit !== "object") return null;
  const rl = rateLimit as Record<string, unknown>;
  const candidates = [parseWindow(rl.primary_window), parseWindow(rl.secondary_window)].filter(
    (w): w is CodexUsageWindow => w !== null,
  );
  const { fiveHour, weekly } = classifyWindows(candidates);
  const planType = typeof root.plan_type === "string" ? root.plan_type : null;
  return {
    fiveHour,
    weekly,
    planType,
    fetchedAt: Date.now(),
  };
}

export function createCodexUsageProbe(opts: CreateCodexUsageProbeOptions): CodexUsageProbe {
  const logger = opts.logger;
  const homeDir = opts.homeDir ?? os.homedir();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const authPath = path.join(homeDir, ".pi", "agent", "auth.json");

  let cached: CodexUsageSnapshot | null = null;
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<CodexUsageSnapshot | null> | null = null;

  async function performRefresh(): Promise<CodexUsageSnapshot | null> {
    const cred = await readCodexOAuth(authPath);
    if (cred === null) {
      logger.debug({ authPath }, "codex usage probe: no openai-codex OAuth entry");
      return null;
    }
    if (cred.expires <= Date.now()) {
      logger.debug({ expires: cred.expires }, "codex usage probe: token expired, skipping fetch");
      return null;
    }
    let response: Response;
    try {
      response = await fetchImpl(USAGE_ENDPOINT, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${cred.access}`,
          Accept: "application/json",
          "User-Agent": "pi-via-discord/codex-usage-probe",
          "chatgpt-account-id": cred.accountId,
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      logger.debug(
        { err: err instanceof Error ? err.message : String(err) },
        "codex usage probe: fetch failed",
      );
      return null;
    }
    if (!response.ok) {
      logger.debug({ status: response.status }, "codex usage probe: non-2xx");
      return null;
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      logger.debug("codex usage probe: non-JSON response");
      return null;
    }
    const snapshot = parseUsagePayload(json);
    if (snapshot === null) {
      logger.debug("codex usage probe: unrecognized payload shape");
      return null;
    }
    cached = snapshot;
    logger.debug(
      {
        fiveHour: snapshot.fiveHour?.usedPercent,
        weekly: snapshot.weekly?.usedPercent,
      },
      "codex usage probe: refreshed",
    );
    return snapshot;
  }

  return {
    getCached() {
      return cached;
    },
    async refresh() {
      if (inFlight !== null) return inFlight;
      inFlight = performRefresh().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
    start(intervalMs) {
      if (timer !== null) return;
      // Kick once immediately so the first reply doesn't wait a full
      // interval for a snapshot to appear.
      void this.refresh();
      timer = setInterval(() => {
        void this.refresh();
      }, intervalMs);
      // Allow node to exit even if the timer is still scheduled — the
      // bot's own shutdown path calls stop(), but tests that forget to
      // do so shouldn't hang the runner.
      if (typeof timer.unref === "function") timer.unref();
    },
    stop() {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
