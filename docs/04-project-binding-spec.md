# 04 — Project Binding

이 문서는 Discord channel과 git repository 간의 binding 명세다. 설계서 §9 전체와 §10.11 (forum channel)을 커버한다.

## 1. 책임 범위

이 패키지는 다음을 한다.

- `/project bind`, `unbind`, `move`, `list`, `status` slash command의 storage 측 처리.
- cwd의 git repository 자동 detect (origin URL, repo root, main branch).
- cwd → project 자동 매칭 (repo_path 또는 origin_url 기준).
- Repository path 변경 추적 (사용자가 clone을 옮긴 경우 자동 갱신).
- Project 충돌 검사 (같은 channel 중복 bind, 같은 origin 다른 channel bind).
- Forum channel과 일반 text channel 구분.
- Canonical remote 정책 (origin 외 다른 remote 사용 지원).
- Submodule과 monorepo의 root 결정 helper.

이 패키지는 다음을 하지 않는다.

- Workspace(thread) 생성 또는 관리 (§05 책임).
- Worktree 생성 자체 (§11 책임).
- Discord slash command 등록 (§10 책임). 본 spec은 *handler* 시그니처만 정의.
- Git 명령의 실제 실행 (§11 책임). 본 spec은 repo detection/status를 **GitService 인터페이스로 위임**하며, `execa`를 직접 호출하지 않는다.

## 2. 인터페이스 정의

`packages/core/src/project/index.ts`:

```typescript
export {
  type ProjectService,
  createProjectService,
} from "./service.js";

export {
  type BindRequest,
  type BindResult,
  type UnbindResult,
  type MoveResult,
  type ProjectStatusReport,
  type CwdMatchResult,
  type RepoDetectionResult,
} from "./types.js";

export {
  ProjectError,
  ProjectAlreadyBoundError,
  OriginAlreadyBoundError,
  RepoPathInvalidError,
  RepoPathTraversalError,
  RemoteNotFoundError,
  NotAGitRepositoryError,
  ProjectNotFoundError,
  ChannelTypeMismatchError,
} from "./errors.js";
```

### ProjectService

```typescript
export interface ProjectService {
  // ── bind / unbind / move ────────────────────────────────
  
  bind(req: BindRequest, context: AuditContext): Promise<BindResult>;
  unbind(channelId: string, guildId: string, context: AuditContext): Promise<UnbindResult>;
  move(opts: { fromChannelId: string; toChannelId: string; toChannelName: string; toChannelType: "text" | "forum"; guildId: string; force?: boolean }, context: AuditContext): Promise<MoveResult>;
  
  // ── query ──────────────────────────────────────────────
  
  list(opts?: { guildId?: string; includeUnbound?: boolean }): ProjectRow[];
  getByChannel(guildId: string, channelId: string): ProjectRow | null;
  getById(id: string): ProjectRow | null;
  status(channelId: string, guildId: string): Promise<ProjectStatusReport | null>;
  
  // ── auto matching ──────────────────────────────────────
  
  matchCwd(cwdAbs: string): Promise<CwdMatchResult>;
  applyMatch(match: CwdMatchResult, context: AuditContext): void;
  
  // ── repo detection ─────────────────────────────────────
  
  detectRepo(path: string): Promise<RepoDetectionResult>;
}

export interface BindRequest {
  guildId: string;
  channelId: string;
  channelName: string;
  channelType: "text" | "forum";
  repoPath: string;                      // 사용자 제공 또는 cwd
  name?: string;                          // 표시 이름; 미지정 시 repo의 디렉토리명
  canonicalRemote?: string;               // 기본 'origin'
  mainBranch?: string;                    // 미지정 시 detectRepo 결과
  runtimeMode?: "windows-native" | "wsl" | "posix";
  /** 같은 origin이 다른 channel에 이미 bound 되었을 때 bind 대신 기존 project를 새 channel로 이동할지. */
  moveExistingProjectId?: string;
  /** repo 검증 skip (test에서만). */
  skipRepoValidation?: boolean;
}

export type BindResult =
  | { ok: true; project: ProjectRow; warnings: BindWarning[] }
  | { ok: false; reason: BindFailReason; details: Record<string, unknown> };

export type BindFailReason =
  | "channel_already_bound"
  | "origin_already_bound"
  | "repo_not_found"
  | "not_a_git_repo"
  | "remote_not_found"
  | "path_traversal"
  | "channel_type_mismatch"
  | "missing_branch";

export interface BindWarning {
  code: string;       // e.g. "no_origin", "submodule_root_used", "main_branch_inferred"
  message: string;
}

export interface UnbindResult {
  ok: true;
  removedProject: ProjectRow;
  preservedWorkspaces: number;
} | {
  ok: false;
  reason: "not_bound";
};

export interface MoveResult {
  ok: true;
  fromChannel: string;
  toChannel: string;
  preservedWorkspaces: number;
} | {
  ok: false;
  reason: "source_not_bound" | "target_already_bound" | "different_guild";
};

export interface ProjectStatusReport {
  project: ProjectRow;
  workspaceCount: { active: number; quarantined: number; closed: number; failed_create: number };
  lastActivity: string | null;          // ISO timestamp of last job
  repoStatus: {
    exists: boolean;
    isGitRepo: boolean;
    currentBranch: string | null;
    aheadBehind: { ahead: number; behind: number } | null;
    dirty: boolean | null;              // null if not checked
    checked: boolean;
    unavailableReason: string | null;
  };
  remote: {
    canonical: string;
    url: string | null;
    matchesStored: boolean;
  };
}

export interface CwdMatchResult {
  kind: "exact_path" | "origin_url" | "no_match";
  project?: ProjectRow;
  oldPath?: string;                     // origin_url 매칭 시 (path 변경 감지)
  newPath?: string;
  conflict?: ProjectRow[];               // origin 매칭에서 1개 초과 발견 시
}

export interface RepoDetectionResult {
  isRepo: boolean;
  repoRoot: string | null;               // git rev-parse --show-toplevel
  originUrl: string | null;
  remotes: Array<{ name: string; url: string; fetchUrl: string; pushUrl: string }>;
  mainBranchCandidate: string;          // HEAD, default, main, master 우선순위
  isSubmodule: boolean;                  // .git이 file (gitdir reference)
  isBareRepo: boolean;
}

export function createProjectService(opts: {
  db: Database;
  config: Config;
  platform: PlatformAdapter;
  git: GitService;                       // §11
  logger: Logger;
}): ProjectService;
```


