# 02 — Storage

이 문서는 SQLite 기반 persistence layer를 박는다. 모든 다른 spec이 이 인터페이스를 통해서만 DB에 접근한다.

## 1. 책임 범위

이 패키지는 다음을 한다.

- SQLite 파일 open/close, WAL 모드 셋업, single-writer lock.
- forward-only migration runner 구현.
- 모든 도메인 엔티티의 schema 정의와 DDL 관리.
- Repository 인터페이스 제공 (CRUD + 도메인 query).
- snowflake encoding/decoding helper.
- backup/restore CLI 명령의 storage 측 동작.
- settings 변경에 대한 audit 자동 기록 hook.

이 패키지는 다음을 하지 않는다.

- 비즈니스 정책 결정. Repository는 row 다루는 helper만, 정책은 도메인 spec.
- ORM-like query builder. raw SQL with prepared statements가 standard.
- migration 자동 생성. 사람이 SQL을 작성.
- 백업 트리거 자동화 (스케줄러). storage는 명령형 API만, 호출 주체는 호출자.

## 2. 인터페이스 정의

`packages/storage/src/index.ts`:

```typescript
export {
  openDatabase,
  type Database,
  type DatabaseOptions,
} from "./db.js";

export {
  runMigrations,
  type MigrationResult,
} from "./migrations.js";

export { type ProjectRepo, createProjectRepo } from "./repos/project.js";
export { type WorkspaceRepo, createWorkspaceRepo } from "./repos/workspace.js";
export { type JobRepo, createJobRepo } from "./repos/job.js";
export { type JobEventRepo, createJobEventRepo } from "./repos/job-event.js";
export { type ApprovalRepo, createApprovalRepo } from "./repos/approval.js";
export { type ApprovalGrantRepo, createApprovalGrantRepo } from "./repos/approval-grant.js";
export { type InboxRepo, createInboxRepo } from "./repos/inbox.js";
export { type OutboxRepo, createOutboxRepo } from "./repos/outbox.js";
export { type ArtifactRepo, createArtifactRepo } from "./repos/artifact.js";
export { type SettingsRepo, createSettingsRepo } from "./repos/settings.js";
export { type SettingsAuditRepo, createSettingsAuditRepo } from "./repos/settings-audit.js";

export { backup, restore, type BackupInfo } from "./backup.js";
export { pad19, compareSnowflake, isSnowflake } from "./snowflake.js";
```

### Database 핸들

```typescript
import type DatabaseConstructor from "better-sqlite3";
type RawDb = DatabaseConstructor.Database;

export interface DatabaseOptions {
  path: string;                            // absolute, resolved by PlatformAdapter
  readOnly?: boolean;
  busyTimeoutMs?: number;                  // default 5000
  walAutocheckpoint?: number;              // default 1000 pages
  journalMode?: "wal" | "delete";          // default wal
  foreignKeys?: boolean;                   // default true (MUST)
  enableSettingsAudit?: boolean;           // default true; SettingsRepo application-level audit 기록
  logger?: Logger;                         // from @pi-via-discord/observability
}

export interface Database {
  readonly raw: RawDb;                     // 비상시 직접 접근 가능 (지양)
  readonly path: string;
  readonly isReadOnly: boolean;

  prepare<P extends unknown[] = unknown[], R = unknown>(sql: string): PreparedStatement<P, R>;
  transaction<T>(fn: () => T): () => T;    // sync; better-sqlite3 transaction wrapper; 호출자는 db.transaction(fn)() 형태로 실행
  exec(sql: string): void;                 // multi-statement
  close(): void;
  pragma<T = unknown>(pragma: string): T;
  
  // 명시적 audit context (호출자가 source/actor를 박을 수 있게)
  withAuditContext<T>(ctx: AuditContext, fn: () => T): T;
}

export interface PreparedStatement<P extends unknown[], R> {
  run(...params: P): { changes: number; lastInsertRowid: number | bigint };
  get(...params: P): R | undefined;
  all(...params: P): R[];
  iterate(...params: P): IterableIterator<R>;
}

export interface AuditContext {
  source: "cli" | "discord_dm" | "discord_command" | "startup" | "system" | "test";
  actor: string | null;       // discord user id, 'cli:<host>:<user>', 'system', or null
}

export function openDatabase(opts: DatabaseOptions): Promise<Database>;
```

`openDatabase`는 async — file lock acquisition 때문. 내부는 better-sqlite3 sync API.

### Migration runner

