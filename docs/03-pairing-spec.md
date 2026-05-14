# 03 — Pairing

이 문서는 owner pairing, guild whitelist, collaborator 관리, local CLI의 명세다. 설계서 §8 전체와 §17.3의 일부(env로 owner id 받기)를 커버한다.

## 1. 책임 범위

이 패키지는 다음을 한다.

- Owner pairing handshake 4가지 mode 구현 (`config`, `dm_code`, `auto_first_guild`, `cli_set`).
- Allowed guild whitelist 관리 (allow / revoke / list).
- Collaborator role 관리 (`viewer`, `contributor`).
- Local owner CLI 명령 처리 (parent 종료 상태에서 별도 process가 DB만 다룸).
- Application ID 검증 helper (recovery가 사용).
- Pairing 상태 query 인터페이스 (`/info`, slash command, 권한 검사).
- 권한 검사 (incoming Discord event를 처리할지 여부).

이 패키지는 다음을 하지 않는다.

- Discord gateway 연결 자체 (§10 책임).
- Pairing 실패 시 process exit 결정 (recovery 또는 CLI 책임).
- Bot token 관리 (env에서만 읽고, 우리 DB에는 절대 저장하지 않음).
- DM message 발신 (§10 책임; pairing service는 큐잉/지시만).

## 2. 인터페이스 정의

`packages/core/src/pairing/index.ts`:

```typescript
export {
  type PairingService,
  createPairingService,
} from "./service.js";

export {
  type PairingState,
  type PairingMode,
  type Collaborator,
  type CollaboratorRole,
  type ClaimResult,
  type AuthorizationResult,
} from "./types.js";

export {
  runOwnerCli,
  type OwnerCliCommand,
  type OwnerCliResult,
} from "./cli.js";

export {
  PairingError,
  PairingCodeExpired,
  PairingCodeInvalid,
  AlreadyPaired,
  GuildNotAllowed,
  MultipleOwnerCollision,
} from "./errors.js";
```

### PairingService

```typescript
export type PairingMode = "unpaired" | "config" | "dm_code" | "auto_first_guild" | "cli_set";
export type PairingSetMode = Exclude<PairingMode, "unpaired">;

export interface PairingState {
  ownerId: string | null;
  applicationId: string | null;
  pairedAt: string | null;
  pairedMode: PairingMode | null;
  deviceHostname: string | null;
  deviceId: string | null;
  allowedGuildIds: string[];
  collaborators: Collaborator[];
}

export interface Collaborator {
  userId: string;
  role: CollaboratorRole;
  addedAt: string;
  addedBy: string;       // userId 또는 'cli'
  note: string | null;
}

export type CollaboratorRole = "viewer" | "contributor";
// viewer:       read-lane만 가능 (/git diff 등). instruction/mutate 불가.
// contributor:  mutate instruction 가능. approval은 owner만 가능.

export type ClaimResult =
  | { ok: true; ownerId: string }
  | { ok: false; reason: ClaimFailReason };

export type ClaimFailReason =
  | "invalid_code"
  | "expired"
  | "already_paired"
  | "guild_not_allowed"
  | "dm_only";

export interface AuthorizationResult {
  authorized: boolean;
  role: "owner" | "contributor" | "viewer" | null;
  reason?: "not_owner_not_collab" | "guild_not_allowed" | "no_pairing";
}

export interface PairingService {
  /** 현재 상태의 스냅샷 반환. read-only. */
  state(): PairingState;
  
  /** pairing이 완료되었는가. */
  isPaired(): boolean;
  
  /** 현재 pairing mode. state에 저장된 paired_mode 값만 반환한다. */
  pairedMode(): PairingMode;
  
  // ── Owner 설정 ─────────────────────────────────────────
  
  /**
   * Owner를 직접 셋한다 (config 또는 CLI에서 사용).
   * 이미 다른 owner가 있으면 AlreadyPaired throw.
   * 새 owner를 강제 변경하려면 resetOwner 후 호출.
   */
  setOwner(userId: string, mode: PairingSetMode, context: AuditContext): void;
  
  /** Owner 변경 (CLI 전용 force). 모든 binding은 보존. */
  forceSetOwner(userId: string, context: AuditContext): void;
  
  // ── DM-based code pairing ──────────────────────────────
  
  /**
   * Pairing code 발급. parent process의 stdout에 1회 출력 + DM channel에서 대기.
   * code는 6자리 알파넘. ttl은 기본 5분.
   * 같은 시점에 활성 code는 최대 1개 (재발급 시 이전 code 무효화).
   */
  startDmCodePairing(opts?: { ttlMs?: number }): { code: string; expiresAt: string };
  
  /**
   * DM으로 들어온 code 검증. 일치하면 sender를 owner로 등록.
   * DM에는 guild_id가 없으므로 guild는 자동 추가하지 않는다.
   * owner는 pairing 후 `/guild allow <guild-id>` 또는 CLI로 guild를 명시 등록해야 한다.
   */
  tryClaimWithCode(code: string, sender: { userId: string; guildId: string | null }, context: AuditContext): ClaimResult;
  
  /** 현재 활성 code (검증/디버깅용). 코드 자체는 노출하지 않고 fingerprint만. */
  getActiveCodeInfo(): { codeFingerprint: string; expiresAt: string } | null;
  
  // ── auto_first_guild mode ──────────────────────────────
  
  /**
   * 첫 GUILD_CREATE event 시 호출. config로 활성화된 경우만.
   * 이미 paired면 no-op. paired_mode='auto_first_guild'로 기록.
   */
  tryAutoPairOnFirstGuild(guildId: string, ownerUserId: string, context: AuditContext): { paired: boolean };
  
  // ── 권한 검사 ──────────────────────────────────────────
  
  /**
   * 들어온 Discord event의 author + guild가 우리가 처리해야 할 대상인지.
   * Discord event listener의 첫 단계에서 호출.
   */
  authorize(userId: string, guildId: string | null): AuthorizationResult;
  
  // ── Guild whitelist ────────────────────────────────────
  allowGuild(guildId: string, context: AuditContext): void;
  revokeGuild(guildId: string, context: AuditContext): void;
  listGuilds(): string[];
  isGuildAllowed(guildId: string): boolean;
  
  // ── Collaborator ───────────────────────────────────────
  addCollaborator(userId: string, role: CollaboratorRole, note: string | null, context: AuditContext): void;
  removeCollaborator(userId: string, context: AuditContext): void;
  updateCollaboratorRole(userId: string, role: CollaboratorRole, context: AuditContext): void;
  listCollaborators(): Collaborator[];
  isCollaborator(userId: string): { yes: boolean; role: CollaboratorRole | null };
  
  // ── Application ID ─────────────────────────────────────
  getApplicationId(): string | null;
  setApplicationId(appId: string, context: AuditContext): void;
  
  // ── Pairing reset ──────────────────────────────────────
  /**
   * owner_id, paired_at, paired_mode를 clear.
   * application_id는 유지 (다음 시작 시 자동 인지).
   * guild whitelist, collaborators는 유지.
   * projects/workspaces도 유지.
   * 결과: 다음 시작에서 pairing 모드 진입.
   */
  resetPairing(context: AuditContext): void;
  
  /**
   * 완전 초기화 (CLI 전용 nuclear option).
   * pairing + guild whitelist + collaborators 모두 clear.
   * projects/workspaces는 유지 (감사 보존).
   */
  hardReset(context: AuditContext): void;
}

export function createPairingService(opts: {
  db: Database;
  config: Config;
  logger: Logger;
  metrics: MetricsRegistry;
}): PairingService;
```