### 2.1 Storage repository expectations

본 spec은 §02 `ProjectRepo`에 다음 메서드가 존재한다고 가정한다. §02와 이름이 다르면 이 문서가 아니라 §02를 먼저 맞춘다.

```typescript
interface ProjectRepo {
  insert(input: ProjectInsert): ProjectRow;
  getById(id: string): ProjectRow | null;
  getByChannel(guildId: string, channelId: string): ProjectRow | null;
  findByOriginUrl(originUrl: string): ProjectRow[];
  findByRepoPath(repoPath: string): ProjectRow | null;
  list(opts: { guildId?: string; statuses: ProjectStatus[] }): ProjectRow[];
  reactivate(id: string, patch: ProjectReactivatePatch): void;
  updateRepoPath(id: string, newPath: string): void;
  updateChannelAndType(id: string, patch: { guildId: string; channelId: string; type: "text" | "forum"; name?: string }): void;
  markUnbound(id: string): void;
  markDeleted(id: string): void;
}
```

## 3. 데이터 모델

`projects` 테이블 (§02 §3.2)을 직접 사용. 본 spec은 read/write 정책을 박는다.

```sql
projects
  id (TEXT PK)
  guild_id (TEXT)
  channel_id (TEXT)
  name (TEXT)
  type (TEXT: 'text' | 'forum')
  repo_path (TEXT)
  origin_url (TEXT NULL)
  canonical_remote (TEXT DEFAULT 'origin')
  main_branch (TEXT DEFAULT 'main')
  runtime_mode (TEXT)
  status (TEXT: 'active' | 'unbound' | 'deleted')
  created_at, updated_at
  UNIQUE(guild_id, channel_id)
```

### 3.1 status 의미

- `active`: 정상 사용 중.
- `unbound`: 사용자가 `/project unbind` 호출. 새 message 처리 안 함. workspaces row는 보존 (감사용). channel/guild가 같은 새 bind 시도 시 같은 row를 재사용 (status='active'로 전이).
- `deleted`: hard delete 대신 soft delete. 현재 구현 사용 안 함 (forward-compat).

#### unbound → active 재사용 정책

같은 (guild_id, channel_id)에 대해 후속 bind:

- 기존 row가 `unbound` 상태라면 그 row를 update해서 `active`로 전이한다.
- 기존 row가 `active` 상태라면 `channel_already_bound` 거절 (먼저 unbind 필요).
- 기존 row가 `deleted` 상태라면 fail-closed로 거절한다. `deleted`는 감사 보존용 terminal state이며 동일 `(guild_id, channel_id)` 재사용을 허용하지 않는다. 재사용이 필요하면 운영자가 `pi-via-discord admin project purge <projectId>`를 로컬 CLI에서 실행해 감사 export를 만든 뒤 hard-delete한다.

### 3.2 repo_path 정규화

저장 시 PlatformAdapter의 `normalizeRepoPath()`를 거친 결과만 저장. 비교/매칭도 이 정규화 후 비교.

### 3.3 origin_url 형식

`git remote get-url <canonical_remote>` 결과 그대로. 다음 형식 모두 가능:

- HTTPS: `https://github.com/user/repo.git`
- SSH: `git@github.com:user/repo.git`
- SSH explicit: `ssh://git@github.com/user/repo.git`
- Local: `/path/to/repo.git` 또는 `file:///path/to/repo.git`

매칭 시는 정규화 후 비교 — `normalizeOriginUrl()`.