```typescript
export interface MigrationResult {
  startVersion: number;
  endVersion: number;
  applied: AppliedMigration[];
  backupPath: string | null;       // null if no migration applied
}

export interface AppliedMigration {
  version: number;
  name: string;
  durationMs: number;
}

export function runMigrations(opts: {
  db: Database;
  migrationsDir: string;           // packages/storage/migrations
  backupBeforeApply?: boolean;     // default true
  expectMaxKnownVersion: number;   // 코드가 알고 있는 최신 version
}): Promise<MigrationResult>;
```

### Repository 패턴

모든 repository는 두 부분:

1. 인터페이스 (type)
2. factory 함수 (`createXxxRepo(db: Database): XxxRepo`)

예시 (`ProjectRepo`):

```typescript
export interface ProjectRow {
  id: string;
  guildId: string;
  channelId: string;
  name: string;
  type: "text" | "forum";
  repoPath: string;
  originUrl: string | null;
  canonicalRemote: string;
  mainBranch: string;
  runtimeMode: "windows-native" | "wsl" | "posix";
  status: "active" | "unbound" | "deleted";
  createdAt: string;               // ISO 8601
  updatedAt: string;
}

export interface ProjectRepo {
  insert(row: ProjectInsert): ProjectRow;
  getById(id: string): ProjectRow | null;
  getByChannel(guildId: string, channelId: string): ProjectRow | null;
  findByOriginUrl(originUrl: string): ProjectRow[];
  findByRepoPath(repoPath: string): ProjectRow | null;
  listActive(guildId?: string): ProjectRow[];
  updateRepoPath(id: string, newPath: string): void;
  markUnbound(id: string): void;
  markDeleted(id: string): void;
}

export interface ProjectInsert {
  id?: string;                     // optional; 미지정 시 ULID 생성
  guildId: string;
  channelId: string;
  name: string;
  type?: "text" | "forum";         // default 'text'
  repoPath: string;
  originUrl?: string | null;
  canonicalRemote?: string;        // default 'origin'
  mainBranch?: string;             // default 'main'
  runtimeMode?: ProjectRow["runtimeMode"];
}

export function createProjectRepo(db: Database): ProjectRepo;
```

다른 repository의 인터페이스 윤곽은 §4 알고리즘 절에서 schema와 함께 박는다.

## 3. 데이터 모델

### 3.1 PRAGMA

DB open 직후 적용:

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;        -- WAL mode에서 확정 default
PRAGMA wal_autocheckpoint = 1000;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 268435456;       -- 256MB; 작은 DB에는 무해
PRAGMA cache_size = -8000;          -- 8MB cache
```

설계서 §19.1과 일관.

### 3.2 전체 schema

migration 파일은 `packages/storage/migrations/0001_initial.sql` 부터. **단일 initial migration이 아래 전체 schema를 만든다**. 후속 migration은 schema 진화 시 추가.

중요: migration SQL 파일은 `schema_migrations`에 직접 INSERT하지 않는다. 적용 기록은 migration runner가 transaction 안에서 `db.exec(sql)` 직후 삽입한다. 이 규칙을 어기면 initial migration에서 중복 INSERT가 발생한다.

```sql
-- 0001_initial.sql

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE settings_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  source TEXT NOT NULL,
  actor TEXT,
  key TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT
);
CREATE INDEX idx_settings_audit_ts ON settings_audit(ts);
CREATE INDEX idx_settings_audit_key ON settings_audit(key);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'text',
  repo_path TEXT NOT NULL,
  origin_url TEXT,
  canonical_remote TEXT NOT NULL DEFAULT 'origin',
  main_branch TEXT NOT NULL DEFAULT 'main',
  runtime_mode TEXT NOT NULL DEFAULT 'windows-native',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(guild_id, channel_id),
  CHECK (type IN ('text', 'forum')),
  CHECK (status IN ('active', 'unbound', 'deleted')),
  CHECK (runtime_mode IN ('windows-native', 'wsl', 'posix'))
);
CREATE INDEX idx_projects_origin ON projects(origin_url) WHERE origin_url IS NOT NULL;
CREATE INDEX idx_projects_repo_path ON projects(repo_path);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  thread_name TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'creating',
  quarantine_reason TEXT,
  origin TEXT NOT NULL,
  ignored_message_count INTEGER NOT NULL DEFAULT 0,
  pi_session_id TEXT,
  baseline_commit TEXT,                  -- workspace 생성/adopt/reset 직후 기준점. job baseline과 별도.
  last_integrity_check_at TEXT,
  last_job_finished_at TEXT,
  external_changes INTEGER NOT NULL DEFAULT 0,
  external_changes_detected_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, thread_id),
  CHECK (status IN ('creating','active','failed_create','closed','quarantined','orphaned','ignored')),
  CHECK (origin IN ('task_start','adopt','re_adopt')),
  CHECK (external_changes IN (0,1)),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE NO ACTION
);
CREATE INDEX idx_workspaces_status ON workspaces(status);
CREATE INDEX idx_workspaces_thread ON workspaces(thread_id);
CREATE INDEX idx_workspaces_external_changes
  ON workspaces(project_id, external_changes)
  WHERE external_changes = 1;

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  discord_message_id TEXT,
  requested_by TEXT NOT NULL,
  command TEXT NOT NULL,
  prompt_summary TEXT,
  status TEXT NOT NULL,
  child_pid INTEGER,
  child_start_time TEXT,             -- bigint as string
  process_handle_json TEXT,          -- serialized PlatformAdapter ProcessHandle, includes WinSupervisorHandle on Windows
  cleanup_uncertain INTEGER NOT NULL DEFAULT 0,
  baseline_commit TEXT,
  started_at TEXT,
  finished_at TEXT,
  exit_code INTEGER,
  termination_reason TEXT,
  log_path TEXT NOT NULL,
  CHECK (status IN ('queued','running','waiting_approval','success','failed','cancelled','timed_out')),
  CHECK (cleanup_uncertain IN (0,1)),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE NO ACTION
);
CREATE INDEX idx_jobs_workspace_status ON jobs(workspace_id, status);
CREATE INDEX idx_jobs_running ON jobs(workspace_id) WHERE status IN ('queued','running','waiting_approval');