### OwnerCliCommand

```typescript
export type OwnerCliCommand =
  | { kind: "set-owner"; userId: string; force?: boolean }
  | { kind: "reset-pair"; confirm: boolean }
  | { kind: "hard-reset"; confirm: boolean }
  | { kind: "allow-guild"; guildId: string }
  | { kind: "revoke-guild"; guildId: string }
  | { kind: "list-guilds" }
  | { kind: "add-collaborator"; userId: string; role: CollaboratorRole; note?: string }
  | { kind: "remove-collaborator"; userId: string }
  | { kind: "list-collaborators" }
  | { kind: "status" };

export interface OwnerCliResult {
  exitCode: number;
  stdout: string;   // human-readable
  stderr: string;
  json?: unknown;   // --json flag 시 사용
}

/**
 * parent process가 *종료된 상태*에서 호출된다는 사실을 가정.
 * 자체적으로 DB를 열고 (single-writer lock 획득), 작업 후 닫는다.
 * lock 실패 시 즉시 종료 (parent가 켜져 있다).
 */
export function runOwnerCli(opts: {
  cmd: OwnerCliCommand;
  config: Config;
  logger: Logger;
  json?: boolean;
}): Promise<OwnerCliResult>;
```

## 3. 데이터 모델

### 3.1 settings 테이블 키

이 패키지가 읽고 쓰는 `settings` 테이블 키들. 모두 string value (JSON serialize).

| Key | Type | 의미 |
|---|---|---|
| `paired_owner_id` | string (snowflake) | owner Discord user id |
| `paired_application_id` | string (snowflake) | bot application id |
| `paired_at` | string (ISO 8601) | 페어링 시각 |
| `paired_mode` | string | "config" \| "dm_code" \| "auto_first_guild" \| "cli_set". `unpaired`는 저장하지 않고 owner가 없을 때의 computed state |
| `paired_device_id` | string | host machine identifier (ULID, 첫 시작 시 생성) |
| `paired_device_hostname` | string | os.hostname() at pairing time |
| `allowed_guild_ids` | JSON array of strings | guild whitelist |
| `collaborators` | JSON array of Collaborator | collaborator 목록 |
| `pairing_dm_code_hash` | string | 현재 활성 DM code의 sha256 hash. raw code 아님 |
| `pairing_dm_code_expires_at` | string (ISO 8601) | code 만료 시각 |