```typescript
function normalizeOriginUrl(raw: string): string {
  let s = raw.trim();
  // 1) trailing .git 제거
  s = s.replace(/\.git$/i, "");
  // 2) trailing slash 제거
  s = s.replace(/\/+$/, "");
  // 3) SSH alias 통일: git@host:user/repo → ssh://git@host/user/repo
  const sshMatch = /^([^@:]+@)([^:/]+):(.+)$/.exec(s);
  if (sshMatch) {
    s = `ssh://${sshMatch[1]}${sshMatch[2]}/${sshMatch[3]}`;
  }
  // 4) Case: HTTPS와 SSH는 다른 protocol이지만 동일 repo. 우리는 protocol 보존 (사용자가 의도)
  // 5) lowercase host (github.com vs GitHub.com)
  const protoMatch = /^([a-z]+:\/\/)([^/]+)(\/.*)$/i.exec(s);
  if (protoMatch) {
    s = protoMatch[1] + protoMatch[2].toLowerCase() + protoMatch[3];
  }
  return s;
}
```

같은 repo의 HTTPS / SSH 변형은 서로 다른 origin_url로 저장된다. 같은 repo로 인식되려면 `canonical_remote`를 사용자가 명시해야 한다 (또는 매칭 시 별도 정규화).

저장되는 `origin_url`은 항상 `normalizeOriginUrl(remote.fetchUrl)` 결과다. raw remote URL은 status report에서만 보여준다.

## 4. 알고리즘

### 4.1 bind 절차

```
1. Channel type 검증:
   - bound channel이 text 또는 forum이어야 함.
   - announcement, voice, stage 등은 거절.
2. 입력 검증:
   - guild_id, channel_id가 snowflake format.
   - repo_path가 path traversal 패턴 없는지.
3. 기존 binding 확인:
   - getByChannel(guild_id, channel_id) → 
       'active'면 거절 (channel_already_bound).
       'unbound'면 update path.
       null이면 새 insert.
4. Repo detection:
   - detectRepo(repo_path) 호출.
   - isRepo === false → 거절 (not_a_git_repo).
   - canonical_remote가 remotes에 없으면 거절 (remote_not_found).
5. Origin 충돌 검사:
   - origin_url이 있으면 같은 origin이 다른 active project에 bound인지.
   - 충돌 → 기본 거절.
   - `moveExistingProjectId`가 충돌 project id와 일치하면 새 project를 만들지 않고 기존 project row를 현재 channel로 이동.
6. main_branch 결정:
   - 사용자 명시 우선.
   - 미명시면 detectRepo 결과의 mainBranchCandidate.
7. Project name 결정:
   - 사용자 명시 우선.
   - 미명시면 channel_name 또는 path.basename(repo_path).
8. INSERT 또는 UPDATE:
   - 새 row면 INSERT with status='active'.
   - 기존 unbound row면 UPDATE status='active' + 모든 필드 갱신.
9. Audit 자동.
10. Warning 누적:
    - origin_url이 null → "no_origin"
    - mainBranch가 detect되어 명시값 아님 → "main_branch_inferred"
    - submodule → "submodule_root_used"
    - canonical_remote가 origin이 아님 → "non_origin_remote"