CREATE TABLE job_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE NO ACTION
);
CREATE INDEX idx_job_events_job_ts ON job_events(job_id, ts);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  workspace_id TEXT NOT NULL,
  action TEXT NOT NULL,
  risk TEXT NOT NULL,
  details TEXT,
  action_fingerprint TEXT NOT NULL,
  normalized_args_json TEXT NOT NULL,
  target_ref TEXT,
  nonce TEXT NOT NULL,
  discord_message_id TEXT,
  status TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  timeout_at TEXT NOT NULL,
  CHECK (status IN ('pending','approved','denied','expired','superseded')),
  CHECK (risk IN ('low','medium','high','critical')),
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE NO ACTION,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE NO ACTION
);
CREATE INDEX idx_approvals_pending ON approvals(status) WHERE status = 'pending';
CREATE UNIQUE INDEX idx_approvals_nonce ON approvals(nonce);
CREATE INDEX idx_approvals_fingerprint ON approvals(workspace_id, action_fingerprint);

CREATE TABLE approval_grants (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  action TEXT NOT NULL,
  scope TEXT NOT NULL,
  action_fingerprint TEXT,
  target_ref TEXT,
  granted_by TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_reason TEXT,
  CHECK (scope IN ('action_only','exact_args','target_ref')),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE NO ACTION
);
CREATE INDEX idx_approval_grants_active
  ON approval_grants(workspace_id, action)
  WHERE revoked_at IS NULL;
CREATE INDEX idx_approval_grants_fingerprint
  ON approval_grants(workspace_id, action_fingerprint)
  WHERE revoked_at IS NULL AND action_fingerprint IS NOT NULL;

CREATE TABLE inbox (
  discord_message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  workspace_id TEXT,
  author_id TEXT NOT NULL,
  content TEXT NOT NULL,
  lane TEXT NOT NULL,
  received_at TEXT NOT NULL,
  acked_at TEXT,
  batch_id TEXT,
  CHECK (lane IN ('control','read','mutate','ambiguous','ignored')),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE SET NULL
);
CREATE INDEX idx_inbox_unacked ON inbox(thread_id) WHERE acked_at IS NULL;
CREATE INDEX idx_inbox_thread_msg ON inbox(thread_id, discord_message_id);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref_id TEXT,
  discord_message_id TEXT,               -- send 성공 후 편집/감사/recovery용. send 전에는 NULL.
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  CHECK (kind IN ('approval','continuation','final','adopt_confirm','reminder','system_notice')),
  CHECK (status IN ('pending','sent','failed','cancelled'))
);
CREATE INDEX idx_outbox_pending ON outbox(status, created_at) WHERE status = 'pending';
CREATE INDEX idx_outbox_discord_message ON outbox(thread_id, discord_message_id)
  WHERE discord_message_id IS NOT NULL;

CREATE TABLE message_cursors (
  thread_id TEXT PRIMARY KEY,
  last_seen_snowflake TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  source TEXT NOT NULL,
  CHECK (source IN ('gateway','catchup','manual'))
);
CREATE INDEX idx_message_cursors_last_seen ON message_cursors(last_seen_at);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  job_id TEXT,
  type TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE NO ACTION,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE SET NULL
);
CREATE INDEX idx_artifacts_workspace ON artifacts(workspace_id);