### 3.2 In-memory state

```typescript
interface DmCodeRecord {
  code: string;          // raw 6-char (memory only — 절대 file에 평문 저장 안 함)
  codeHash: string;      // sha256(code) — DB에 저장
  expiresAt: number;     // epoch ms
  startedAt: number;
}

interface InMemoryPairingState {
  activeCode: DmCodeRecord | null;
  // 다른 state는 모두 settings 테이블의 즉시 조회 (캐싱하지 않음 — pairing 빈도 낮음)
}
```

### 3.3 device_id 의미

`paired_device_id`는 host 식별자. 첫 parent 시작 시 ULID로 생성 후 settings에 저장. 같은 binary가 다른 머신으로 옮겨졌을 때 (DB 복사 등) device_id가 startup 시 hostname과 불일치하면 warning DM (settings.paired_device_hostname과 현재 os.hostname() 비교).

device_id 자체는 토큰이 아니라 단순 식별자. recovery 단계에서 mismatch 감지만 한다.

## 4. 알고리즘

### 4.1 Pairing handshake 흐름

parent 시작 시 recovery의 `verify_pairing` 단계가 다음 순서로 시도:

```
1. settings.paired_owner_id 조회.
   → 값 있음:           이미 paired. application_id 검증 단계로.
   → 값 없음:           아래 mode 순서로 시도.

2. config.pairing.ownerUserId (env PI_VIA_DISCORD_OWNER_USER_ID) 확인.
   → 값 있음:           setOwner(userId, "config"). pairing 완료.
   → 값 없음:           다음 mode로.

3. config.pairing.autoEnrollFirstGuild === true 인가.
   → true:              gateway 연결 후 첫 GUILD_CREATE event 대기. (recovery는 gateway readiness와 독립적으로 진행)
   → false:             다음 mode로.

4. config.pairing.allowDmCode === true (기본 true)인가.
   → true:              startDmCodePairing() 호출.
                        stdout에 코드 출력 + 사용자에게 "이 코드를 봇에 DM으로 보내라" 안내.
                        gateway는 연결되지만 정상 운영 진입 안 함 (pairing wait 모드).
   → false:             "no pairing method configured" 에러 후 exit 1.
```

mode 4 (`dm_code`)에서 사용자는 Discord DM의 `/pair <code>` slash command로 코드를 제출한다. 일반 DM 텍스트는 pairing input으로 처리하지 않는다. `/pair` handler가 §4.2의 `tryClaimWithCode`를 호출한다.

### 4.2 DM code pairing

#### Code 생성

```typescript
import { randomInt } from "node:crypto";

function generateCode(): string {
  // 6자리 base32 (32^6 ≈ 10억 조합). I, L, O, 0, 1 제외해서 sight-readable.
  // modulo bias를 피하기 위해 randomInt를 쓴다.
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += alphabet[randomInt(0, alphabet.length)];
  }
  return code;
}
```

#### startDmCodePairing 구현

```typescript
startDmCodePairing(opts) {
  const ttlMs = opts?.ttlMs ?? 5 * 60_000;
  // 이전 활성 code 무효화.
  this.activeCode = null;
  
  const code = generateCode();
  const codeHash = sha256Hex(code);
  const expiresAt = Date.now() + ttlMs;
  
  this.activeCode = {
    code,                              // memory only
    codeHash,
    expiresAt,
    startedAt: Date.now(),
  };
  
  this.db.withAuditContext({ source: "startup", actor: "system" }, () => {
    this.settings.set("pairing_dm_code_hash", codeHash);
    this.settings.set("pairing_dm_code_expires_at", new Date(expiresAt).toISOString());
  });
  
  this.logger.info({ expiresAt: new Date(expiresAt).toISOString() }, "pairing dm code generated");
  
  return { code, expiresAt: new Date(expiresAt).toISOString() };
}
```

raw code는 in-memory에만, DB에는 `sha256(code)`만 저장한다. parent 재시작 시 recovery가 새 `startDmCodePairing()`을 호출하면 기존 hash는 덮어써지고 새 code가 stdout에 표시된다. 사용자가 이전 code를 이미 보고 있었더라도 재시작 후에는 새 code를 사용해야 한다.

#### CLI/stdout 출력 예

parent의 표준 출력에 다음 표시:

```
==========================================
  Pi-Discord Pairing
==========================================
  Claim this code with the bot's DM slash command:
  
        HKQRTM
  
  Expires in 5 minutes.
  
  In your Discord client:
    1. Open a DM to the bot.
    2. Type: /pair HKQRTM
==========================================
```

이는 CLI 책임. pairing service는 `startDmCodePairing`의 반환값만 제공.

#### Pairing input route

권위 있는 사용자 입력 경로는 Discord DM slash command `/pair <code>` 하나다. 일반 DM 메시지 본문이 6자리 코드처럼 보여도 gateway/message pipeline은 `tryClaimWithCode`를 호출하지 않는다. 일반 DM 텍스트 처리 정책은 다음으로 고정한다:

- ownerless 상태: `/pair <code>` 사용 안내를 ephemeral/DM reply로 1회 보낸 뒤 message는 `ignored`로 기록하지 않는다.
- paired 상태: 일반 DM 텍스트는 owner DM command surface가 아니므로 무시한다.
- `/pair` slash handler만 `tryClaimWithCode(code, { userId, guildId: null }, ...)`를 호출한다.

#### tryClaimWithCode 구현

```typescript
tryClaimWithCode(code, sender, context): ClaimResult {
  // 1) DM 채널인지 (guildId === null).
  if (sender.guildId !== null && sender.guildId !== undefined) {
    // 채널에서 코드를 입력했다 — 보안상 거절.
    return { ok: false, reason: "dm_only" };
  }
  
  // 2) Already paired?
  if (this.isPaired()) {
    return { ok: false, reason: "already_paired" };
  }
  
  // 3) Active code 확인.
  const storedHash = this.settings.get("pairing_dm_code_hash");
  const expiresAtStr = this.settings.get("pairing_dm_code_expires_at");
  if (!storedHash || !expiresAtStr) {
    return { ok: false, reason: "invalid_code" };
  }
  const expiresAt = new Date(expiresAtStr).getTime();
  
  if (Date.now() > expiresAt) {
    this.clearActiveCode();
    return { ok: false, reason: "expired" };
  }
  
  // 4) Rate limit 확인.
  const rl = this.checkRateLimit(sender.userId);
  if (!rl.ok) {
    this.metrics.counter("pairing.dm_code_rate_limited_total").inc();
    return { ok: false, reason: "invalid_code" };
  }

  // 5) Hash 비교 (constant-time).
  const inputHash = sha256Hex(code.trim().toUpperCase());
  if (!constantTimeEqual(inputHash, storedHash)) {
    this.trackMismatch(sender.userId);
    this.metrics.counter("pairing.dm_code_mismatch_total").inc();
    return { ok: false, reason: "invalid_code" };
  }
  
  // 6) 성공. Owner 등록.
  this.db.transaction(() => {
    this.db.withAuditContext(context, () => {
      this.setOwnerInternal(sender.userId, "dm_code");
      this.clearActiveCode();
    });
  })();
  
  this.logger.info({ ownerId: sender.userId }, "owner paired via dm code");
  this.metrics.counter("pairing.dm_code_success_total").inc();
  
  return { ok: true, ownerId: sender.userId };
}

private clearActiveCode() {
  this.activeCode = null;
  this.db.withAuditContext({ source: "system", actor: "system" }, () => {
    this.settings.delete("pairing_dm_code_hash");
    this.settings.delete("pairing_dm_code_expires_at");
  });
}
```

`constantTimeEqual`은 `crypto.timingSafeEqual` wrapping. 타이밍 공격 방어.

#### Mismatch rate limiting

DM code는 alphabet `ABCDEFGHJKMNPQRSTUVWXYZ23456789`에서 6자리로 생성한다. 혼동 문자 `0/O/1/I/L`는 제외한다. Brute force 방어 정책은 다음 확정값을 사용한다:

- per-process count: 같은 sender가 5회 연속 실패 시 그 sender를 60초 차단 (in-memory cooldown map).
- global count: 60초 안에 100회 실패 발생 시 active code를 강제 무효화 후 사용자에게 다시 발급 요청.
- rate limit은 `tryClaimWithCode`의 hash 비교 전에 적용한다. 실패할 때마다 `trackMismatch(senderId)`를 호출한다.

```typescript
private mismatchTracker: Map<string, { count: number; firstAt: number }> = new Map();

private checkRateLimit(senderId: string): { ok: boolean; cooldownUntil?: number } {
  const now = Date.now();
  const r = this.mismatchTracker.get(senderId);
  if (!r) return { ok: true };
  
  // 60초 윈도우 안 5회 초과면 차단
  if (now - r.firstAt > 60_000) {
    this.mismatchTracker.delete(senderId);
    return { ok: true };
  }
  if (r.count >= 5) {
    return { ok: false, cooldownUntil: r.firstAt + 60_000 };
  }
  return { ok: true };
}

private trackMismatch(senderId: string) {
  const now = Date.now();
  const r = this.mismatchTracker.get(senderId);
  if (!r || now - r.firstAt > 60_000) {
    this.mismatchTracker.set(senderId, { count: 1, firstAt: now });
  } else {
    r.count += 1;
  }
}
```

### 4.3 auto_first_guild mode

config에 `pairing.autoEnrollFirstGuild: true`가 있고 ownerless 상태에서 gateway가 연결되면 첫 `GUILD_CREATE` event에 reaction.