11. 반환.
```

#### 의사코드

```typescript
async bind(req, context): Promise<BindResult> {
  // 1) Channel type
  if (req.channelType !== "text" && req.channelType !== "forum") {
    return { ok: false, reason: "channel_type_mismatch", details: { type: req.channelType } };
  }
  
  // 2) Input validation
  if (!isSnowflake(req.guildId) || !isSnowflake(req.channelId)) {
    return { ok: false, reason: "channel_type_mismatch", details: { kind: "invalid_id" } };
  }
  if (this.detectPathTraversalInput(req.repoPath)) {
    return { ok: false, reason: "path_traversal", details: { input: req.repoPath } };
  }
  const repoPath = this.platform.normalizeRepoPath(req.repoPath);
  if (this.detectUnsafeNormalizedPath(repoPath)) {
    return { ok: false, reason: "path_traversal", details: { input: req.repoPath, normalized: repoPath } };
  }
  
  // 3) Existing binding
  const existing = this.projects.getByChannel(req.guildId, req.channelId);
  if (existing && existing.status === "active") {
    return { ok: false, reason: "channel_already_bound", details: { existingId: existing.id, name: existing.name } };
  }
  
  // 4) Repo detection
  const detected = req.skipRepoValidation
    ? this.makeFakeDetection(repoPath)
    : await this.detectRepo(repoPath);
  if (!detected.isRepo) {
    return { ok: false, reason: "not_a_git_repo", details: { path: repoPath } };
  }
  const canonicalRemoteName = req.canonicalRemote ?? "origin";
  const remote = detected.remotes.find((r) => r.name === canonicalRemoteName);
  if (!remote) {
    return { ok: false, reason: "remote_not_found", details: { tried: canonicalRemoteName, available: detected.remotes.map((r) => r.name) } };
  }
  
  // 5) Origin conflict
  const normOrigin = normalizeOriginUrl(remote.url);
  const others = this.projects.findByOriginUrl(normOrigin).filter((p) => p.status === "active" && p.id !== existing?.id);
  if (others.length > 0) {
    const requestedMove = req.moveExistingProjectId
      ? others.find((p) => p.id === req.moveExistingProjectId)
      : null;

    if (!requestedMove) {
      return {
        ok: false,
        reason: "origin_already_bound",
        details: { conflictingProjects: others.map((p) => ({ id: p.id, channelId: p.channelId, name: p.name })) },
      };
    }

    // /project bind --move semantics: 기존 project row를 현재 channel로 이동한다.
    // 같은 origin의 active project를 중복 생성하지 않는다.
    this.db.transaction(() => {
      this.db.withAuditContext(context, () => {
        this.projects.updateChannelAndType(requestedMove.id, {
          guildId: req.guildId,
          channelId: req.channelId,
          type: req.channelType,
          name: req.name ?? requestedMove.name,
        });
        this.projects.updateRepoPath(requestedMove.id, detected.repoRoot ?? repoPath);
      });
    })();

    const moved = this.projects.getById(requestedMove.id)!;
    return {
      ok: true,
      project: moved,
      warnings: [{ code: "origin_moved", message: "Existing project binding moved to this channel. Existing Discord threads remain in the old channel." }],
    };
  }
  
  // 6) main_branch
  const mainBranch = req.mainBranch ?? detected.mainBranchCandidate;
  if (!mainBranch) {
    return { ok: false, reason: "missing_branch", details: {} };
  }
  
  // 7) name
  const name = req.name ?? path.basename(repoPath) ?? "project";
  
  // 8) INSERT or UPDATE
  let project: ProjectRow;
  this.db.transaction(() => {
    this.db.withAuditContext(context, () => {
      if (existing && existing.status === "unbound") {
        this.projects.reactivate(existing.id, {
          name,
          type: req.channelType,
          repoPath: detected.repoRoot ?? repoPath,
          originUrl: normOrigin,
          canonicalRemote: canonicalRemoteName,
          mainBranch,
          runtimeMode: req.runtimeMode ?? this.config.platform.mode,
        });
        project = this.projects.getById(existing.id)!;
      } else {
        project = this.projects.insert({
          guildId: req.guildId,
          channelId: req.channelId,
          name,
          type: req.channelType,
          repoPath: detected.repoRoot ?? repoPath,
          originUrl: normOrigin,
          canonicalRemote: canonicalRemoteName,
          mainBranch,
          runtimeMode: req.runtimeMode ?? this.config.platform.mode,
        });
      }
    });
  })();
  
  // 9) Warnings
  const warnings: BindWarning[] = [];
  if (!remote.url) warnings.push({ code: "no_origin", message: "Repository has no canonical remote URL. Auto-matching by repo_path only." });
  if (!req.mainBranch) warnings.push({ code: "main_branch_inferred", message: `Detected main branch: ${mainBranch}` });
  if (detected.isSubmodule) warnings.push({ code: "submodule_used", message: "Path appears to be inside a submodule. Using submodule root." });
  if (canonicalRemoteName !== "origin") warnings.push({ code: "non_origin_remote", message: `Using non-default remote: ${canonicalRemoteName}` });
  return { ok: true, project: project!, warnings };
}
```

### 4.2 unbind

```typescript
async unbind(channelId, guildId, context): Promise<UnbindResult> {
  const existing = this.projects.getByChannel(guildId, channelId);
  if (!existing || existing.status !== "active") {
    return { ok: false, reason: "not_bound" };
  }
  
  const workspaceCount = this.workspaces.countByProjectId(existing.id);
  
  this.db.transaction(() => {
    this.db.withAuditContext(context, () => {
      this.projects.markUnbound(existing.id);
    });
  })();
  
  this.logger.info({ projectId: existing.id, preservedWorkspaces: workspaceCount }, "project unbound");
  
  return { ok: true, removedProject: { ...existing, status: "unbound" }, preservedWorkspaces: workspaceCount };
}
```

**Workspace 처리**: unbind 후 workspaces row는 보존. 단:

- 진행 중 job은 graceful cancel 시도 (lane runtime이 unbind event 수신 후 결정).
- 새 thread message는 무시 (authorize 단계에서 project lookup 실패).
- 사용자가 thread에서 메시지 보내면 안내 메시지 (§06): "이 channel의 binding이 해제되었다. 기존 작업을 정리하려면 `/task close <id>`."

### 4.3 move

같은 repo의 binding을 다른 channel로 옮긴다. Project row의 channel surface만 변경되며, 기존 Discord thread 자체는 Discord API 제약상 새 channel로 이동하지 않는다.

```typescript
async move(opts, context): Promise<MoveResult> {
  const src = this.projects.getByChannel(opts.guildId, opts.fromChannelId);
  if (!src || src.status !== "active") return { ok: false, reason: "source_not_bound" };
  
  if (opts.toChannelType !== "text" && opts.toChannelType !== "forum") {
    return { ok: false, reason: "target_already_bound" };
  }

  const tgt = this.projects.getByChannel(opts.guildId, opts.toChannelId);
  if (tgt && tgt.status === "active") {
    if (!opts.force) return { ok: false, reason: "target_already_bound" };
    // force=true면 target을 unbound로 바꾼 뒤 이동한다. 두 update는 아래 transaction에서 함께 수행한다.
  }
  
  // workspaces의 thread_id는 channel_id에 종속(= forum post는 별도 channel)이므로
  // 사실 move는 thread_id를 변경하지 않는다. 단, projects.channel_id만 갱신.
  // 기존 thread들이 새 channel 아래로 옮겨지지 않음 — Discord 측에서 thread 이동 자체가 불가.
  //
  // 따라서 move의 의미는:
  //   1) projects.channel_id를 new로 갱신.
  //   2) 기존 workspaces는 그대로. (Discord에서 보면 그 thread들이 옛 channel 아래에 그대로.)
  //   3) 사용자가 의도한 건 *새 channel을 main으로 사용*하는 것. 옛 thread는 archived=true로 전환한다.
  //
  // 이 동작이 surprising하므로 confirm UX 필수. CLI/slash command가 사용자에게 안내.
  
  this.db.transaction(() => {
    this.db.withAuditContext(context, () => {
      if (tgt && tgt.status === "active") this.projects.markUnbound(tgt.id);
      this.projects.updateChannelAndType(src.id, {
        guildId: opts.guildId,
        channelId: opts.toChannelId,
        type: opts.toChannelType,
        name: opts.toChannelName,
      });
    });
  })();
  
  const preservedWs = this.workspaces.countByProjectId(src.id);
  return { ok: true, fromChannel: opts.fromChannelId, toChannel: opts.toChannelId, preservedWorkspaces: preservedWs };
}
```

설계서 §9.6에서 move는 origin URL 기반 *bind 이동* 의도. 실제로는 같은 project row의 channel_id 갱신. workspaces (thread) 자체는 Discord에서 다른 channel로 이동 불가하므로 옛 thread는 그대로 두고 새 channel로 작업을 옮기는 흐름. UX는 §10 slash command에서 명시.

### 4.4 list / status

```typescript
list(opts): ProjectRow[] {
  return this.projects.list({
    guildId: opts?.guildId,
    statuses: opts?.includeUnbound ? ["active", "unbound"] : ["active"],
  });
}