-- schema_migrations row는 migration runner가 삽입한다.
-- migration SQL 파일은 schema_migrations에 직접 INSERT하지 않는다.
```

구현 규칙:

- `workspaces.baseline_commit`은 workspace lifecycle 기준점이다. worktree 생성/adopt/reset 직후 `wtResult.baselineCommit`으로 채운다. job 시작 시점 기준점은 계속 `jobs.baseline_commit`에 별도로 저장한다.
- `workspaces.external_changes`는 캐시성 flag다. mutate job 시작 전 integrity check에서 다시 검증해야 하며, 사용자 승인 후 진행하거나 reset/close로 해소되면 clear한다.
- `message_cursors`는 catch-up 기준점이다. `inbox`는 처리 대상 메시지 저장소이고, cursor는 “어디까지 보았는가” 저장소다. bot/empty/unauthorized처럼 inbox에 저장하지 않는 메시지도 cursor는 전진할 수 있다.
- `outbox.discord_message_id`는 발신 성공 이후에만 채운다. 이 컬럼이 있다고 해서 모든 in-progress ReplyState를 재구성해야 하는 것은 아니지만, restart 후 final notice/edit fallback/audit의 근거로 사용한다.

### 3.3 settings_audit 자동 기록

settings 변경을 sql trigger로 강제하는 대신 application-level wrapper를 쓴다. `Database.withAuditContext(ctx, fn)`로 호출자가 context 박고, `SettingsRepo`가 자동으로 audit row 삽입.

이유: trigger는 actor/source 정보를 받기 어렵다. trigger 안에서 `SELECT current_actor` 같은 비표준 함수가 필요. application-level wrapper가 깔끔.

```typescript
const settings = createSettingsRepo(db);
db.withAuditContext({ source: 'cli', actor: `cli:${os.hostname()}:${os.userInfo().username}` }, () => {
  settings.set('paired_owner_id', '12345');
  // 자동으로 settings_audit row 삽입됨 (source='cli', actor=..., key, old_value, new_value)
});
```

audit context가 비어 있으면 `source='system', actor=null`로 기본 처리.

token 같은 secret은 fingerprint만 audit에 저장. SettingsRepo가 key에 따라 redact:

```typescript
const SECRET_KEYS = new Set([
  // 직접 token 저장은 안 하지만 만약 들어오면 redact
]);