```typescript
tryAutoPairOnFirstGuild(guildId, ownerUserId, context): { paired: boolean } {
  if (this.isPaired()) return { paired: false };
  if (!this.config.pairing.autoEnrollFirstGuild) return { paired: false };
  
  // ownerUserId는 Discord의 guild.ownerId (서버 운영자)여야 한다.
  // bot이 join된 guild의 서버 owner를 우리 pairing owner로 자동 등록한다.
  // 이는 신뢰 가정: 사용자가 자기 guild에 bot을 초대한 행위 자체가 페어링 의지의 표명.
  // 호출자는 GUILD_CREATE payload의 ownerId를 검증 없이 다른 값으로 넘기면 안 된다.
  
  this.db.transaction(() => {
    this.db.withAuditContext(context, () => {
      this.setOwnerInternal(ownerUserId, "auto_first_guild");
      this.allowGuildInternal(guildId);
    });
  })();
  
  this.logger.info({ ownerUserId, guildId }, "owner auto-paired on first guild");
  return { paired: true };
}
```

**주의**: `auto_first_guild`는 편의 mode이며 default off. 활성화 시 사용자에게 위험 안내 (`README.md`에 명시: "이 모드는 봇이 봇을 초대한 첫 서버의 owner를 자기 owner로 받아들인다. bot token이 leak되었을 때 공격자가 별도 서버를 만들어 거기에 봇을 초대하면 owner를 가로챌 수 있다").

config schema:

```yaml
pairing:
  ownerUserId: ${PI_VIA_DISCORD_OWNER_USER_ID}    # mode 1: 있으면 즉시 owner로 사용
  autoEnrollFirstGuild: false                  # mode 3: 기본 false, true일 때만 첫 guild owner 자동 등록
  allowDmCode: true                            # mode 4: 기본 true
  dmCodeTtlMs: 300000                          # 5분
```

### 4.4 Guild whitelist 적용

#### 자동 추가 정책

- `dm_code`로 pairing 시: sender의 guildId는 DM이므로 없음 → guild는 자동 추가 안 됨. owner가 별도로 `/guild allow <id>` 호출 필요.
- `auto_first_guild`로 pairing 시: 그 guild를 자동 추가.
- `config` mode: config에 `allowedGuildIds`가 있으면 그걸 사용. 비어 있으면 빈 array.

#### 운영 중 추가/제거

```typescript
allowGuild(guildId, context) {
  if (!/^\d+$/.test(guildId)) throw new InvalidGuildId(guildId);
  
  this.db.withAuditContext(context, () => {
    const current = this.parseGuildList();
    if (current.includes(guildId)) return;
    current.push(guildId);
    this.settings.set("allowed_guild_ids", JSON.stringify(current));
  });
  
  this.logger.info({ guildId, by: context.actor }, "guild allowed");
}

revokeGuild(guildId, context) {
  this.db.withAuditContext(context, () => {
    const current = this.parseGuildList();
    const filtered = current.filter((g) => g !== guildId);
    if (filtered.length === current.length) return;
    this.settings.set("allowed_guild_ids", JSON.stringify(filtered));
  });
  
  // revoke 후 그 guild의 active workspaces는 어떻게 되나?
  // → 자동 종료/삭제하지 않음. 이미 binding된 project/workspace는 그대로.
  //   단, 새 message는 authorize()에서 차단됨.
  //   사용자가 명시적으로 /project unbind 또는 /task close를 호출해야 정리.
}
```

allowed_guild_ids는 *receiving* 측 정책. 이미 만들어진 project의 channel이 다른 guild에 있다면 unbind 안 해도 messages는 인입 차단된다 (next message부터).

### 4.5 Collaborator role 정책

| Role | Lane | Examples |
|---|---|---|
| owner | control + read + mutate + approval | 모든 명령 |
| contributor | control + read + mutate | instruction 가능. approval gate는 못 누름. cancel은 자기 job만. |
| viewer | read | `/git diff`, `/info`, `/task list` 가능. instruction 무시. |
| none (외부인) | — | 모든 메시지 무시 + ignored_message_count++ |

#### authorize 구현

`authorize()`의 `authorized: true`는 “이 사용자가 pi-via-discord가 아는 주체이며 해당 guild가 허용되어 있다”는 뜻이다. 특정 lane/action을 허용한다는 뜻은 아니다. lane별 권한은 message-pipeline에서 role을 기준으로 한 번 더 판단한다.

```typescript
authorize(userId, guildId): AuthorizationResult {
  // 1) Pairing 확인.
  if (!this.isPaired()) {
    return { authorized: false, role: null, reason: "no_pairing" };
  }
  
  // 2) Guild 확인 (DM은 통과).
  if (guildId !== null && !this.isGuildAllowed(guildId)) {
    return { authorized: false, role: null, reason: "guild_not_allowed" };
  }
  
  // 3) Owner 확인.
  if (userId === this.state().ownerId) {
    return { authorized: true, role: "owner" };
  }
  
  // 4) Collaborator 확인.
  const collab = this.isCollaborator(userId);
  if (collab.yes) {
    return { authorized: true, role: collab.role! };
  }
  
  // 5) 외부.
  return { authorized: false, role: null, reason: "not_owner_not_collab" };
}
```

호출처는 매 incoming Discord event의 첫 단계 (§06, §10).

#### Collaborator 변경 시 active state

