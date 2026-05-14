import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { type BackupInfo, backup } from "./backup.js";
import type { Database } from "./db.js";
import {
  MigrationCodeMismatch,
  MigrationFailed,
  MigrationGapError,
  SchemaDowngradeError,
} from "./errors.js";
import { MAX_KNOWN_MIGRATION_VERSION } from "./migrations-manifest.js";

const MIGRATION_FILE_RE = /^(\d{4})_(.+)\.sql$/;

export interface MigrationResult {
  startVersion: number;
  endVersion: number;
  applied: AppliedMigration[];
  backupPath: string | null;
}

export interface AppliedMigration {
  version: number;
  name: string;
  durationMs: number;
}

export interface RunMigrationsOptions {
  readonly db: Database;
  readonly migrationsDir: string;
  readonly backupBeforeApply?: boolean;
  readonly expectMaxKnownVersion?: number;
}

interface MigrationFile {
  version: number;
  name: string;
  file: string;
}

export async function runMigrations(opts: RunMigrationsOptions): Promise<MigrationResult> {
  const expectMaxKnownVersion = opts.expectMaxKnownVersion ?? MAX_KNOWN_MIGRATION_VERSION;
  const { db, migrationsDir } = opts;

  const tableRow = db
    .prepare<[string], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
    )
    .get("schema_migrations");

  if (tableRow === undefined) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version INTEGER PRIMARY KEY,
         name TEXT NOT NULL,
         applied_at TEXT NOT NULL
       );`,
    );
  }

  const currentRow = db
    .prepare<[], { v: number | null }>("SELECT MAX(version) AS v FROM schema_migrations")
    .get();
  const currentVersion = currentRow?.v ?? 0;

  if (currentVersion > expectMaxKnownVersion) {
    throw new SchemaDowngradeError(
      `DB version ${currentVersion} is newer than max known ${expectMaxKnownVersion}. Upgrade pi-via-discord or restore from backup.`,
    );
  }
  if (currentVersion === expectMaxKnownVersion) {
    return {
      startVersion: currentVersion,
      endVersion: currentVersion,
      applied: [],
      backupPath: null,
    };
  }

  let backupPath: string | null = null;
  if ((opts.backupBeforeApply ?? true) && currentVersion > 0) {
    const info: BackupInfo = await backup({
      db,
      suffix: `pre-migration-v${currentVersion}`,
    });
    backupPath = info.path;
  }

  const entries = await readdir(migrationsDir);
  const files: MigrationFile[] = [];
  for (const f of entries) {
    const m = MIGRATION_FILE_RE.exec(f);
    if (m === null) continue;
    files.push({
      version: Number.parseInt(m[1] ?? "0", 10),
      name: m[2] ?? "",
      file: f,
    });
  }
  files.sort((a, b) => a.version - b.version);

  for (let i = 0; i < files.length; i++) {
    const entry = files[i];
    if (entry === undefined) continue;
    if (entry.version !== i + 1) {
      throw new MigrationGapError(`Migration version gap at ${entry.file}`);
    }
  }

  if (files.length !== expectMaxKnownVersion) {
    throw new MigrationCodeMismatch(
      `migrationsDir has ${files.length} files but expectMaxKnownVersion=${expectMaxKnownVersion}`,
    );
  }

  const applied: AppliedMigration[] = [];
  const insertRecord = db.prepare<[number, string, string]>(
    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
  );
  for (const m of files) {
    if (m.version <= currentVersion) continue;
    const sql = await readFile(path.join(migrationsDir, m.file), "utf8");
    const start = Date.now();
    try {
      db.transaction(() => {
        db.exec(sql);
        insertRecord.run(m.version, m.name, new Date().toISOString());
      })();
    } catch (err) {
      throw new MigrationFailed(`Migration ${m.file} failed`, { cause: err });
    }
    applied.push({
      version: m.version,
      name: m.name,
      durationMs: Date.now() - start,
    });
  }

  return {
    startVersion: currentVersion,
    endVersion: expectMaxKnownVersion,
    applied,
    backupPath,
  };
}