function redactValueForAudit(key: string, value: string | null): string | null {
  if (value === null) return null;
  if (SECRET_KEYS.has(key)) return `sha256:${sha256(value).slice(0, 16)}`;
  // application_id, owner_id, command_hash 등은 평문으로 audit
  return value;
}
```

(application은 token을 settings에 저장하지 않는다. env에서만 읽는다. 그래도 안전망 차원에서.)

## 4. 알고리즘

### 4.1 openDatabase

```typescript
async function openDatabase(opts: DatabaseOptions): Promise<Database> {
  const adapter = getPlatformAdapter();
  const resolvedPath = adapter.resolvePath(opts.path);
  
  // 1. parent dir 보장
  await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
  
  // 2. file lock (process-level)
  // proper-lockfile은 lock 대상 path가 존재한다고 가정하므로,
  // read-write open에서는 DB 파일을 먼저 touch한다. readOnly + file 없음은 명확히 실패.
  if (!(opts.readOnly ?? false)) {
    await fs.open(resolvedPath, "a").then((fh) => fh.close());
  }

  const lockfile = `${resolvedPath}.lock`;
  const release = await properLockfile.lock(resolvedPath, {
    realpath: false,
    stale: 60_000,
    retries: { retries: 0 },         // 즉시 실패 — 두 instance 동시 실행 금지
    lockfilePath: lockfile,
  }).catch((err) => {
    if (err.code === "ELOCKED") {
      throw new SingleWriterViolation(
        `another pi-via-discord instance is using this database (${resolvedPath})`,
      );
    }
    throw err;
  });
  
  // 3. better-sqlite3 open
  const raw = new SqliteDb(resolvedPath, {
    readonly: opts.readOnly ?? false,
    fileMustExist: opts.readOnly ?? false,
  });
  
  // 4. PRAGMA 적용
  raw.pragma(`busy_timeout = ${opts.busyTimeoutMs ?? 5000}`);
  raw.pragma(`journal_mode = ${opts.journalMode ?? "wal"}`);
  if ((opts.foreignKeys ?? true) === true) raw.pragma("foreign_keys = ON");
  raw.pragma("synchronous = NORMAL");
  raw.pragma(`wal_autocheckpoint = ${opts.walAutocheckpoint ?? 1000}`);
  raw.pragma("temp_store = MEMORY");
  raw.pragma("mmap_size = 268435456");
  
  // 5. Database wrapper 구성
  const db = createDatabaseWrapper(raw, resolvedPath, release, opts);
  
  return db;
}
```

`SingleWriterViolation`은 `BaseError` 상속 → process exit 1 + 명확한 에러 메시지.

### 4.2 Migration runner 알고리즘

```typescript
async function runMigrations(opts): Promise<MigrationResult> {
  const { db, migrationsDir, expectMaxKnownVersion } = opts;
  
  // 1. schema_migrations 테이블 존재 확인.
  // DB가 완전히 비어 있으면 bootstrap table만 먼저 만들 수 있다.
  // 단, migration SQL 자체도 같은 CREATE TABLE을 포함하므로 IF NOT EXISTS를 사용한다.
  const tableExists = db.prepare<[string], { name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
  ).get("schema_migrations");
  
  if (!tableExists) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
  }
  
  // 2. 현재 적용된 max version 조회
  const currentRow = db.prepare<[], { v: number | null }>(
    "SELECT MAX(version) AS v FROM schema_migrations",
  ).get();
  const currentVersion = currentRow?.v ?? 0;
  
  // 3. 다운그레이드 차단
  if (currentVersion > expectMaxKnownVersion) {
    throw new SchemaDowngradeError(
      `DB version ${currentVersion} is newer than max known ${expectMaxKnownVersion}. ` +
      `Upgrade pi-via-discord or restore from backup.`,
    );
  }
  
  if (currentVersion === expectMaxKnownVersion) {
    return { startVersion: currentVersion, endVersion: currentVersion, applied: [], backupPath: null };
  }
  
  // 4. backup
  let backupPath: string | null = null;
  if (opts.backupBeforeApply ?? true) {
    backupPath = await backup({ db, suffix: `pre-migration-v${currentVersion}` });
  }
  
  // 5. migration 파일 enumerate
  const files = (await fs.readdir(migrationsDir))
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .map((f) => {
      const match = /^(\d{4})_(.+)\.sql$/.exec(f)!;
      return { version: parseInt(match[1], 10), name: match[2], file: f };
    })
    .sort((a, b) => a.version - b.version);
  
  // 6. version 일관성 검증
  for (let i = 0; i < files.length; i++) {
    if (files[i].version !== i + 1) {
      throw new MigrationGapError(`Migration version gap: ${files[i].file}`);
    }
  }
  
  if (files.length !== expectMaxKnownVersion) {
    throw new MigrationCodeMismatch(
      `migrationsDir has ${files.length} files but expectMaxKnownVersion=${expectMaxKnownVersion}`,
    );
  }
  
  // 7. 누락분 순차 적용
  const applied: AppliedMigration[] = [];
  for (const m of files) {
    if (m.version <= currentVersion) continue;
    const sql = await fs.readFile(path.join(migrationsDir, m.file), "utf8");
    const start = Date.now();
    db.transaction(() => {
      db.exec(sql);
      db.prepare(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      ).run(m.version, m.name, new Date().toISOString());
    })();
    applied.push({ version: m.version, name: m.name, durationMs: Date.now() - start });
  }
  
  return {
    startVersion: currentVersion,
    endVersion: expectMaxKnownVersion,
    applied,
    backupPath,
  };
}
```

`expectMaxKnownVersion`은 `packages/storage/src/migrations-manifest.ts`에서 export — 코드 빌드 시점에 박힌 상수. 새 migration 추가 시 이 상수도 같이 증가.

Migration transaction 안에서는 외부 I/O를 금지한다. migration SQL 실행과 `schema_migrations` 기록만 수행한다.

### 4.3 Repository 구현 패턴

각 repo는 DB row를 반환하기 전에 zod schema로 snake_case row를 검증한 뒤 camelCase internal type으로 변환한다. 외부 패키지는 raw SQL row를 직접 받지 않는다.

각 repo는 다음 구조:

```typescript
export function createWorkspaceRepo(db: Database): WorkspaceRepo {
  // 1. prepared statement 캐싱 (instance per db)
  const stmtInsert = db.prepare(...);
  const stmtGetById = db.prepare(...);
  const stmtUpdateStatus = db.prepare(...);
  // ... 등
  
  return {
    insertCreating(input) {
      const id = input.id ?? ulid();
      const now = new Date().toISOString();
      try {
        stmtInsert.run(
          id, input.projectId, input.threadId, /* ... */,
          'creating', input.origin, 0, null,
          input.createdBy, now, now,
        );
      } catch (err: any) {
        if (err.code === "SQLITE_CONSTRAINT_FOREIGNKEY") {
          throw new ProjectNotFoundError(input.projectId);
        }
        if (err.code === "SQLITE_CONSTRAINT_UNIQUE") {
          return stmtGetByProjectThread.get(input.projectId, input.threadId)!;
        }
        throw err;
      }
      return stmtGetById.get(id)!;
    },
    
    transitionToActive(id) {
      const r = stmtUpdateStatus.run('active', new Date().toISOString(), id, 'creating');
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(`workspace ${id} not in creating state`);
      }
    },
    
    transitionToFailedCreate(id, reason) {
      const r = stmtUpdateStatusWithReason.run('failed_create', reason, new Date().toISOString(), id, 'creating');
      if (r.changes === 0) {
        throw new InvalidStateTransitionError(`workspace ${id} not in creating state`);
      }
    },
    
    // ...
  };
}
```

상태 전이는 `UPDATE ... WHERE status = '<expected_from>'` 패턴으로 검증. `changes === 0`이면 상태 불일치 — 호출자 책임으로 escalate.

### 4.4 Snowflake helper

`packages/storage/src/snowflake.ts`:

```typescript
const SNOWFLAKE_DIGITS = 19;