async status(channelId, guildId): Promise<ProjectStatusReport | null> {
  const proj = this.projects.getByChannel(guildId, channelId);
  if (!proj) return null;
  
  const wsCounts = this.workspaces.countByStatusForProject(proj.id);
  const lastActivity = this.jobs.lastActivityForProject(proj.id);
  
  // repo 상태. 실패해도 status command 자체는 응답하되 checked=false로 표시한다.
  const repoStatus = await this.checkRepoStatus(proj);
  const remote = await this.checkRemote(proj);
  
  return {
    project: proj,
    workspaceCount: {
      active: wsCounts.active ?? 0,
      quarantined: wsCounts.quarantined ?? 0,
      closed: wsCounts.closed ?? 0,
      failed_create: wsCounts.failed_create ?? 0,
    },
    lastActivity,
    repoStatus,
    remote,
  };
}

private async checkRepoStatus(proj: ProjectRow): Promise<ProjectStatusReport["repoStatus"]> {
  try {
    await fs.access(proj.repoPath);
  } catch {
    return { exists: false, isGitRepo: false, currentBranch: null, aheadBehind: null, dirty: null, checked: true, unavailableReason: null };
  }
  
  const detected = await this.detectRepo(proj.repoPath);
  if (!detected.isRepo) return { exists: true, isGitRepo: false, currentBranch: null, aheadBehind: null, dirty: null, checked: true, unavailableReason: null };
  
  // 추가 git status — §11에 위임. 실패 시 status command는 성공시키고 checked=false로 명확히 표기한다.
  try {
    const status = await this.git.status({ cwd: proj.repoPath });
    return {
      exists: true,
      isGitRepo: true,
      currentBranch: status.currentBranch,
      aheadBehind: status.aheadBehind,
      dirty: status.dirty,
      checked: true,
      unavailableReason: null,
    };
  } catch (err) {
    return {
      exists: true,
      isGitRepo: true,
      currentBranch: null,
      aheadBehind: null,
      dirty: null,
      checked: false,
      unavailableReason: "git_status_failed",
    };
  }
}

