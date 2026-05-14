import { access, copyFile, open as fsOpen, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { getPlatformAdapter } from "@pi-via-discord/platform";
import { lock as acquireLock } from "proper-lockfile";
import type { Database } from "./db.js";
import { RestoreLockError } from "./errors.js";

export interface BackupInfo {
  path: string;
  bytes: number;
  version: number;
  createdAt: string;
}

export interface BackupOptions {
  readonly db: Database;
  readonly suffix?: string;
  readonly dir?: string;
}

export async function backup(opts: BackupOptions): Promise<BackupInfo> {
  const dir = opts.dir ?? path.join(path.dirname(opts.db.path), "backups");
  await mkdir(dir, { recursive: true });

  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = opts.suffix !== undefined ? `.${opts.suffix}` : "";
  const target = path.join(dir, `pi-via-discord.${ts}${suffix}.sqlite.bak`);

  await opts.db.raw.backup(target);

  const st = await stat(target);
  const versionRow = opts.db
    .prepare<[], { v: number | null }>("SELECT MAX(version) AS v FROM schema_migrations")
    .get();
  const version = versionRow?.v ?? 0;

  return {
    path: target,
    bytes: st.size,
    version,
    createdAt: new Date().toISOString(),
  };
}

export interface RestoreOptions {
  readonly backupPath: string;
  readonly targetDbPath: string;
}

export async function restore(opts: RestoreOptions): Promise<void> {
  const adapter = getPlatformAdapter();
  const target = adapter.resolvePath(opts.targetDbPath);
  await mkdir(path.dirname(target), { recursive: true });

  const fh = await fsOpen(target, "a");
  await fh.close();

  const lockfilePath = `${target}.lock`;
  const release = await acquireLock(target, {
    realpath: false,
    stale: 60_000,
    retries: { retries: 0 },
    lockfilePath,
  }).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOCKED") {
      throw new RestoreLockError("target DB is in use; stop pi-via-discord first before restore", {
        cause: err,
      });
    }
    throw err;
  });

  try {
    try {
      await access(target);
      const preRestore = `${target}.pre-restore.${Date.now()}.bak`;
      await rename(target, preRestore);
    } catch {
      /* fresh target — nothing to back up */
    }

    await copyFile(opts.backupPath, target);
    await rm(`${target}-wal`, { force: true });
    await rm(`${target}-shm`, { force: true });
  } finally {
    await release();
  }
}