collaborator를 제거하면 그 사용자의 active running job은 어떻게 되나?

- **Default**: 진행 중 job은 그대로 끝까지 진행 (이미 시작된 명령이므로). 새 message만 차단.
- **Aggressive option** (`config.security.killCollaboratorJobsOnRemove: true`): 즉시 cancel.

기본은 conservative이며, 이 최종 설계서에서는 자동 owner 승격 옵션을 제공하지 않는다.

### 4.6 Local owner CLI

#### 호출 컨텍스트

`pi-via-discord <subcommand>` 형태로 `@pi-via-discord/cli`가 진입점. 일반 startup이 아닌 admin 작업.

- `pi-via-discord start` → 정상 운영 (recovery + event loop).
- `pi-via-discord set-owner --user-id 222...` → §4.6 admin 작업.
- `pi-via-discord backup`, `restore` 등 → 별도 spec (§02).

#### 동작 정책

```typescript
export async function runOwnerCli(opts): Promise<OwnerCliResult> {
  // 1) DB open with retries:false → parent가 동작 중이면 즉시 실패.
  let db: Database;
  try {
    db = await openDatabase({
      path: opts.config.storage.dbPath,
      busyTimeoutMs: 2000,
    });
  } catch (err: any) {
    if (err instanceof SingleWriterViolation) {
      return {
        exitCode: 2,
        stdout: "",
        stderr: "pi-via-discord is running. Stop it first (Ctrl+C or pi-via-discord stop).\n",
      };
    }
    return { exitCode: 1, stdout: "", stderr: `db open failed: ${err.message}\n` };
  }
  
  try {
    // 2) Migration: forward-only. CLI에서도 자동 적용.
    await runMigrations({ db, /* ... */ });
    
    // 3) Pairing service 생성.
    const pairing = createPairingService({ db, config: opts.config, logger: opts.logger });
    
    // 4) 명령 dispatch.
    const ctx: AuditContext = { source: "cli", actor: `cli:${os.hostname()}:${os.userInfo().username}` };
    
    switch (opts.cmd.kind) {
      case "set-owner":
        if (opts.cmd.force) pairing.forceSetOwner(opts.cmd.userId, ctx);
        else pairing.setOwner(opts.cmd.userId, "cli_set", ctx);
        return ok(`owner set to ${opts.cmd.userId}`);
      
      case "reset-pair":
        if (!opts.cmd.confirm) return err("specify --confirm to reset pairing");
        pairing.resetPairing(ctx);
        return ok("pairing reset. owner_id cleared. allowed guilds and collaborators preserved.");
      
      case "hard-reset":
        if (!opts.cmd.confirm) return err("specify --confirm to hard-reset");
        pairing.hardReset(ctx);
        return ok("hard reset. owner_id, guilds, collaborators all cleared. projects/workspaces preserved.");
      
      case "allow-guild":
        pairing.allowGuild(opts.cmd.guildId, ctx);
        return ok(`guild ${opts.cmd.guildId} allowed`);
      
      case "revoke-guild":
        pairing.revokeGuild(opts.cmd.guildId, ctx);
        return ok(`guild ${opts.cmd.guildId} revoked`);
      
      case "list-guilds": {
        const list = pairing.listGuilds();
        return ok(list.join("\n") || "(no guilds allowed)");
      }
      
      case "add-collaborator":
        pairing.addCollaborator(opts.cmd.userId, opts.cmd.role, opts.cmd.note ?? null, ctx);
        return ok(`collaborator ${opts.cmd.userId} (${opts.cmd.role}) added`);
      
      case "remove-collaborator":
        pairing.removeCollaborator(opts.cmd.userId, ctx);
        return ok(`collaborator ${opts.cmd.userId} removed`);
      
      case "list-collaborators": {
        const list = pairing.listCollaborators();
        if (list.length === 0) return ok("(no collaborators)");
        const lines = list.map((c) => `${c.userId}\t${c.role}\t${c.addedAt}\t${c.note ?? ""}`);
        return ok(lines.join("\n"));
      }
      
      case "status": {
        const s = pairing.state();
        const json = opts.json ? { exitCode: 0, ...s } : undefined;
        const text = formatStatus(s);
        return { exitCode: 0, stdout: text, stderr: "", json };
      }
    }
  } finally {
    db.close();
  }
}

function ok(msg: string): OwnerCliResult { return { exitCode: 0, stdout: msg + "\n", stderr: "" }; }
function err(msg: string): OwnerCliResult { return { exitCode: 1, stdout: "", stderr: msg + "\n" }; }
```

#### CLI 사용 예