export function pad19(id: string): string {
  if (!/^\d+$/.test(id)) {
    throw new InvalidSnowflake(`not a numeric snowflake: ${id}`);
  }
  if (id.length > SNOWFLAKE_DIGITS) {
    throw new InvalidSnowflake(`snowflake exceeds ${SNOWFLAKE_DIGITS} digits: ${id}`);
  }
  return id.padStart(SNOWFLAKE_DIGITS, "0");
}

export function compareSnowflake(a: string, b: string): number {
  const pa = pad19(a);
  const pb = pad19(b);
  return pa < pb ? -1 : pa > pb ? 1 : 0;
}

export function isSnowflake(id: string): boolean {
  return /^\d{1,19}$/.test(id);
}

export class InvalidSnowflake extends BaseError {}
```

저장 시 항상 `pad19()`. 비교는 `compareSnowflake` 또는 SQL `<`/`>`/`MAX` (이미 zero-padded 19자라 lexicographic 비교 정상).

### 4.5 Audit context와 SettingsRepo

```typescript
const auditContext = new AsyncLocalStorage<AuditContext>();

class DatabaseWrapper implements Database {
  withAuditContext<T>(ctx: AuditContext, fn: () => T): T {
    return auditContext.run(ctx, fn);
  }
  // ...
}

