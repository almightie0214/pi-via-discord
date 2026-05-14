// docs/07-job-runtime-spec.md §4.8.

import type { Logger } from "@pi-via-discord/observability";
import type { WatchdogStats } from "./types.js";

const TICK_INTERVAL_MS = 1_000;

export interface Watchdog {
  arm(opts: {
    jobId: string;
    idleMs: number;
    hardMs: number;
    onIdleTimeout: () => void;
    onHardTimeout: () => void;
  }): void;
  notifyActivity(jobId: string): void;
  disarm(jobId: string): void;
  stats(): WatchdogStats;
}

export interface CreateWatchdogOptions {
  readonly logger: Logger;
  /** Override for tests. */
  readonly tickIntervalMs?: number;
}

interface Timer {
  jobId: string;
  idleMs: number;
  hardMs: number;
  lastActivity: number;
  armedAt: number;
  onIdle: () => void;
  onHard: () => void;
  interval: NodeJS.Timeout;
}

export function createWatchdog(opts: CreateWatchdogOptions): Watchdog {
  const timers = new Map<string, Timer>();
  let idleResets = 0;
  const tickMs = opts.tickIntervalMs ?? TICK_INTERVAL_MS;

  function tick(jobId: string): void {
    const t = timers.get(jobId);
    if (t === undefined) return;
    const now = Date.now();
    if (now - t.armedAt >= t.hardMs) {
      timers.delete(jobId);
      clearInterval(t.interval);
      try {
        t.onHard();
      } catch (err) {
        opts.logger.error({ err, jobId }, "watchdog onHard failed");
      }
      return;
    }
    if (now - t.lastActivity >= t.idleMs) {
      timers.delete(jobId);
      clearInterval(t.interval);
      try {
        t.onIdle();
      } catch (err) {
        opts.logger.error({ err, jobId }, "watchdog onIdle failed");
      }
    }
  }

  return {
    arm({ jobId, idleMs, hardMs, onIdleTimeout, onHardTimeout }) {
      const existing = timers.get(jobId);
      if (existing !== undefined) {
        clearInterval(existing.interval);
        timers.delete(jobId);
      }
      const now = Date.now();
      const interval = setInterval(() => tick(jobId), tickMs);
      timers.set(jobId, {
        jobId,
        idleMs,
        hardMs,
        lastActivity: now,
        armedAt: now,
        onIdle: onIdleTimeout,
        onHard: onHardTimeout,
        interval,
      });
    },

    notifyActivity(jobId) {
      const t = timers.get(jobId);
      if (t === undefined) return;
      t.lastActivity = Date.now();
      idleResets += 1;
    },

    disarm(jobId) {
      const t = timers.get(jobId);
      if (t === undefined) return;
      clearInterval(t.interval);
      timers.delete(jobId);
    },

    stats() {
      return { armed: timers.size, idleResets };
    },
  };
}