```
$ pi-via-discord set-owner --user-id 222222222222222222
owner set to 222222222222222222

$ pi-via-discord allow-guild --guild-id 111111111111111111
guild 111111111111111111 allowed

$ pi-via-discord add-collaborator --user-id 333... --role contributor --note "alice"
collaborator 333... (contributor) added

$ pi-via-discord status
Owner:             222222222222222222
Application:       444444444444444444
Paired at:         2026-05-11T09:00:00Z
Paired mode:       cli_set
Device:            laptop-mary (id=01ARZ3...)
Allowed guilds:    1
  - 111111111111111111
Collaborators:     1
  - 333... contributor (alice)

$ pi-via-discord reset-pair --confirm
pairing reset. owner_id cleared. allowed guilds and collaborators preserved.

$ pi-via-discord status
Owner:             (unpaired)
...
Allowed guilds:    1
  - 111111111111111111
Collaborators:     1
  - 333... contributor (alice)
```

### 4.7 Application ID 검증

`@pi-via-discord/core/recovery`의 `verify_application_id` stage가 호출. 본 spec은 helper만:

```typescript
getApplicationId(): string | null {
  return this.settings.get("paired_application_id");
}

setApplicationId(appId, context) {
  if (!/^\d{17,20}$/.test(appId)) throw new InvalidApplicationId(appId);
  
  this.db.withAuditContext(context, () => {
    this.settings.set("paired_application_id", appId);
  });
}
```

application_id 불일치 시 동작은 recovery spec (§14 §4.2.13)에 박혀 있다. 이 패키지는 단순 storage helper.

### 4.8 Multi-device pairing 거부

설계서 §8.2의 pi-via-discord invariant: 한 bot은 한 시점에 하나의 gateway만.

이 invariant는 Discord 측에서 4014로 강제되지만, 우리도 자체 detection:

- `paired_device_id`와 현재 host의 device_id 비교.
- 처음 시작 시 device_id가 없으면 생성 후 저장.
- 시작 시 mismatch면 user-facing warning (강제 종료는 안 함 — 사용자가 의도적으로 다른 host로 이동했을 수도).

```typescript
async detectDeviceMove(): Promise<{ moved: boolean; oldHostname: string | null; newHostname: string }> {
  const currentHost = os.hostname();
  const storedHost = this.settings.get("paired_device_hostname");
  if (!storedHost) {
    // 첫 시작 또는 reset 직후 — 단순 기록.
    this.db.withAuditContext({ source: "startup", actor: "system" }, () => {
      this.settings.set("paired_device_hostname", currentHost);
      if (!this.settings.get("paired_device_id")) {
        this.settings.set("paired_device_id", ulid());
      }
    });
    return { moved: false, oldHostname: null, newHostname: currentHost };
  }
  if (storedHost !== currentHost) {
    return { moved: true, oldHostname: storedHost, newHostname: currentHost };
  }
  return { moved: false, oldHostname: storedHost, newHostname: currentHost };
}
```

`moved: true`면 recovery가 owner DM으로 안내:

```
Device move detected.
This bot was previously running on "<old>". Now starting on "<new>".
If this is expected, no action needed.
If not, another instance may be using the same bot token.
Stop the other instance immediately.
```

device_id 자체는 더 이상 다른 곳에 사용되지 않음 — UX 알림용.

### 4.9 Pairing reset 정확한 동작

#### resetPairing()

지우는 것:
- `paired_owner_id`
- `paired_at`
- `paired_mode`
- 진행 중 DM code (있다면)

남기는 것:
- `paired_application_id` (다음 시작 시 자동 인지)
- `paired_device_id`, `paired_device_hostname`
- `allowed_guild_ids`
- `collaborators`
- `projects`, `workspaces`, `jobs`, `inbox`, `outbox`, `artifacts` — 모두 보존

다음 시작 시 동작:
- mode 1 (config) → 자동 다시 pairing.
- mode 2 (dm_code) → 새 code 발급.
- 등.

진행 중 active workspaces는 새 owner가 정해질 때까지 instruction 처리 불가 (authorize() 실패). 단, 기존 job이 진행 중이면 그 job은 끝까지 완료된다.

#### hardReset()

지우는 것 (resetPairing에 추가):
- `paired_application_id`
- `paired_device_*`
- `allowed_guild_ids`
- `collaborators`

남기는 것:
- `projects`, `workspaces`, `jobs`, etc. — 감사 추적 보존.

다음 시작 시: 완전히 새 환경처럼 동작. 단 DB의 history는 유지. 사용자가 projects 다시 bind, guilds 다시 allow.

#### 두 명령의 audit

reset과 hard-reset 둘 다 `settings_audit`에 명시적으로 기록. CLI가 호출했음을 분명히 추적.

## 5. 외부 의존성

- `@pi-via-discord/storage` — Database, SettingsRepo, AuditContext.
- `@pi-via-discord/observability` — Logger, MetricsRegistry.
- `@pi-via-discord/config` — Config schema.
- `@pi-via-discord/types`.
- npm: `node:crypto` (timingSafeEqual), `node:os` (hostname).

## 6. 에러 처리

```typescript
export class PairingError extends BaseError {}
export class PairingCodeExpired extends PairingError {}
export class PairingCodeInvalid extends PairingError {}
export class AlreadyPaired extends PairingError {}
export class GuildNotAllowed extends PairingError {}
export class MultipleOwnerCollision extends PairingError {}
export class InvalidGuildId extends PairingError {}
export class InvalidApplicationId extends PairingError {}
```

