// Persists a tiny breadcrumb across an `/admin self-update` restart so
// the new bot process can (a) prewarm the same workspace's pi child
// and (b) post a "back up" confirmation into the thread that ran the
// command. Without this the operator has to send a dummy message to
// trigger a lazy pi spawn before any `/pi`-family slash works.
//
// The file lives at `<paths.home>/.self-update-pending.json` — same
// dir as the SQLite db so we can rely on it existing and being
// operator-writable. Stale markers (e.g. from a previous crash) are
// safe to consume: we just log and post the recovery message anyway.

import * as fs from "node:fs/promises";
import * as path from "node:path";

const MARKER_FILENAME = ".self-update-pending.json";

export interface SelfUpdateMarker {
  /** Discord thread id the `/admin self-update` ran in. */
  readonly threadId: string;
  /** Workspace id resolved from the thread at write time. Null when the command ran in a non-workspace channel (e.g. DM or admin channel). */
  readonly workspaceId: string | null;
  /** Discord user id that triggered the self-update. Used as the
   * synthetic git author for the prewarm spawn so commit identity
   * stays correct if pi happens to make a commit on its first turn. */
  readonly requestedBy: string;
  /** Unix epoch ms the marker was written. */
  readonly writtenAt: number;
}

function markerPath(homeDir: string): string {
  return path.join(homeDir, MARKER_FILENAME);
}

export async function writeSelfUpdateMarker(
  homeDir: string,
  marker: SelfUpdateMarker,
): Promise<void> {
  const dest = markerPath(homeDir);
  const tmp = `${dest}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(marker, null, 2), "utf8");
  await fs.rename(tmp, dest);
}

/**
 * Reads + deletes the marker file. Returns null if no marker exists,
 * the marker is malformed, or required fields are missing — the
 * caller proceeds normally in those cases. Always deletes the file
 * (even on parse error) so a poisoned marker can't loop forever.
 */
export async function readAndConsumeSelfUpdateMarker(
  homeDir: string,
): Promise<SelfUpdateMarker | null> {
  const src = markerPath(homeDir);
  let raw: string;
  try {
    raw = await fs.readFile(src, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  // Delete first — if we crash during processing, we don't want to
  // re-enter the recovery path on every restart.
  await fs.unlink(src).catch(() => undefined);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const p = parsed as Record<string, unknown>;
  const threadId = typeof p.threadId === "string" ? p.threadId : null;
  const requestedBy = typeof p.requestedBy === "string" ? p.requestedBy : null;
  if (threadId === null || requestedBy === null) return null;
  const workspaceId = typeof p.workspaceId === "string" ? p.workspaceId : null;
  const writtenAt = typeof p.writtenAt === "number" ? p.writtenAt : Date.now();
  return { threadId, workspaceId, requestedBy, writtenAt };
}