// SettingsRepo 안에서:
export function createSettingsRepo(db: Database): SettingsRepo {
  const stmtGet = db.prepare<[string], { value: string }>("SELECT value FROM settings WHERE key = ?");
  const stmtUpsert = db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const stmtAuditInsert = db.prepare(`
    INSERT INTO settings_audit (ts, source, actor, key, old_value, new_value)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  
  return {
    get(key) { return stmtGet.get(key)?.value ?? null; },
    
    set(key, value) {
      const now = new Date().toISOString();
      const prev = this.get(key);
      const ctx = auditContext.getStore() ?? { source: "system", actor: null };
      
      db.transaction(() => {
        stmtUpsert.run(key, value, now);
        stmtAuditInsert.run(
          now,
          ctx.source,
          ctx.actor,
          key,
          redactValueForAudit(key, prev),
          redactValueForAudit(key, value),
        );
      })();
    },
    
    // ...
  };
}
```

`AsyncLocalStorage`는 async stack에서도 context 전파. 모든 settings 변경이 자동으로 audit.

### 4.6 Backup / Restore

`packages/storage/src/backup.ts`:

```typescript
export interface BackupInfo {
  path: string;
  bytes: number;
  version: number;
  createdAt: string;
}

export async function backup(opts: { db: Database; suffix?: string; dir?: string }): Promise<BackupInfo> {
  const dir = opts.dir ?? path.join(path.dirname(opts.db.path), "backups");
  await fs.mkdir(dir, { recursive: true });
  
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = opts.suffix ? `.${opts.suffix}` : "";
  const target = path.join(dir, `pi-via-discord.${ts}${suffix}.sqlite.bak`);
  
  // better-sqlite3 backup API
  await opts.db.raw.backup(target);
  
  const stat = await fs.stat(target);
  const version = opts.db.prepare<[], { v: number | null }>("SELECT MAX(version) AS v FROM schema_migrations").get()?.v ?? 0;
  
  return {
    path: target,
    bytes: stat.size,
    version,
    createdAt: new Date().toISOString(),
  };
}

export async function restore(opts: { backupPath: string; targetDbPath: string }): Promise<void> {
  // restore는 parent process가 종료된 상태에서만 호출한다.
  // single-writer lock 충돌 시 항상 거절한다. force restore는 제공하지 않는다.
  const adapter = getPlatformAdapter();
  const target = adapter.resolvePath(opts.targetDbPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  // proper-lockfile은 lock 대상 path가 존재해야 하므로 target을 touch한다.
  // 곧 rename/copy될 파일이며, 기존 DB가 없던 경우에는 빈 파일이 pre-restore backup이 된다.
  await fs.open(target, "a").then((fh) => fh.close());
  
  // lock 시도
  const lockfile = `${target}.lock`;
  try {
    const release = await properLockfile.lock(target, {
      realpath: false,
      stale: 60_000,
      retries: { retries: 0 },
      lockfilePath: lockfile,
    });
    
    try {
      // 기존 DB가 있으면 .pre-restore.bak 으로 이동
      try {
        await fs.access(target);
        const preRestore = `${target}.pre-restore.${Date.now()}.bak`;
        await fs.rename(target, preRestore);
      } catch { /* doesn't exist; fine */ }
      
      // backup 파일을 target으로 복사
      await fs.copyFile(opts.backupPath, target);
      // WAL/SHM 잔재 제거
      await fs.rm(`${target}-wal`, { force: true });
      await fs.rm(`${target}-shm`, { force: true });
    } finally {
      await release();
    }
  } catch (err: any) {
    if (err.code === "ELOCKED") {
      // restore는 사용자 데이터와 DB 무결성에 직접 영향을 주므로
      // lock 파일 강제 제거로 우회하지 않는다. stale lock 판단은 proper-lockfile의 stale 옵션에 맡긴다.
      throw new RestoreLockError(
        `target DB is in use; stop pi-via-discord first before restore`,
      );
    }
    throw err;
  }
}
```

CLI 명령은 `@pi-via-discord/cli`가 호출 (`pi-via-discord backup`, `pi-via-discord restore --from <path>`).

## 5. 외부 의존성

- `better-sqlite3@^11.5` — sync SQLite.
- `proper-lockfile@^4` — file lock.
- `ulid@^2` — ID 생성.
- `zod@^3` — 외부 입력(예: migration 파일 이름) validation.
- `@types/better-sqlite3@^7.6` — types.
- 내부: `@pi-via-discord/types`, `@pi-via-discord/platform`, `@pi-via-discord/observability`.

native build 필요 (better-sqlite3). npm install 시 prebuilt binary가 대부분 OS+Node 조합에서 제공됨. 만약 prebuilt 미스이면 node-gyp + Python + 빌드 toolchain 필요 — README의 setup 절에 명시.

## 6. 에러 처리

```typescript
export class StorageError extends BaseError {}
export class SingleWriterViolation extends StorageError {}
export class SchemaDowngradeError extends StorageError {}
export class MigrationGapError extends StorageError {}
export class MigrationCodeMismatch extends StorageError {}
export class InvalidStateTransitionError extends StorageError {}
export class InvalidSnowflake extends StorageError {}
export class RestoreLockError extends StorageError {}
export class ProjectNotFoundError extends StorageError {}
// ...
```

처리 정책:

- `SingleWriterViolation`: 시작 시 exit 1 + 사용자 메시지.
- `SchemaDowngradeError`: 시작 시 exit 1 + 사용자 메시지 (downgrade는 자동 처리 안 함, 설계서 §19.3).
- `MigrationGap/CodeMismatch`: build 시 발견되어야 정상. runtime 발견은 `InvariantViolation` 격상.
- `InvalidStateTransitionError`: 도메인 호출자가 처리. log + retry 또는 escalate.
- `InvalidSnowflake`: 외부 입력의 sanity check 단계에서 거절. 도메인까지 도달하면 invariant 위반.
- 일반 `SqliteError` (e.g. `SQLITE_BUSY`): better-sqlite3가 `busy_timeout`까지 자동 대기. timeout 초과 시 `StorageError` wrap 후 호출자 retry 책임.

## 7. 동시성 정책

### 7.1 Single-writer model

설계서 §19.2와 동일. 한 parent process만 DB를 연다. file lock으로 강제.

내부적으로 parent 안의 여러 logical worker가 같은 Database 인스턴스를 공유. better-sqlite3의 sync API + single Node thread 모델로 자연스럽게 직렬화.

```
┌─ parent process (single-writer holder) ──────────────┐
│                                                       │
│   ┌─ Database (better-sqlite3) ─────────────────┐    │
│   │  sync API; all calls run on Node main thread│    │
│   └──────────────────────────────────────────────┘    │
│           ▲             ▲             ▲              │
│  ┌────────┴────┐ ┌──────┴─────┐ ┌─────┴────────┐    │
│  │ inbox proc  │ │ job worker │ │ outbox sender│    │
│  └─────────────┘ └────────────┘ └──────────────┘    │
│                                                       │
└───────────────────────────────────────────────────────┘
```

### 7.2 Transaction boundary

- 짧은 multi-statement는 `db.transaction(() => {...})()`.
- transaction 안에서 외부 I/O 호출 금지 (better-sqlite3 sync API라 외부 I/O 부르면 lock 길어짐).
- 외부 I/O가 필요한 작업은 transaction 밖에서 수행 후 짧은 transaction으로 commit.
- approval 처리, workspace creation 등은 외부 side-effect가 있어 transaction은 row 단위로만.

### 7.3 Workspace creating row가 lock 역할

설계서 §10.4 그대로 구현. `INSERT ... ON CONFLICT(thread_id) DO NOTHING`이 단 1번 성공. 그 row를 INSERT한 worker가 git side-effect 수행, 다른 worker는 즉시 backoff.

```typescript
function tryAcquireWorkspaceCreatingLock(threadId, ...): WorkspaceRow | null {
  const result = stmtInsertOnConflictDoNothing.run(
    id, projectId, threadId, /* ... */,
  );
  if (result.changes === 0) {
    // 이미 다른 worker가 INSERT 함
    return null;
  }
  return stmtGetByThread.get(threadId);
}
```

## 8. 테스트 전략

### Unit

- `pad19`, `compareSnowflake`, `isSnowflake`의 경계 케이스.
- Migration runner의 downgrade 거절, gap 검증, idempotent re-run.
- AuditContext의 AsyncLocalStorage 전파.
- 각 Repo의 insert/get/update/delete + constraint 위반 케이스.

### Integration

- 실제 SQLite 파일을 temp dir에 만들어 전체 schema 적용 후 시나리오 테스트.
- single-writer lock: 같은 파일 path로 두 번 `openDatabase` → 두 번째 실패.
- backup → restore → schema 일관성 검증.
- AsyncLocalStorage가 promise chain을 가로질러 audit context 유지.

### Fixtures

- `@pi-via-discord/test-utils`가 `makeTestDb()` helper 제공. temp dir에 fresh DB 생성 + migration 적용까지.

```typescript
import { makeTestDb } from "@pi-via-discord/test-utils";

test("workspace creating lock", async () => {
  const { db, cleanup } = await makeTestDb();
  // ... test
  await cleanup();
});
```

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- Repository factory 함수의 내부 helper 분리.
- prepared statement 캐싱 전략 (instance-per-db vs LRU).
- audit row redaction helper의 내부 모듈 분리. Redaction hash format은 `sha256:<first16hex>`로 고정한다.
- backup 파일명 형식 (timestamp 포함만 보장).
- migration 파일의 sql 작성 스타일.
- Repository 인터페이스의 메서드 이름 (전체 schema 의미가 보존되면).

### 설계 변경 필수

- schema 변경 (FK, UNIQUE, CHECK 완화 또는 제거).
- migration의 forward-only 정책 변경.
- single-writer lock 우회.
- audit 자동 기록 우회.
- snowflake encoding 변경.
- restore에 force 우회 옵션 추가 또는 lock 파일 강제 제거 정책 추가.
- `ON DELETE CASCADE` 추가 (설계서 정책에 어긋남 — 감사 추적 보존).
- 새 컬럼 추가 시 NOT NULL + DEFAULT 없는 경우 (기존 row가 NULL이 되어 가설 깨짐).

## 10. 설계서 cross-ref

- 설계서 §19 (Storage 모델) 전체: 본 spec.
- 설계서 §10.4 (Adopt idempotency): §4.3 (creating row가 lock).
- 설계서 §18.4 (action fingerprint): §3.2 approvals schema.
- 설계서 §22.5 (DB backup/restore): §4.6.
- 설계서 §19.3 (다운그레이드 차단): §4.2.
- 설계서 §19.14 (settings_audit): §3.3, §4.5.

## 11. 변경 영향

이 문서가 변경되면:

- schema 변경: 모든 도메인 spec (§03~§10)이 영향. cross-ref 갱신 필수.
- Repository 인터페이스 변경: 호출자 spec과 같이 갱신.
- Migration 정책 변경: 99 ADR-020, 설계서 §19.3.
- Backup/restore 정책 변경: 설계서 §22.5, spec §14 recovery.
- Lock 정책 변경: 설계서 §19.2, spec §14, ADR-019.