정책:

- `AlreadyPaired`: `setOwner` (non-force) 호출 시. CLI에선 stderr + exit 1. 정상 케이스 (이미 설정됨).
- `GuildNotAllowed`: `authorize()`가 return하는 enum으로 처리, throw 안 함.
- 그 외 사용자 입력 검증 오류: `InvalidGuildId`, `InvalidApplicationId` → CLI에서 stderr + exit 1.

DM code 관련 오류는 `ClaimResult` discriminated union으로 return (throw 안 함). 사용자가 DM으로 mistype한 케이스가 정상 흐름이므로.

## 7. 동시성 정책

- 모든 setting 변경은 `withAuditContext` 안에서 발생 (audit trail 보장).
- DM code generation은 in-memory mutation + DB sync. concurrent 호출은 single Node thread에서 자연스럽게 직렬화.
- `mismatchTracker`는 in-memory Map으로 고정한다. process 재시작 시 리셋되는 것은 의도된 동작이다. DB 기반 persistent rate-limit은 이 최종 설계에 포함하지 않는다.
- `runOwnerCli`는 별도 process — single-writer lock 자동 보장.
- gateway thread (event handler) ↔ Owner CLI 동시 실행은 single-writer lock으로 차단 (parent 종료 후 CLI 사용).

## 8. 테스트 전략

### Unit

- `generateCode` 균일성 (32^6 분포).
- `tryClaimWithCode`의 모든 fail reason.
- DM only check (sender.guildId !== null).
- Constant-time hash compare (mock으로 검증 어려움 — 단지 timingSafeEqual 사용 확인).
- Rate limit 5회/60s.
- Audit trail이 모든 setter에 발생.
- `authorize`의 5가지 케이스.
- `resetPairing`과 `hardReset`의 정확한 키 제거 범위.

### Integration

- temp DB로 setOwner → state → authorize → 정상.
- CLI: `set-owner` 후 `status` 확인.
- CLI: parent 실행 상태에서 CLI 호출 → exit 2.
- DM code: `startDmCodePairing` → 5분 후 자동 만료.
- multi-device: 다른 hostname에서 시작 → DM 안내.

### Property

- DM code의 hash가 절대 plaintext와 같지 않다.
- collaborator role 변경의 idempotency.

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- CLI human-readable 출력의 줄바꿈/문장. 단, `--json` 출력 schema는 고정한다.
- Collaborator role의 UI 표시 텍스트. 권한 매핑 자체는 설계 변경 필수.
- `runOwnerCli`의 stderr prefix 문구. Exit code와 JSON schema는 고정한다.

### 설계 변경 필수

- DM code의 길이 단축 또는 entropy 감소.
- DM code의 default TTL 단축 (5분 → 매우 짧게).
- Constant-time compare 제거.
- DM code rate limit 제거.
- Multi-device detection 제거.
- `auto_first_guild` default를 true로 변경 (위험).
- DM code의 plaintext DB 저장.
- Collaborator role 권한 매핑 변경.
- Collaborator role에 owner-equivalent 권한 부여.
- `authorize()`의 권한 검사 우회 조건 추가.
- `resetPairing`이 추가 데이터를 지우게 변경.
- Audit 기록 우회.

## 10. 설계서 cross-ref

- 설계서 §8.1 (Bot configuration): 본 spec §3.1 settings 키 명세.
- 설계서 §8.2 (Single-gateway invariant): §4.8 multi-device detection.
- 설계서 §8.3 (Pairing handshake): §4.1 흐름.
- 설계서 §8.4 (Pairing mode A/B/C/D): §4.1, §4.2, §4.3.
- 설계서 §8.5 (Ready handshake): recovery spec §14.4.2.15. 본 spec은 state만 제공.
- 설계서 §8.6 (권한 모델): §4.5 authorize.
- 설계서 §8.7 (Guild whitelist): §4.4.
- 설계서 §8.8 (Collaborator): §4.5.
- 설계서 §8.9 (Token rotation): §4.7 application_id verify는 §14 recovery에서.
- 설계서 §8.10 (Local CLI): §4.6.
- 설계서 §17.3 (PI_VIA_DISCORD_OWNER_USER_ID): §4.1 mode 2.

## 11. 변경 영향

이 문서가 변경되면:

- `PairingService` 인터페이스 변경: §06 (message-pipeline), §10 (discord), §08 (approval), §05 (workspace) 모두 영향. 권한 검사 호출처.
- `authorize` 결과 enum 변경: §06 lane router의 ignored 카운트 결정 로직 영향.
- Owner CLI 명령 추가/제거: README, CLI 도움말 갱신.
- DM code 정책 변경: 설계서 §8.4, README 사용자 안내 갱신.
- Collaborator role 추가: §06 lane mapping, §08 approval 정책 갱신.
- settings 키 추가/제거: §02 storage spec의 §3.1과 §14 recovery 점검.