private async checkRemote(proj: ProjectRow) {
  const detected = await this.detectRepo(proj.repoPath);
  const remote = detected.remotes.find((r) => r.name === proj.canonicalRemote);
  return {
    canonical: proj.canonicalRemote,
    url: remote?.url ?? null,
    matchesStored: remote ? normalizeOriginUrl(remote.url) === proj.originUrl : false,
  };
}
```

### 4.5 cwd 자동 매칭

설계서 §9.3. repo detection이 GitService를 호출하므로 `matchCwd`는 async다.

```typescript
async matchCwd(cwdAbs: string): Promise<CwdMatchResult> {
  const normalized = this.platform.normalizeRepoPath(cwdAbs);

  // 1) exact path
  const byPath = this.projects.findByRepoPath(normalized);
  if (byPath && byPath.status === "active") {
    return { kind: "exact_path", project: byPath };
  }

  // 2) origin URL 매칭 (repo가 이동했을 가능성)
  try {
    const detected = await this.detectRepo(normalized);
    const canonicalRemoteName = detected.remotes.find((r) => r.name === "origin") ? "origin" : null;
    if (!canonicalRemoteName) return { kind: "no_match" };

    const remote = detected.remotes.find((r) => r.name === canonicalRemoteName);
    if (!remote?.url) return { kind: "no_match" };

    const normOrigin = normalizeOriginUrl(remote.url);
    const candidates = this.projects.findByOriginUrl(normOrigin).filter((p) => p.status === "active");

    if (candidates.length === 0) return { kind: "no_match" };
    if (candidates.length === 1) {
      return {
        kind: "origin_url",
        project: candidates[0],
        oldPath: candidates[0].repoPath,
        newPath: normalized,
      };
    }

    return { kind: "origin_url", conflict: candidates };
  } catch (err) {
    this.logger.warn({ err, cwd: cwdAbs }, "matchCwd repo detection failed");
    return { kind: "no_match" };
  }
}

