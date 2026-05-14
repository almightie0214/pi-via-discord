import { open as fsOpen, mkdir } from "node:fs/promises";
import path from "node:path";
import { type Logger, createNoopLogger } from "@pi-via-discord/observability";
import { getPlatformAdapter } from "@pi-via-discord/platform";
import Sqlite from "better-sqlite3";
import { lock as acquireLock } from "proper-lockfile";
import { type AuditContext, auditContext } from "./audit-context.js";
import { SingleWriterViolation } from "./errors.js";

type RawDb = InstanceType<typeof Sqlite>;
type RawStmt = ReturnType<RawDb["prepare"]>;

export interface DatabaseOptions {
  readonly path: string;
  readonly readOnly?: boolean;
  readonly busyTimeoutMs?: number;
  readonly walAutocheckpoint?: number;
  readonly journalMode?: "wal" | "delete";
  /** Override the mmap byte budget. Windows forces 0 regardless. */
  readonly mmapBytes?: number;
  readonly foreignKeys?: boolean;
  readonly enableSettingsAudit?: boolean;
  readonly logger?: Logger;
}

export interface PreparedStatement<P extends unknown[], R> {
  run(...params: P): { changes: number; lastInsertRowid: number | bigint };
  get(...params: P): R | undefined;
  all(...params: P): R[];
  iterate(...params: P): IterableIterator<R>;
}

export interface Database {
  readonly raw: RawDb;
  readonly path: string;
  readonly isReadOnly: boolean;

  prepare<P extends unknown[] = unknown[], R = unknown>(sql: string): PreparedStatement<P, R>;
  transaction<T>(fn: () => T): () => T;
  exec(sql: string): void;
  close(): void;
  pragma<T = unknown>(pragma: string): T;
  withAuditContext<T>(ctx: AuditContext, fn: () => T): T;
}

export async function openDatabase(opts: DatabaseOptions): Promise<Database> {
  const adapter = getPlatformAdapter();
  const resolvedPath = adapter.resolvePath(opts.path);
  const readOnly = opts.readOnly ?? false;

  await mkdir(path.dirname(resolvedPath), { recursive: true });

  if (!readOnly) {
    const fh = await fsOpen(resolvedPath, "a");
    await fh.close();
  }

  const lockfilePath = `${resolvedPath}.lock`;
  const release = await acquireLock(resolvedPath, {
    realpath: false,
    stale: 60_000,
    retries: { retries: 0 },
    lockfilePath,
  }).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOCKED") {
      throw new SingleWriterViolation(
        `another pi-via-discord instance is using this database (${resolvedPath})`,
        { cause: err },
      );
    }
    throw err;
  });

  let raw: RawDb;
  try {
    raw = new Sqlite(resolvedPath, {
      readonly: readOnly,
      fileMustExist: readOnly,
    });
  } catch (err) {
    await release();
    throw err;
  }

  try {
    raw.pragma(`busy_timeout = ${opts.busyTimeoutMs ?? 5000}`);
    // Windows: WAL 모드 + SHM(shared memory) 파일이 process 간에 제대로
    // 공유되지 않는 케이스가 있어. pi-via-discord는 bot + CLI(allow-guild)가
    // 같은 DB를 동시에 만지는 구조라 cross-process consistency가 필수.
    // DELETE 모드는 단순 file lock 기반이라 안전. WAL의 concurrent-read
    // 이점은 우리 write 볼륨에선 필요 없음. POSIX는 WAL 그대로 유지.
    const defaultJournal = process.platform === "win32" ? "delete" : "wal";
    raw.pragma(`journal_mode = ${opts.journalMode ?? defaultJournal}`);
    if ((opts.foreignKeys ?? true) === true) {
      raw.pragma("foreign_keys = ON");
    }
    raw.pragma("synchronous = NORMAL");
    raw.pragma(`wal_autocheckpoint = ${opts.walAutocheckpoint ?? 1000}`);
    raw.pragma("temp_store = MEMORY");
    // mmap_size: 같은 이유로 Windows에선 0. POSIX는 256MB.
    const mmapBytes = process.platform === "win32" ? 0 : (opts.mmapBytes ?? 268_435_456);
    raw.pragma(`mmap_size = ${mmapBytes}`);
    raw.pragma("cache_size = -8000");
  } catch (err) {
    raw.close();
    await release();
    throw err;
  }

  return new DatabaseImpl(raw, resolvedPath, release, readOnly, opts.logger ?? createNoopLogger());
}

class DatabaseImpl implements Database {
  readonly raw: RawDb;
  readonly path: string;
  readonly isReadOnly: boolean;
  readonly #release: () => Promise<void>;
  readonly #logger: Logger;
  #closed = false;

  constructor(
    raw: RawDb,
    dbPath: string,
    release: () => Promise<void>,
    isReadOnly: boolean,
    logger: Logger,
  ) {
    this.raw = raw;
    this.path = dbPath;
    this.isReadOnly = isReadOnly;
    this.#release = release;
    this.#logger = logger;
  }

  prepare<P extends unknown[] = unknown[], R = unknown>(sql: string): PreparedStatement<P, R> {
    return wrapStatement<P, R>(this.raw.prepare(sql) as RawStmt);
  }

  transaction<T>(fn: () => T): () => T {
    return this.raw.transaction(fn) as () => T;
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  pragma<T = unknown>(pragma: string): T {
    return this.raw.pragma(pragma) as T;
  }

  withAuditContext<T>(ctx: AuditContext, fn: () => T): T {
    return auditContext.run(ctx, fn);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      if (this.raw.open) this.raw.close();
    } finally {
      void this.#release().catch((err: unknown) => {
        this.#logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          "db lock release failed",
        );
      });
    }
  }
}

interface CallableStmt {
  run(...args: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...args: unknown[]): unknown;
  all(...args: unknown[]): unknown[];
  iterate(...args: unknown[]): IterableIterator<unknown>;
}

function wrapStatement<P extends unknown[], R>(stmt: RawStmt): PreparedStatement<P, R> {
  const callable = stmt as unknown as CallableStmt;
  return {
    run(...params: P) {
      return callable.run(...params);
    },
    get(...params: P) {
      return callable.get(...params) as R | undefined;
    },
    all(...params: P) {
      return callable.all(...params) as R[];
    },
    iterate(...params: P) {
      return callable.iterate(...params) as IterableIterator<R>;
    },
  };
}
