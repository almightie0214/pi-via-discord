import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Database,
  MIGRATIONS_DIR,
  openDatabase,
  runMigrations,
} from "@pi-via-discord/storage";

export interface TestDb {
  db: Database;
  dir: string;
  dbPath: string;
  cleanup(): Promise<void>;
}

export interface MakeTestDbOptions {
  migrationsDir?: string;
  skipMigrations?: boolean;
}

export async function makeTestDb(options: MakeTestDbOptions = {}): Promise<TestDb> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-test-"));
  const dbPath = path.join(dir, "test.sqlite");
  const db = await openDatabase({ path: dbPath });
  if (options.skipMigrations !== true) {
    await runMigrations({
      db,
      migrationsDir: options.migrationsDir ?? MIGRATIONS_DIR,
      backupBeforeApply: false,
    });
  }

  let cleaned = false;
  return {
    db,
    dir,
    dbPath,
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      try {
        db.close();
      } catch {
        /* already closed */
      }
      // Windows may hold the lockfile briefly after close; small delay reduces
      // EBUSY noise from rm.
      await sleep(50);
      try {
        await rm(dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    },
  };
}