applyMatch(match: CwdMatchResult, context: AuditContext) {
  if (match.kind !== "origin_url" || !match.project || !match.newPath || !match.oldPath) return;
  if (match.oldPath === match.newPath) return;

  this.db.withAuditContext(context, () => {
    this.projects.updateRepoPath(match.project!.id, match.newPath!);
  });
  this.logger.info({ projectId: match.project.id, oldPath: match.oldPath, newPath: match.newPath }, "repo_path updated by cwd match");
}
```

**호출 시점**: recovery의 `match_cwd_to_project` stage (§14 §4.2.16).

**Conflict 처리**: 2개 이상 매칭 시 자동 적용 안 함. 사용자에게 안내 DM:

```txt
The current directory matches multiple projects by origin URL:
  - "frontend" (#dev-frontend, last activity 2026-05-09)
  - "frontend-staging" (#staging-frontend, last activity 2026-05-08)

Please specify the intended project:
  /project select <id>

Or remove the binding from one of them.
```

이 안내는 `pendingOwnerDms` 큐로 전달.

### 4.6 detectRepo

Git 명령 실행은 §11 `GitService`가 담당한다. ProjectService는 path 정규화와 결과 해석만 한다.

```typescript
async detectRepo(inputPath: string): Promise<RepoDetectionResult> {
  if (this.detectPathTraversalInput(inputPath)) {
    return {
      isRepo: false,
      repoRoot: null,
      originUrl: null,
      remotes: [],
      mainBranchCandidate: "main",
      isSubmodule: false,
      isBareRepo: false,
    };
  }

  const normalized = this.platform.normalizeRepoPath(inputPath);
  if (this.detectUnsafeNormalizedPath(normalized)) {
    return {
      isRepo: false,
      repoRoot: null,
      originUrl: null,
      remotes: [],
      mainBranchCandidate: "main",
      isSubmodule: false,
      isBareRepo: false,
    };
  }

  const detected = await this.git.detectRepository({ cwd: normalized });
  if (!detected.isRepo) {
    return {
      isRepo: false,
      repoRoot: null,
      originUrl: null,
      remotes: [],
      mainBranchCandidate: "main",
      isSubmodule: false,
      isBareRepo: false,
    };
  }

  return {
    isRepo: true,
    repoRoot: this.platform.normalizeRepoPath(detected.repoRoot),
    originUrl: detected.originUrl ? normalizeOriginUrl(detected.originUrl) : null,
    remotes: detected.remotes.map((r) => ({
      name: r.name,
      url: r.fetchUrl ? normalizeOriginUrl(r.fetchUrl) : r.fetchUrl,
      fetchUrl: r.fetchUrl,
      pushUrl: r.pushUrl,
    })),
    mainBranchCandidate: detected.mainBranchCandidate ?? "main",
    isSubmodule: detected.isSubmodule,
    isBareRepo: detected.isBareRepo,
  };
}
```

`GitService.detectRepository()`의 내부 git command sequence는 §11에서 박는다. 이 spec은 `git rev-parse`, `git remote -v` 같은 command string을 직접 소유하지 않는다.

### 4.7 Submodule과 monorepo

#### Submodule

사용자가 submodule 디렉토리에서 `/project bind`를 호출하면:

- `detectRepo`가 `isSubmodule: true`로 감지.
- `repoRoot`는 submodule의 root (즉, submodule 자체의 git tree).
- bind warning: `submodule_used`.
- 그 submodule의 origin_url로 binding 진행.

이는 parent repo가 아니라 submodule 자체를 별도 project로 다루는 의미. 사용자가 의도한 경우만 유용. parent repo로 binding하려면 submodule이 아닌 parent repo path로 입력해야 함.

#### Monorepo

monorepo 안의 sub-package에서 호출 시:

- `git rev-parse --show-toplevel`은 monorepo root를 반환.
- `repoRoot`는 monorepo root.
- workspaces도 monorepo root에서 만들어진 worktree에서 동작.
- 단, `AGENTS.md`를 sub-package에 두면 pi가 sub-package context로 동작 (pi의 working directory 정책).

따라서 monorepo의 특정 sub-package를 위해 별도 project를 만들고 싶다면 사용자가 별도 git repo로 분리해야 한다. 이 spec은 그 경계를 인정.

### 4.8 Forum channel

설계서 §10.11의 일부.

- `projects.type = 'forum'`.
- forum channel에서는 모든 post가 thread. `forumTagMapping` 적용 가능.
- bind 시 channel type 검증:

```typescript
if (req.channelType === "forum") {
  // forum channel의 추가 검증.
  // discord.js의 ChannelType.GuildForum 인지 호출자가 확인 후 type='forum' 전달.
  // 이 spec에서는 type 신뢰.
}
```

forum-specific 동작은 §05 (workspace adopt)와 §06에서 다룸. 본 spec은 type 저장만.

### 4.9 Path traversal 방어

bind 시 사용자가 `/project bind repo:../../../etc/passwd` 같은 인자를 보낼 수 있다. slash command 인자는 신뢰하지 않는다. 검증은 **raw input 단계**와 **normalized path 단계**를 둘 다 거친다.

```typescript
private detectPathTraversalInput(input: string): boolean {
  if (input.includes("\x00")) return true;

  // repoPath는 호출자(§10)가 cwd 기준으로 절대 경로로 resolve해서 넘기는 것을 원칙으로 한다.
  // 그래도 raw input에 상위 디렉토리 segment가 보이면 거절한다.
  const normalizedSeparators = input.replace(/\\/g, "/");
  if (normalizedSeparators.split("/").includes("..")) return true;

  return false;
}

private detectUnsafeNormalizedPath(normalizedPath: string): boolean {
  if (!path.isAbsolute(normalizedPath)) return true;
  if (normalizedPath.includes("\x00")) return true;
  if (normalizedPath.length < 3) return true;

  const normalized = this.platform.normalizeRepoPath(normalizedPath);
  for (const rawBanned of this.config.security.bannedRepoPathPrefixes ?? []) {
    const banned = this.platform.normalizeRepoPath(rawBanned);
    if (normalized === banned || normalized.startsWith(banned + path.sep)) return true;
  }

  return false;
}
```

config의 default banlist:

```yaml
security:
  bannedRepoPathPrefixes:
    - /etc
    - /var
    - /usr
    - /bin
    - /sbin
    - /boot
    - /sys
    - /proc
    - C:\Windows
    - C:\Program Files
    - C:\Program Files (x86)
```

사용자가 명시적으로 추가 가능. system 디렉토리에 git repo가 있을 일은 거의 없으므로 false-positive 최소.

### 4.10 Slash command handler dispatch

`/project bind`, `unbind`, `move`, `list`, `status` 명령의 처리 흐름 (§10 spec에서 wiring):

```typescript
// projectsService를 호출하는 wrapper. discord.js의 ChatInputCommandInteraction 받아 처리.
async function handleProjectBind(interaction, services) {
  await interaction.deferReply({ ephemeral: false });
  
  const repoPath = interaction.options.getString("repo") ?? process.cwd();
  const name = interaction.options.getString("name") ?? undefined;
  const canonical = interaction.options.getString("remote") ?? undefined;
  const moveExistingProjectId = interaction.options.getString("move-project-id") ?? undefined;
  
  const req: BindRequest = {
    guildId: interaction.guildId!,
    channelId: interaction.channelId,
    channelName: interaction.channel?.name ?? "channel",
    channelType: interaction.channel?.type === ChannelType.GuildForum ? "forum" : "text",
    repoPath,
    name,
    canonicalRemote: canonical,
    moveExistingProjectId,
  };
  const ctx: AuditContext = { source: "discord_command", actor: interaction.user.id };
  const result = await services.project.bind(req, ctx);
  
  if (!result.ok) {
    await interaction.editReply(renderBindFailure(result));
    return;
  }
  
  await interaction.editReply(renderBindSuccess(result.project, result.warnings));
}
```

본 spec은 인터페이스만; 실제 wiring은 §10.

## 5. 외부 의존성

- `@pi-via-discord/storage` — Database, ProjectRepo, WorkspaceRepo, JobRepo, AuditContext.
- `@pi-via-discord/platform` — normalizeRepoPath, retryIO.
- `@pi-via-discord/git` — GitService (repo detection, status, integrity check 등).
- `@pi-via-discord/observability` — Logger.
- `@pi-via-discord/config` — Config.
- `node:fs/promises`, `node:path`.

이 spec은 `execa`를 직접 의존하지 않는다. 모든 git command 실행은 §11 `GitService`로 위임한다.

## 6. 에러 처리

```typescript
export class ProjectError extends BaseError {}
export class ProjectAlreadyBoundError extends ProjectError {}
export class OriginAlreadyBoundError extends ProjectError {}
export class RepoPathInvalidError extends ProjectError {}
export class RepoPathTraversalError extends ProjectError {}
export class RemoteNotFoundError extends ProjectError {}
export class NotAGitRepositoryError extends ProjectError {}
export class ProjectNotFoundError extends ProjectError {}
export class ChannelTypeMismatchError extends ProjectError {}
```

대부분은 `BindResult.ok === false` 형태로 호출자에게 전달 (throw 안 함). 호출자는 user-facing message로 변환.

호출자가 잘못된 사용으로 도달하는 invariant violation 케이스(예: snowflake 형식 아닌 channel_id가 type system 통과)는 `InvariantViolation`으로 격상.

git 명령은 `repoDetectionTimeoutMs=7000`을 사용한다. Timeout 또는 exit code != 0은 `TransientError`로 wrap한다. 호출자는 자동 retry하지 않고 사용자에게 실패 사유와 재시도 안내를 보낸다.

## 7. 동시성 정책

- bind/unbind/move는 SQLite transaction 안에서 원자적.
- 두 사용자가 동시에 같은 channel을 bind 시도하면 `UNIQUE(guild_id, channel_id)` 제약으로 한쪽만 성공. 다른 쪽은 `channel_already_bound`.
- cwd 매칭은 read-only로 race 없음.
- detectRepo는 GitService를 통한 외부 I/O. 동일 cwd 매칭이 동시에 호출되면 두 번 실행될 수 있지만 결과는 동일해야 한다. 결과 cache는 구현하지 않는다.

## 8. 테스트 전략

### Unit

- `normalizeOriginUrl`의 각 변형 정규화.
- `detectPathTraversal`의 양/음성 케이스.
- bind의 모든 실패 reason.
- `detectMainBranch`의 우선순위 (mocked git).
- `applyMatch`의 idempotency.

### Integration (실제 git 사용)

- temp dir에 fresh git init → detectRepo 결과 검증.
- submodule 케이스: parent + submodule 만든 후 submodule cwd에서 detect.
- bind → unbind → 같은 channel에 다시 bind → 재사용.
- bind 시 origin URL 충돌 시 기본 거절, `moveExistingProjectId`가 지정된 경우 기존 project row 이동.
- detectRepo가 timeout 시 `TransientError(code="repo_detection_timeout")`를 반환하고 bind는 실패한다. 사용자 메시지는 "repo detection timed out; retry after checking git availability"를 포함한다.

### Fixtures

`test/fixtures/project/`에 git tarball 또는 setup script. CI에서는 setup script로 매번 fresh 환경.

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- `move` 명령의 confirm message 문장 (§10 책임). Button custom id와 state transition은 고정한다.
- ProjectStatusReport에 기존 필드를 제거하지 않는 추가 필드.

### 설계 변경 필수

- BindWarning code 이름 변경.
- `detectMainBranch` fallback 순서 변경. 현재 순서는 `origin/HEAD` → `origin/main` → `origin/master` → `main` → `master` → first local branch로 고정한다.
- bind의 channel type 허용 목록 (text/forum 외 추가).
- path traversal 검증 우회 또는 약화.
- bannedRepoPathPrefixes default 축소.
- origin conflict의 default 동작 (`moveExistingProjectId` 없이 중복 bind 허용 등).
- main_branch의 default fallback 변경.
- normalizeOriginUrl의 정책 변경 (HTTPS/SSH 통합 등 — 의도적 충돌 검출 약화).
- unbind 시 workspaces 자동 정리/삭제 정책.
- repoDetectionTimeoutMs 변경 (`7000ms`).
- detectRepo result cache 도입. 현재 설계는 cache 없음.

## 10. 설계서 cross-ref

- 설계서 §9.1 (Channel ↔ Repo binding): §4.1.
- 설계서 §9.2 (Auto detect): §4.6.
- 설계서 §9.3 (cwd 자동 매칭): §4.5.
- 설계서 §9.4 (Move): §4.3.
- 설계서 §9.5 (Project state): §3.1.
- 설계서 §9.6 (Move semantics): §4.3.
- 설계서 §9.7 (Origin conflict): §4.1 step 5.
- 설계서 §9.9 (Canonical remote / submodule / monorepo): §4.6, §4.7.
- 설계서 §10.11 (Forum channel): §4.8.

## 11. 변경 영향

이 문서가 변경되면:

- `ProjectService` 인터페이스 변경: §05 (workspace), §06 (message-pipeline), §10 (discord) wiring 점검.
- `RepoDetectionResult` 변경: §11 (git-worktree)도 같은 detection 사용 — 일관성 점검.
- `normalizeOriginUrl` 변경: 기존 DB의 origin_url 값이 새 정규화와 다르면 magic. migration 필요.
- bind 정책 변경: README/사용자 가이드 갱신.
- forum channel 정책 변경: §05 adopt 흐름 점검.
