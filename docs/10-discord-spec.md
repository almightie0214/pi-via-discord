# 10 — Discord Client

이 문서는 Discord gateway 연결, slash command 등록, message/interaction event 수신, snowflake catch-up, outbox 발신을 담당하는 wrapping layer다. 설계서 §8 (gateway), §10 (channel mode), §21 (gateway management) 그리고 §13.4 (channel ↔ thread)을 종합한다.


> Revision note: 이 문서는 04/05/06/08/09 revised spec에 맞춰 `/project bind --move-project-id`, `IncomingMessage.threadName`, approval/adopt/external-change nonce, outbox `notifySent()` callback 모델을 기준으로 한다. `outbox.discord_message_id`는 발신 성공 후 영구 저장한다.


## 1. 책임 범위

이 패키지는 다음을 한다.

- discord.js@14 client 구성과 lifecycle.
- Gateway 연결, resume vs identify 자동 판단, reconnect, heartbeat 모니터링.
- intent 설정 (`Guilds`, `GuildMessages`, `MessageContent`, `DirectMessages`). `messageContentMode`가 `mention_only`/`slash_only`이면 MessageContent intent 없이도 degraded/fallback 동작 가능해야 한다.
- Slash command builder + 등록 (global vs per-guild) + hash diffing.
- Snowflake catch-up worker (offline 기간 동안 누락된 메시지 fetch).
- Bot presence/activity 변경 (60s rate-limited).
- Interaction defer/ack (1500ms 임계).
- Component interaction (button) dispatch — §08의 handleButtonInteraction 호출.
- Message event dispatch — §06 message pipeline 호출.
- Outbox sender — outbox row를 실제 Discord API call로 변환.
- Edit coalescing의 Discord 측 retry 정책.
- DM channel 관리 (owner DM 발신).
- Thread 생성 helper (§05의 createThread callback 구현).
- THREAD_DELETE event 감지 → workspace orphaned 처리 트리거.
- Permission 검사 (channel 권한, thread create 권한 등).

이 패키지는 다음을 하지 않는다.

- 비즈니스 로직 결정 (모두 위 layer로 위임).
- 사용자 데이터 처리 (filter / lane 결정은 §06).
- 메시지 콘텐츠 가공 (§09).
- 일반 비즈니스 테이블 직접 접근. 단, command registration hash 같은 Discord 운영 상태는 `SettingsRepo`/`OutboxService` 같은 명시 repo 인터페이스를 통해서만 접근한다.

## 2. 인터페이스 정의

`packages/discord/src/index.ts`:

```typescript
export {
  type DiscordClient,
  createDiscordClient,
  type DiscordClientOptions,
} from "./client.js";

export {
  type SlashCommandRegistry,
  createSlashCommandRegistry,
  type SlashCommandDefinition,
} from "./slash-commands.js";

export {
  type OutboxSender,
  createOutboxSender,
} from "./outbox-sender.js";

export {
  type CatchupWorker,
  createCatchupWorker,
} from "./catchup-worker.js";

export {
  type PresenceManager,
  createPresenceManager,
} from "./presence.js";

export {
  type InteractionDispatcher,
  createInteractionDispatcher,
} from "./interaction-dispatcher.js";

export {
  type MessageDispatcher,
  createMessageDispatcher,
} from "./message-dispatcher.js";

export {
  DiscordError,
  GatewayConnectionFailed,
  CommandRegistrationFailed,
  ThreadCreationFailed,
  PermissionDenied,
  RateLimitExhausted,
} from "./errors.js";
```

### DiscordClient

```typescript
export interface DiscordClientOptions {
  token: string;
  intents: GatewayIntentBits[];      // discord.js
  partials?: Partials[];
  presence?: PresenceInitial;
  shardingHint?: "none";              // 우리는 shard 1만 사용
}

export interface DiscordClient {
  readonly raw: Client;                // discord.js Client
  readonly applicationId: string | null;     // ready 후 채워짐
  readonly userId: string | null;
  readonly guildCache: ReadonlyMap<string, GuildInfo>;
  
  /** login + ready event 대기. */
  start(): Promise<void>;
  
  /** Graceful shutdown. gateway disconnect + 모든 listener cleanup. */
  shutdown(): Promise<void>;
  
  /** 연결 상태 query. */
  status(): ConnectionStatus;
  
  /** event listeners. */
  on(event: "ready", handler: () => void): this;
  on(event: "reconnecting", handler: (reason: string) => void): this;
  on(event: "disconnected", handler: (info: DisconnectInfo) => void): this;
  on(event: "guild_join", handler: (guild: GuildInfo) => void): this;
  on(event: "guild_leave", handler: (guildId: string) => void): this;
  on(event: "thread_delete", handler: (threadId: string, parentChannelId: string) => void): this;
  on(event: "rate_limit", handler: (info: RateLimitInfo) => void): this;
}

export interface ConnectionStatus {
  state: "connecting" | "ready" | "reconnecting" | "disconnected";
  pingMs: number | null;
  uptimeMs: number;
  lastDisconnectAt: string | null;
  reconnectCount: number;
  resumed: boolean;
}

export interface GuildInfo {
  id: string;
  name: string;
  ownerUserId: string | null;          // bot이 fetch한 결과
  channels: number;
  joinedAt: string;
}

export interface DisconnectInfo {
  code: number;
  reason: string;
  willReconnect: boolean;
}

export interface RateLimitInfo {
  route: string;
  method: string;
  global: boolean;
  retryAfterMs: number;
}

export function createDiscordClient(opts: DiscordClientOptions): DiscordClient;
```

### SlashCommandRegistry

```typescript
export interface SlashCommandDefinition {
  name: string;
  description: string;
  options?: Array<{
    name: string;
    description: string;
    type: "STRING" | "INTEGER" | "BOOLEAN" | "USER" | "CHANNEL" | "ROLE" | "SUBCOMMAND";
    required?: boolean;
    choices?: Array<{ name: string; value: string | number }>;
    subOptions?: SlashCommandDefinition["options"];
  }>;
  defaultPermission?: boolean;
  dmPermission?: boolean;              // DM에서 사용 가능?
}

export interface SlashCommandRegistry {
  /**
   * 우리가 노출하는 모든 command를 정의. 호출자(§14 recovery)가 register 호출.
   */
  build(): SlashCommandDefinition[];
  
  /**
   * Build 결과를 serialize → sha256 → 이전 hash와 비교 → 다르면 register.
   * 호출 정책: global vs guild는 config의 commandRegistration.
   */
  registerIfChanged(opts: {
    client: DiscordClient;
    settings: SettingsRepo;
    db: Database;
    auditContext: AuditContext;
  }): Promise<{ registered: boolean; changed: boolean; commandCount: number }>;
}

export function createSlashCommandRegistry(opts: { config: Config; logger: Logger }): SlashCommandRegistry;
```

### OutboxSender

```typescript
export interface OutboxSender {
  /**
   * 주기적 polling 또는 event-driven 방식으로 outbox 처리.
   */
  start(): void;
  stop(): void;
  
  /** outbox row 즉시 처리 (테스트 또는 즉시 발신 케이스). */
  drainNow(): Promise<{ sent: number; failed: number; skipped: number }>;
  
  /** sender의 metric. */
  stats(): { sent: number; failed: number; queued: number };
}

export function createOutboxSender(opts: {
  client: DiscordClient;
  config: Config;
  logger: Logger;
  metrics: MetricsRegistry;
  outbox: OutboxService;
  replyRenderer: ReplyRenderer;
  pollIntervalMs?: number;             // default 500
}): OutboxSender;
```

### CatchupWorker

```typescript
export interface CatchupWorker {
  /**
   * recovery 후 active workspaces의 thread별 missed messages fetch.
   * pendingThreadCatchup list를 받아 처리.
   */
  catchup(opts: {
    items: PendingCatchup[];           // recovery context.pendingThreadCatchup
    messagePipeline: MessagePipeline;
  }): Promise<{ fetched: number; lostByCap: number }>;
}

export function createCatchupWorker(opts: {
  client: DiscordClient;
  config: Config;
  logger: Logger;
  metrics: MetricsRegistry;
}): CatchupWorker;
```

### PresenceManager

```typescript
export interface PresenceManager {
  /**
   * 정보 변경 시 호출. 내부적으로 60s rate-limited.
   */
  update(opts: {
    activeWorkspaces: number;
    runningJobs: number;
    pendingApprovals: number;
    degraded: boolean;
  }): void;
  
  stop(): void;
}

export function createPresenceManager(opts: {
  client: DiscordClient;
  config: Config;
  logger: Logger;
}): PresenceManager;
```

### InteractionDispatcher

```typescript
export interface InteractionDispatcher {
  /**
   * discord.js의 interactionCreate event를 받아 dispatch.
   * - ChatInputCommand (slash command)
   * - Button
   * - SelectMenu (사용 안 함)
   * - Modal (사용 안 함)
   */
  start(): void;
  stop(): void;
}

export function createInteractionDispatcher(opts: {
  client: DiscordClient;
  config: Config;
  logger: Logger;
  pairing: PairingService;
  project: ProjectService;
  workspace: WorkspaceService;
  approval: ApprovalService;
  jobDispatcher: JobDispatcher;
  /** slash command별 핸들러 lookup. */
  commandHandlers: Record<string, SlashCommandHandler>;
  outbox: OutboxService;
}): InteractionDispatcher;

export interface SlashCommandHandler {
  (ctx: { interaction: ChatInputCommandInteraction; services: ServiceBundle }): Promise<void>;
  /** true면 deferReply/editReply를 ephemeral로 사용. */
  ephemeralByDefault?: boolean;
  /** owner-only, contributor+, viewer-read 같은 command-level auth hint. 실제 권한 검사는 handler도 재검증한다. */
  authHint?: "owner" | "contributor" | "viewer" | "paired";
}
```

### MessageDispatcher

```typescript
export interface MessageDispatcher {
  start(): void;
  stop(): void;
}

export function createMessageDispatcher(opts: {
  client: DiscordClient;
  pipeline: MessagePipeline;
  logger: Logger;
}): MessageDispatcher;
```

## 3. 데이터 모델

### 3.1 Settings 사용

- `last_command_hash_global` — global command 묶음(`/pair`)의 sha256.
- `last_command_hash_guild` — guild-scoped command 묶음의 sha256.
- `last_command_registered_at` — 마지막 등록 시각.
- `message_cursors.thread_id`가 catchup 기준이다. `inbox.MAX(discord_message_id)`는 처리 대상 메시지만 반영하므로 cursor source of truth로 쓰지 않는다.

### 3.2 Rate limit 처리

discord.js 14는 `@discordjs/rest`의 내부 rate limit handler를 사용. 우리가 추가로 할 일:

- rate limit hit 시 `rate_limit` event 발생. 우리는 metric만 누적.
- global rate limit (즉, 모든 route)이면 backoff. 단, discord.js가 자체 처리.
- send 폭주 시 outbox에 누적 — pollIntervalMs를 짧게 두지 않음.

### 3.3 Gateway events 매핑

| Discord event | 우리 처리 |
|---|---|
| `ready` | client.start()의 Promise resolve, applicationId 추출, presence init |
| `messageCreate` | MessageDispatcher → MessagePipeline.ingest |
| `messageUpdate` | MessagePipeline.ingestUpdate |
| `messageDelete` | MessagePipeline.ingestDelete |
| `interactionCreate` | InteractionDispatcher.dispatch |
| `threadCreate` | (수동 thread는 무시; MessagePipeline의 첫 message가 adopt 트리거) |
| `threadDelete` | workspace.markOrphaned(threadId, "thread_deleted") |
| `guildCreate` | guild 정보 등록; tryAutoPairOnFirstGuild 호출 (옵션) |
| `guildDelete` | guild에 속한 active workspaces orphaned 처리 (조심) |
| `shardError`, `shardDisconnect` | reconnect 시도, presence "degraded" |
| `rateLimited` (deprecated; restEvents.rateLimited) | metric + event emit |

## 4. 알고리즘

### 4.1 Client 시작 (resume vs identify)

```typescript
async start(): Promise<void> {
  // 1) discord.js의 Client 생성.
  this.raw = new Client({
    intents: this.opts.intents,
    partials: this.opts.partials,
    presence: this.opts.presence ?? undefined,
    sweepers: undefined,                 // 기본 sweepers 유지
    failIfNotExists: false,
  });
  
  // 2) Wiring listeners.
  this.raw.on("ready", () => this.handleReady());
  this.raw.on("shardDisconnect", (event, shardId) => this.handleShardDisconnect(event, shardId));
  this.raw.on("shardReconnecting", (shardId) => this.handleShardReconnect(shardId));
  this.raw.on("shardError", (err, shardId) => this.handleShardError(err, shardId));
  this.raw.on("shardReady", (shardId, unavailable) => this.handleShardReady(shardId, unavailable));
  this.raw.on("error", (err) => this.logger.error({ err }, "discord client error"));
  this.raw.on("warn", (msg) => this.logger.warn({ msg }, "discord client warn"));
  
  this.raw.on("threadDelete", (thread) => this.emit("thread_delete", thread.id, thread.parentId ?? ""));
  this.raw.on("guildCreate", (guild) => this.handleGuildCreate(guild));
  this.raw.on("guildDelete", (guild) => this.handleGuildDelete(guild));
  
  // 3) REST rate limit hook.
  this.raw.rest.on("rateLimited", (info) => this.handleRateLimited(info));
  
  // 4) Login (자동으로 ready 또는 resume 시도).
  // discord.js가 sessionId/sequence 자체 보관. resume이 가능하면 자동.
  try {
    await this.raw.login(this.opts.token);
  } catch (err) {
    throw new GatewayConnectionFailed(`login failed: ${err}`);
  }
  
  // 5) ready event 대기.
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new GatewayConnectionFailed("ready timeout (30s)")), 30_000);
    const onReady = () => { clearTimeout(timeout); resolve(); };
    if (this.raw.isReady()) onReady();
    else this.raw.once("ready", onReady);
  });
}

private handleReady(): void {
  this.applicationId = this.raw.application?.id ?? null;
  this.userId = this.raw.user?.id ?? null;
  this.connectionStatus = {
    state: "ready",
    pingMs: this.raw.ws.ping,
    uptimeMs: 0,
    lastDisconnectAt: null,
    reconnectCount: 0,
    resumed: false,
  };
  
  // guild cache 초기화.
  for (const guild of this.raw.guilds.cache.values()) {
    this.guildCache.set(guild.id, {
      id: guild.id,
      name: guild.name,
      ownerUserId: null,             // fetchOwner 결과로 채움
      channels: guild.channels.cache.size,
      joinedAt: guild.joinedAt?.toISOString() ?? new Date().toISOString(),
    });
  }
  
  this.emit("ready");
}

private handleShardDisconnect(event: any, shardId: number): void {
  this.logger.warn({ shardId, code: event.code, reason: event.reason }, "shard disconnected");
  this.connectionStatus.state = "reconnecting";
  this.connectionStatus.lastDisconnectAt = new Date().toISOString();
  this.connectionStatus.reconnectCount += 1;
  this.emit("disconnected", { code: event.code, reason: event.reason, willReconnect: event.code !== 4014 });
  
  // 4014: Disallowed intent. 우리는 종료 외엔 답이 없음.
  if (event.code === 4014) {
    this.logger.error({ shardId }, "disallowed intents — process should exit");
    // CLI 측에서 exit. 본 client는 emit만.
  }
}

private handleShardReady(shardId: number, unavailable: Set<string> | null): void {
  // shard ready는 처음 ready 와 reconnect 후 모두 발생.
  // discord.js의 resume detection: shard.resumed가 그 정보 보유 (private). 직접 접근 어려움.
  // 단순화: ready 이후 첫 ready event는 fresh, 이후는 resume으로 가정.
  this.connectionStatus.state = "ready";
  this.connectionStatus.resumed = this.connectionStatus.reconnectCount > 0;
}
```

### 4.2 Slash command registry

#### Command definitions

```typescript
export function createSlashCommandRegistry(opts): SlashCommandRegistry {
  return {
    build(): SlashCommandDefinition[] {
      return [
        // ── /info ──────────────────────────
        {
          name: "info",
          description: "Show pi-via-discord status",
          dmPermission: false,
        },
        
        // ── /help ──────────────────────────
        {
          name: "help",
          description: "Show usage help",
          dmPermission: false,
        },
        
        // ── /pair (DM only) ────────────────
        {
          name: "pair",
          description: "Claim ownership using a pairing code (DM only)",
          dmPermission: true,
          options: [
            { name: "code", type: "STRING", description: "6-character pairing code", required: true },
          ],
        },
        
        // ── /project ───────────────────────
        {
          name: "project",
          description: "Project binding management",
          dmPermission: false,
          options: [
            {
              name: "bind", type: "SUBCOMMAND", description: "Bind this channel to a repo",
              subOptions: [
                { name: "repo", type: "STRING", description: "Repository path (default: cwd)", required: false },
                { name: "name", type: "STRING", description: "Project name", required: false },
                { name: "remote", type: "STRING", description: "Canonical remote (default: origin)", required: false },
                { name: "move-project-id", type: "STRING", description: "Move existing project with the same origin into this channel", required: false },
              ],
            },
            { name: "unbind", type: "SUBCOMMAND", description: "Unbind this channel" },
            {
              name: "move", type: "SUBCOMMAND", description: "Move binding to another channel",
              subOptions: [
                { name: "to-channel", type: "CHANNEL", description: "Target channel", required: true },
                { name: "force", type: "BOOLEAN", description: "Force unbind target if bound", required: false },
              ],
            },
            { name: "list", type: "SUBCOMMAND", description: "List bound projects" },
            { name: "status", type: "SUBCOMMAND", description: "Show this project's status" },
          ],
        },
        
        // ── /task ──────────────────────────
        {
          name: "task",
          description: "Workspace lifecycle",
          dmPermission: false,
          options: [
            {
              name: "start", type: "SUBCOMMAND", description: "Start a new workspace thread",
              subOptions: [
                { name: "slug", type: "STRING", description: "Branch slug (English recommended)", required: false },
                { name: "base", type: "STRING", description: "Base branch (default: project main)", required: false },
                { name: "private", type: "BOOLEAN", description: "Create as private thread", required: false },
              ],
            },
            {
              name: "close", type: "SUBCOMMAND", description: "Close this workspace",
              subOptions: [
                { name: "force", type: "BOOLEAN", description: "Force close (ignore dirty/unpushed)", required: false },
                { name: "remove-worktree", type: "BOOLEAN", description: "Also remove worktree directory", required: false },
                { name: "remove-branch", type: "BOOLEAN", description: "Also delete branch", required: false },
              ],
            },
            {
              name: "reset", type: "SUBCOMMAND", description: "Reset workspace (recreate worktree)",
              subOptions: [
                { name: "allow-active", type: "BOOLEAN", description: "Allow reset from active status", required: false },
              ],
            },
            { name: "list", type: "SUBCOMMAND", description: "List workspaces" },
          ],
        },
        
        // ── /git ───────────────────────────
        {
          name: "git",
          description: "Direct git operations (parent-side, approval-gated)",
          dmPermission: false,
          options: [
            {
              name: "diff", type: "SUBCOMMAND", description: "Show worktree diff",
              subOptions: [
                { name: "from", type: "STRING", description: "Baseline ref (default: baseline_commit)", required: false },
                { name: "stat", type: "BOOLEAN", description: "Show stats only", required: false },
              ],
            },
            { name: "status", type: "SUBCOMMAND", description: "Show git status" },
            {
              name: "log", type: "SUBCOMMAND", description: "Show commit log",
              subOptions: [
                { name: "limit", type: "INTEGER", description: "Commit count (default 10)", required: false },
              ],
            },
            {
              name: "commit", type: "SUBCOMMAND", description: "Make a commit",
              subOptions: [
                { name: "message", type: "STRING", description: "Commit message", required: true },
                { name: "all", type: "BOOLEAN", description: "Stage all changes", required: false },
              ],
            },
            {
              name: "push", type: "SUBCOMMAND", description: "Push current branch (approval required)",
              subOptions: [
                { name: "remote", type: "STRING", description: "Remote (default: canonical)", required: false },
              ],
            },
            {
              name: "force-push", type: "SUBCOMMAND", description: "Force push (high risk)",
              subOptions: [
                { name: "remote", type: "STRING", description: "Remote", required: false },
              ],
            },
          ],
        },
        
        // ── /approval ──────────────────────
        {
          name: "approval",
          description: "Approval management",
          dmPermission: false,
          options: [
            { name: "history", type: "SUBCOMMAND", description: "Show recent approvals" },
            {
              name: "grant", type: "SUBCOMMAND", description: "Pre-approve a later action",
              subOptions: [
                { name: "action", type: "STRING", description: "Action name", required: true },
                { name: "scope", type: "STRING", description: "action_only | exact_args | target_ref", required: true, choices: [
                  { name: "Action only", value: "action_only" },
                  { name: "Exact args", value: "exact_args" },
                  { name: "Target ref", value: "target_ref" },
                ]},
                { name: "duration-min", type: "INTEGER", description: "Duration in minutes", required: true },
                { name: "target", type: "STRING", description: "Target ref (for target_ref scope)", required: false },
              ],
            },
            {
              name: "revoke", type: "SUBCOMMAND", description: "Revoke a grant",
              subOptions: [
                { name: "id", type: "STRING", description: "Grant id", required: true },
              ],
            },
            { name: "list-grants", type: "SUBCOMMAND", description: "List active grants" },
          ],
        },
        
        // ── /guild ──────────────────────────
        {
          name: "guild",
          description: "Guild whitelist management (owner only)",
          dmPermission: false,
          options: [
            { name: "allow", type: "SUBCOMMAND", description: "Add current guild to whitelist" },
            { name: "revoke", type: "SUBCOMMAND", description: "Remove current guild" },
            { name: "list", type: "SUBCOMMAND", description: "List allowed guilds" },
          ],
        },
        
        // ── /collaborator ───────────────────
        {
          name: "collaborator",
          description: "Manage collaborators",
          dmPermission: false,
          options: [
            {
              name: "add", type: "SUBCOMMAND", description: "Add a collaborator",
              subOptions: [
                { name: "user", type: "USER", description: "User", required: true },
                { name: "role", type: "STRING", description: "Role", required: true, choices: [
                  { name: "Viewer", value: "viewer" },
                  { name: "Contributor", value: "contributor" },
                ]},
                { name: "note", type: "STRING", description: "Optional note", required: false },
              ],
            },
            {
              name: "remove", type: "SUBCOMMAND", description: "Remove a collaborator",
              subOptions: [
                { name: "user", type: "USER", description: "User", required: true },
              ],
            },
            { name: "list", type: "SUBCOMMAND", description: "List collaborators" },
          ],
        },
        
        // ── /pi ──────────────────────────────
        {
          name: "pi",
          description: "pi runtime controls",
          dmPermission: false,
          options: [
            { name: "cancel", type: "SUBCOMMAND", description: "Cancel current job in this workspace" },
            {
              name: "mode", type: "SUBCOMMAND", description: "Switch pi runtime mode",
              subOptions: [
                { name: "kind", type: "STRING", description: "Mode kind", required: true, choices: [
                  { name: "Steering: all", value: "steering.all" },
                  { name: "Steering: after-current-tool", value: "steering.after_current_tool" },
                  { name: "Steering: block", value: "steering.block" },
                  { name: "Interrupt: wait", value: "interrupt.wait" },
                  { name: "Interrupt: always", value: "interrupt.always" },
                ]},
              ],
            },
          ],
        },
        
        // ── /logs (read-only diagnostics) ───
        {
          name: "logs",
          description: "Show recent log lines for this workspace",
          dmPermission: false,
          options: [
            { name: "lines", type: "INTEGER", description: "Line count (default 30, max 200)", required: false },
            { name: "level", type: "STRING", description: "Min level", required: false, choices: [
              { name: "trace", value: "trace" },
              { name: "debug", value: "debug" },
              { name: "info", value: "info" },
              { name: "warn", value: "warn" },
              { name: "error", value: "error" },
            ]},
          ],
        },
      ];
    },
    
    async registerIfChanged({ client, settings, db, auditContext }): Promise<...> {
      const definitions = this.build();
      const regMode = opts.config.discord.commandRegistration;     // "global" | "guild_scoped"
      const allowedGuildIds = JSON.parse(settings.get("allowed_guild_ids") ?? "[]");
      
      // /pair는 DM owner bootstrap을 위해 항상 global command로 등록한다.
      const globalDefs = definitions.filter((d) => d.name === "pair");
      const guildDefs = regMode === "global"
        ? definitions
        : definitions.filter((d) => d.name !== "pair");
      
      const globalHash = createHash("sha256")
        .update(JSON.stringify(globalDefs, replaceUndefinedRecursive))
        .digest("hex");
      const guildHash = createHash("sha256")
        .update(JSON.stringify(guildDefs, replaceUndefinedRecursive))
        .digest("hex");
      
      const previousGlobalHash = settings.get("last_command_hash_global");
      const previousGuildHash = settings.get("last_command_hash_guild");
      let registered = false;
      
      try {
        if (previousGlobalHash !== globalHash) {
          const builtGlobal = globalDefs.map(toDiscordJsCommand);
          // global command set은 전체 global command set을 대체하므로 pi-via-discord가 관리하는 global command는 /pair만 둔다.
          await client.raw.application!.commands.set(builtGlobal);
          registered = true;
        }
        
        if (regMode === "global") {
          if (previousGuildHash !== guildHash) {
            const builtAll = guildDefs.map(toDiscordJsCommand);
            await client.raw.application!.commands.set(builtAll);
            registered = true;
          }
        } else if (previousGuildHash !== guildHash) {
          const builtGuild = guildDefs.map(toDiscordJsCommand);
          for (const gid of allowedGuildIds) {
            const guild = await client.raw.guilds.fetch(gid);
            await guild.commands.set(builtGuild);
          }
          registered = true;
        }
      } catch (err) {
        throw new CommandRegistrationFailed(`registration failed: ${err}`);
      }
      
      if (registered) {
        db.withAuditContext(auditContext, () => {
          settings.set("last_command_hash_global", globalHash);
          settings.set("last_command_hash_guild", guildHash);
          settings.set("last_command_registered_at", new Date().toISOString());
        });
      }
      
      return {
        registered,
        changed: registered,
        commandCount: definitions.length,
      };
    },
  };
}

function replaceUndefinedRecursive(_key: string, value: any): any {
  if (value === undefined) return null;
  return value;
}
```

#### guild_scoped vs global

- `global`: Discord 캐시 propagation 시간 최대 1시간. 한 번 등록하면 모든 guild에 자동.
- `guild_scoped`: 즉시 반영. 단, 새 guild 추가 시 매번 register 필요.

확정 default: `guild_scoped` (즉시 반영 + allowed_guild_ids만으로 제한). `global` registration은 이 최종 설계의 기본 경로가 아니며 설계 변경 없이 default로 사용할 수 없다.

단, `/pair`는 DM에서 ownerless 상태에서도 동작해야 하므로 `guild_scoped` 모드에서도 `/pair`만은 global command로 별도 등록한다. 즉 등록은 두 묶음으로 나뉜다.

```txt
global: /pair
guild_scoped allowed guilds: /info, /project, /task, /git, /approval, /guild, /collaborator, /pi, /logs
```

`last_command_hash`도 `last_command_hash_global`과 `last_command_hash_guild`를 분리한다. 그렇지 않으면 DM 전용 `/pair`가 guild-scoped 등록 경로에서 누락된다.

주의: Discord global command registration은 `application.commands.set()`가 전체 global command set을 대체한다. `guild_scoped` 모드에서는 global set에 `/pair`만 관리하고, guild set에는 `/pair`를 제외한 나머지를 관리한다. `global` 모드에서는 전체 command set을 global로 관리하므로 별도 split을 하지 않는다.

### 4.3 OutboxSender

§09 최종 기준으로 `OutboxService.markSent()`는 DB에 sent status/time과 `discord_message_id`를 저장한다. 동시에 `ReplyRenderer.notifySent(outboxRowId, sentInfo)` callback으로 실행 중 ReplyState를 갱신한다.

`markFailed()`는 retry limit 전까지 row를 `pending` 상태로 유지하고 `attempts`, `last_error`만 갱신한다. `config.discord.outboxMaxAttempts`에 도달한 경우에만 `failed`로 전이한다. edit row가 최종 실패하면 `ReplyRenderer.notifyEditFailed()`를 호출해 새 continuation fallback을 만든다.

```typescript
export function createOutboxSender(opts): OutboxSender {
  let running = false;
  let pollTimer: NodeJS.Timeout | null = null;
  const stats = { sent: 0, failed: 0, queued: 0 };
  
  async function drain() {
    if (!running) return;
    const pending = opts.outbox.findPending({ limit: 20 });
    stats.queued = pending.length;
    
    for (const row of pending) {
      try {
        const result = await processRow(row);
        if (result.kind === "sent") {
          opts.outbox.markSent(row.id, { discordMessageId: result.discordMessageId, sentAt: new Date().toISOString() });
          opts.replyRenderer.notifySent?.(row.id, { discordMessageId: result.discordMessageId, threadId: row.threadId });
          stats.sent += 1;
        } else if (result.kind === "edited") {
          // edit 결과는 새 message id 없음. row를 sent로 마킹.
          opts.outbox.markSent(row.id, { discordMessageId: result.targetMessageId, sentAt: new Date().toISOString() });
          stats.sent += 1;
        } else if (result.kind === "skipped") {
          // ignored (e.g. thread deleted). cancel.
          opts.outbox.cancel(row.id, result.reason);
        }
      } catch (err: any) {
        const failed = opts.outbox.markFailed(row.id, String(err.message ?? err));
        stats.failed += 1;
        opts.logger.error({ err, rowId: row.id, kind: row.kind, attempts: failed.attempts }, "outbox send failed");
        
        // edit인 경우 retry limit 도달 후 fallback.
        if (row.kind === "continuation" && failed.terminal) {
          const payload = JSON.parse(row.payloadJson);
          if (payload.refKind === "edit_in_progress" || payload.refKind === "edit_finalize_primary") {
            opts.replyRenderer.notifyEditFailed?.(payload.jobId, String(err.message ?? err));
          }
        }
      }
    }
  }
  
  async function processRow(row: OutboxRow): Promise<ProcessResult> {
    const payload = JSON.parse(row.payloadJson);
    
    // Thread 존재 확인.
    let channel: any;
    try {
      channel = await opts.client.raw.channels.fetch(row.threadId);
    } catch (err: any) {
      if (err?.code === 10003 /* Unknown Channel */) {
        return { kind: "skipped", reason: "channel_not_found" };
      }
      throw err;
    }
    
    if (!channel || !channel.isTextBased()) {
      return { kind: "skipped", reason: "not_text_channel" };
    }
    
    // Archived thread는 unarchive 시도.
    if (channel.archived) {
      try {
        await channel.setArchived(false);
      } catch { /* 무시 */ }
    }
    
    // payload.refKind 분기.
    switch (payload.refKind ?? row.kind) {
      case "edit_in_progress":
      case "edit_finalize_primary":
      case "edit_final": {
        const msg = await channel.messages.fetch(payload.targetMessageId).catch(() => null);
        if (!msg) {
          return { kind: "skipped", reason: "target_message_missing" };
        }
        await msg.edit({
          content: payload.text,
          allowedMentions: payload.allowedMentions,
          embeds: payload.embeds ?? [],
          components: payload.components ?? [],
        });
        return { kind: "edited", targetMessageId: payload.targetMessageId };
      }
      
      case "send_continuation":
      case "send_continuation_after_edit_failure":
      case "send_final_new": {
        const msg = await channel.send({
          content: payload.text,
          allowedMentions: payload.allowedMentions,
          embeds: payload.embeds ?? [],
          components: payload.components ?? [],
          reply: payload.refMessageId ? { messageReference: payload.refMessageId, failIfNotExists: false } : undefined,
        });
        return { kind: "sent", discordMessageId: msg.id };
      }
      
      case "in_progress_initial": {
        const msg = await channel.send({
          content: payload.text,
          allowedMentions: payload.allowedMentions,
          embeds: [],
          components: [],
        });
        return { kind: "sent", discordMessageId: msg.id };
      }
      
      // approval payload는 별도 building helper.
      default: {
        if (row.kind === "approval") {
          const built = buildApprovalDiscordMessage(payload);
          const msg = await channel.send(built);
          return { kind: "sent", discordMessageId: msg.id };
        }
        if (row.kind === "adopt_confirm") {
          const built = buildAdoptConfirmMessage(payload);
          const msg = await channel.send(built);
          return { kind: "sent", discordMessageId: msg.id };
        }
        if (row.kind === "reminder") {
          const built = buildReminderMessage(payload);
          const msg = await channel.send(built);
          return { kind: "sent", discordMessageId: msg.id };
        }
        if (row.kind === "system_notice") {
          const text = renderTemplate(payload.templateId, payload.args ?? {}, opts.config.locale);
          const msg = await channel.send({
            content: text,
            allowedMentions: payload.allowedMentions ?? { parse: [], users: [], roles: [] },
          });
          return { kind: "sent", discordMessageId: msg.id };
        }
        return { kind: "skipped", reason: "unknown_kind" };
      }
    }
  }
  
  return {
    start() {
      running = true;
      const poll = () => {
        if (!running) return;
        drain().catch((err) => opts.logger.error({ err }, "outbox drain failed")).finally(() => {
          if (running) {
            pollTimer = setTimeout(poll, opts.pollIntervalMs ?? 500);
          }
        });
      };
      poll();
    },
    stop() {
      running = false;
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = null;
    },
    async drainNow() {
      await drain();
      return { sent: stats.sent, failed: stats.failed, skipped: 0 };
    },
    stats() { return { ...stats }; },
  };
}
```

#### Component customId nonce policy

§08 revised 기준으로 approval/adopt/external-change button은 모두 nonce를 포함한다.

```txt
approval:<approval_id>:<nonce>:<approve|deny|expand>
adopt:<adopt_id>:<nonce>:<start|ignore>
external_change:<approval_id>:<nonce>:<proceed|abort>
```

`external_change`는 별도 workspace-id button이 아니라 approval row를 재사용한다. 따라서 Discord layer는 customId를 해석하지 않고 그대로 `ApprovalService.handleButtonInteraction()`에 전달한다.

#### Approval message 구성

```typescript
function buildApprovalDiscordMessage(payload: any): any {
  const customIdBase = `approval:${payload.approvalId}:${payload.nonce}`;
  return {
    content: payload.text ?? renderTemplate("approval.body", payload.args, "ko"),
    allowedMentions: payload.allowedMentions ?? { parse: [], users: [], roles: [] },
    embeds: [
      {
        title: `🛡 Approval required (${payload.risk})`,
        description: payload.reason,
        fields: [
          { name: "Action", value: payload.action, inline: true },
          { name: "Target", value: payload.targetRef ?? "(none)", inline: true },
          { name: "Timeout", value: `<t:${Math.floor(new Date(payload.timeoutAt).getTime() / 1000)}:F>`, inline: false },
          { name: "Fingerprint", value: `\`${payload.fingerprint.slice(0, 16)}\``, inline: true },
        ],
        color: payload.risk === "critical" ? 0xff0000 : payload.risk === "high" ? 0xff9900 : 0xffd700,
        footer: { text: payload.isResume ? "Resumed from previous session" : "" },
      },
    ],
    components: [
      {
        type: 1,           // ActionRow
        components: [
          { type: 2, custom_id: `${customIdBase}:approve`, label: "Approve", style: 3 /* SUCCESS */ },
          { type: 2, custom_id: `${customIdBase}:deny`, label: "Deny", style: 4 /* DANGER */ },
          { type: 2, custom_id: `${customIdBase}:expand`, label: "Details", style: 2 /* SECONDARY */ },
        ],
      },
    ],
  };
}
```

(discord.js의 SlashCommandBuilder 대신 raw JSON 사용. 더 가볍고 hash 계산이 직관적.)

### 4.4 CatchupWorker

```typescript
export function createCatchupWorker(opts): CatchupWorker {
  return {
    async catchup({ items, messagePipeline }) {
      let fetched = 0;
      let lostByCap = 0;
      const cap = opts.config.discord.catchupCapPerThread ?? 500;
      
      for (const item of items) {
        try {
          const channel = await opts.client.raw.channels.fetch(item.threadId);
          if (!channel || !channel.isTextBased()) continue;
          
          // Discord REST: GET /channels/{channel}/messages?after=<snowflake>
          // discord.js: channel.messages.fetch({ after: ..., limit: 100 }).
          
          // storage는 ADR-016 기준 zero-padded 19자리 snowflake를 보관한다.
          // Discord REST `after`에는 원본 numeric string 형식이 필요하므로 leading zero를 제거한다.
          let after = unpadSnowflake(item.lastSeenSnowflake);
          let totalFetched = 0;
          while (totalFetched < cap) {
            const batch = await channel.messages.fetch({ after, limit: 100 });
            if (batch.size === 0) break;
            
            // sort oldest first (Discord returns newest first).
            const sorted = [...batch.values()].sort((a, b) => compareSnowflake(a.id, b.id));
            
            for (const msg of sorted) {
              if (totalFetched >= cap) {
                lostByCap += 1;
                break;
              }
              
              // 우리 IncomingMessage 형식으로 변환 후 pipeline.ingest 호출.
              const incoming = { ...this.toIncomingMessage(msg), source: "catchup" as const };
              await messagePipeline.ingest(incoming);
              totalFetched += 1;
            }
            
            after = sorted[sorted.length - 1].id;
          }
          
          fetched += totalFetched;
          if (totalFetched > 0) {
            opts.logger.info({ threadId: item.threadId, count: totalFetched }, "catchup fetched");
          }
        } catch (err) {
          opts.logger.error({ err, threadId: item.threadId }, "catchup failed for thread");
        }
      }
      
      opts.metrics.counter("catchup.messages_total").inc(fetched);
      if (lostByCap > 0) {
        opts.metrics.counter("catchup.lost_by_cap_total").inc(lostByCap);
        opts.logger.warn({ lostByCap }, "catchup hit per-thread cap");
      }
      
      return { fetched, lostByCap };
    },
    
    toIncomingMessage(msg: Message): IncomingMessage {
      const channel = msg.channel;
      const isThread = channel.isThread();
      return {
        messageId: msg.id,
        channelId: msg.channelId,
        channelType: isThread
          ? (channel.parent?.type === ChannelType.GuildForum ? "FORUM_POST" :
             channel.type === ChannelType.PrivateThread ? "THREAD_PRIVATE" : "THREAD_PUBLIC")
          : (channel.type === ChannelType.DM ? "DM" : "TEXT"),
        parentChannelId: isThread ? (channel.parentId ?? null) : null,
        threadName: isThread ? channel.name : undefined,
        guildId: msg.guildId,
        authorId: msg.author.id,
        isBot: msg.author.bot,
        isWebhook: !!msg.webhookId,
        content: msg.content,
        attachments: [...msg.attachments.values()].map((a) => ({
          id: a.id,
          filename: a.name ?? "file",
          contentType: a.contentType ?? null,
          size: a.size,
          url: a.url,
          proxyUrl: a.proxyURL,
        })),
        mentionsBot: msg.mentions.users.has(opts.client.userId ?? ""),
        forumTags: isThread && channel.parent?.type === ChannelType.GuildForum
          ? resolveForumTagNames(channel)
          : undefined,
      };
    },
  };
}

function resolveForumTagNames(thread: any): string[] | undefined {
  const parent = thread.parent;
  if (!parent || parent.type !== ChannelType.GuildForum) return undefined;
  const available = parent.availableTags ?? [];
  const byId = new Map(available.map((t: any) => [t.id, t.name]));
  return (thread.appliedTags ?? []).map((id: string) => byId.get(id) ?? id);
}

function compareSnowflake(a: string, b: string): number {
  const aa = BigInt(a);
  const bb = BigInt(b);
  return aa < bb ? -1 : aa > bb ? 1 : 0;
}

function unpadSnowflake(id: string): string {
  const s = id.replace(/^0+/, "");
  return s.length > 0 ? s : "0";
}
```

### 4.5 PresenceManager

```typescript
export function createPresenceManager(opts): PresenceManager {
  let lastUpdate = 0;
  let pendingUpdate: any = null;
  let timer: NodeJS.Timeout | null = null;
  const minIntervalMs = opts.config.discord.presenceMinIntervalMs ?? 60_000;
  
  function applyPresence(info: any) {
    const statusText = info.degraded
      ? `⚠ degraded (jobs=${info.runningJobs}/${info.activeWorkspaces})`
      : info.runningJobs > 0
        ? `🛠 ${info.runningJobs} running · ${info.activeWorkspaces} ws`
        : info.pendingApprovals > 0
          ? `⏳ ${info.pendingApprovals} pending approval`
          : `▶ ${info.activeWorkspaces} workspaces`;
    
    opts.client.raw.user?.setPresence({
      activities: [{ name: statusText, type: ActivityType.Custom, state: statusText }],
      status: info.degraded ? "idle" : "online",
    });
    lastUpdate = Date.now();
    pendingUpdate = null;
  }
  
  return {
    update(opts2) {
      const now = Date.now();
      if (now - lastUpdate >= minIntervalMs) {
        applyPresence(opts2);
        return;
      }
      // Coalesce: 가장 최근 값 보관, 다음 가능 시점에 적용.
      pendingUpdate = opts2;
      if (timer) return;
      const waitMs = minIntervalMs - (now - lastUpdate);
      timer = setTimeout(() => {
        timer = null;
        if (pendingUpdate) applyPresence(pendingUpdate);
      }, waitMs);
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
      pendingUpdate = null;
    },
  };
}
```

### 4.6 InteractionDispatcher

```typescript
export function createInteractionDispatcher(opts): InteractionDispatcher {
  let running = false;
  
  async function handle(interaction: Interaction): Promise<void> {
    try {
      if (interaction.isChatInputCommand()) {
        await handleSlashCommand(interaction);
      } else if (interaction.isButton()) {
        await handleButton(interaction);
      }
    } catch (err: any) {
      opts.logger.error({ err, interactionId: interaction.id, type: interaction.type }, "interaction dispatch error");
      if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
        try {
          await interaction.reply({ content: `Internal error: ${err.message ?? "unknown"}`, ephemeral: true });
        } catch { /* 무시 */ }
      } else if (interaction.deferred) {
        try {
          await interaction.editReply({ content: `Internal error: ${err.message ?? "unknown"}` });
        } catch { /* 무시 */ }
      }
    }
  }
  
  async function handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    // 1) Authorize.
    const authz = opts.pairing.authorize(interaction.user.id, interaction.guildId);
    
    // pair 명령은 unpaired 상태에서도 허용 (DM).
    const fullName = interaction.commandName + (interaction.options.getSubcommand(false) ? `.${interaction.options.getSubcommand()}` : "");
    if (interaction.commandName === "pair") {
      // DM only enforce는 dmPermission 설정으로 Discord 측에서 제한. 추가 검사:
      if (interaction.guildId !== null) {
        await interaction.reply({ content: "Use this command in DMs only.", ephemeral: true });
        return;
      }
      // PairingService 직접 호출.
      const code = interaction.options.getString("code", true);
      const result = opts.pairing.tryClaimWithCode(code, { userId: interaction.user.id, guildId: null }, { source: "discord_command", actor: interaction.user.id });
      await interaction.reply({ content: result.ok ? `Paired as owner.` : `Failed: ${result.reason}`, ephemeral: true });
      return;
    }
    
    if (!authz.authorized) {
      await interaction.reply({ content: "Not authorized.", ephemeral: true });
      return;
    }
    
    // 2) Defer 결정 (1500ms 임계).
    const handler = opts.commandHandlers[fullName] ?? opts.commandHandlers[interaction.commandName];
    if (!handler) {
      await interaction.reply({ content: `Unknown command: ${fullName}`, ephemeral: true });
      return;
    }
    
    // 3) Defer 자동 적용 (대부분의 handler가 1.5초 초과 가능).
    if (!interaction.replied && !interaction.deferred) {
      try {
        await interaction.deferReply({ ephemeral: handler.ephemeralByDefault ?? false });
      } catch (err) {
        opts.logger.warn({ err, fullName }, "defer failed");
        return;
      }
    }
    
    // 4) Handler 호출.
    await handler({ interaction, services: opts });
  }
  
  async function handleButton(interaction: ButtonInteraction): Promise<void> {
    const customId = interaction.customId;
    
    // Defer (ephemeral followUp 가능하게).
    if (!interaction.replied && !interaction.deferred) {
      try {
        await interaction.deferReply({ ephemeral: true });
      } catch { /* 무시 */ }
    }
    
    const result = await opts.approval.handleButtonInteraction({
      customId,
      interactionToken: interaction.id,
      clickedBy: interaction.user.id,
      messageId: interaction.message.id,
    });
    
    try {
      await interaction.editReply({ content: result.replyText });
    } catch (err) {
      opts.logger.warn({ err }, "editReply failed");
    }
  }
  
  return {
    start() {
      if (running) return;
      running = true;
      opts.client.raw.on("interactionCreate", handle);
    },
    stop() {
      running = false;
      opts.client.raw.off("interactionCreate", handle);
    },
  };
}
```

#### Defer 정책

- ChatInput command: handler 호출 전에 항상 `deferReply({ ephemeral: handler.ephemeralByDefault ?? false })`를 호출한다. handler는 직접 `reply()`를 호출하지 않고 `editReply()` 또는 follow-up helper만 사용한다.
- Button: 항상 `deferReply({ ephemeral: true })`를 호출한다. 결과 text는 `editReply()`로 보낸다.
- Modal submit도 같은 button 정책을 따른다.
- 1500ms 안에 ack를 보내야 하므로 defer 실패 시 handler를 실행하지 않는다.

### 4.7 MessageDispatcher

```typescript
export function createMessageDispatcher(opts): MessageDispatcher {
  let running = false;
  
  async function onCreate(msg: Message): Promise<void> {
    try {
      const incoming = toIncomingMessage(msg);
      await opts.pipeline.ingest(incoming);
    } catch (err) {
      opts.logger.error({ err, messageId: msg.id }, "ingest failed");
    }
  }
  
  async function onUpdate(_oldMsg: Message | PartialMessage, newMsg: Message | PartialMessage): Promise<void> {
    if (newMsg.partial) {
      try { await newMsg.fetch(); } catch { return; }
    }
    if (!(newMsg instanceof Message)) return;
    
    try {
      const incoming = toIncomingMessage(newMsg);
      await opts.pipeline.ingestUpdate(incoming);
    } catch (err) {
      opts.logger.error({ err, messageId: newMsg.id }, "update failed");
    }
  }
  
  async function onDelete(msg: Message | PartialMessage): Promise<void> {
    try {
      await opts.pipeline.ingestDelete({ messageId: msg.id, channelId: msg.channelId });
    } catch (err) {
      opts.logger.error({ err, messageId: msg.id }, "delete failed");
    }
  }
  
  return {
    start() {
      if (running) return;
      running = true;
      opts.client.raw.on("messageCreate", onCreate);
      opts.client.raw.on("messageUpdate", onUpdate);
      opts.client.raw.on("messageDelete", onDelete);
    },
    stop() {
      running = false;
      opts.client.raw.off("messageCreate", onCreate);
      opts.client.raw.off("messageUpdate", onUpdate);
      opts.client.raw.off("messageDelete", onDelete);
    },
  };
}
```

### 4.8 Thread create helper

§05의 `createThread` callback이 이를 사용:

```typescript
async function createThread(opts: {
  parentChannelId: string;
  name: string;
  type: "PUBLIC" | "PRIVATE";
  autoArchiveMinutes: number;
  client: DiscordClient;
}): Promise<{ threadId: string; threadName: string }> {
  const parent = await opts.client.raw.channels.fetch(opts.parentChannelId);
  if (!parent) {
    throw new ThreadCreationFailed("parent channel not found");
  }
  const isForum = (parent as any).type === ChannelType.GuildForum;
  const isText = typeof (parent as any).isTextBased === "function" && (parent as any).isTextBased();
  if (!isForum && !isText) {
    throw new ThreadCreationFailed("parent not a text or forum channel");
  }
  
  // 권한 검사: discord.js의 permissionsFor.
  const me = (parent as any).guild.members.me;
  const required = ["CreatePublicThreads"];
  if (opts.type === "PRIVATE") required.push("CreatePrivateThreads");
  required.push("SendMessagesInThreads");
  
  const missing = required.filter((perm) => !(parent as any).permissionsFor(me).has(perm));
  if (missing.length > 0) {
    throw new PermissionDenied(`missing permissions: ${missing.join(", ")}`);
  }
  
  if (isForum) {
    // Forum post 생성 (별도 API).
    const post = await (parent as any).threads.create({
      name: opts.name,
      autoArchiveDuration: opts.autoArchiveMinutes,
      message: { content: "Workspace started by pi-via-discord." },
    });
    return { threadId: post.id, threadName: post.name };
  }
  
  // Regular text channel thread.
  const thread = await (parent as any).threads.create({
    name: opts.name,
    autoArchiveDuration: opts.autoArchiveMinutes,
    type: opts.type === "PRIVATE" ? ChannelType.PrivateThread : ChannelType.PublicThread,
  });
  return { threadId: thread.id, threadName: thread.name };
}
```

#### Permission constants

실제 구현은 문자열 배열이 아니라 `PermissionFlagsBits.CreatePublicThreads`, `CreatePrivateThreads`, `SendMessagesInThreads`, `SendMessages`를 사용한다. 문자열은 spec 설명용이다.

### 4.9 DM channel (owner)

```typescript
async function sendDmToOwner(opts: { client: DiscordClient; ownerId: string; content: string }): Promise<void> {
  const owner = await opts.client.raw.users.fetch(opts.ownerId);
  const dm = await owner.createDM();
  await dm.send({ content: opts.content, allowedMentions: { parse: [] } });
}
```

recovery 단계의 pendingOwnerDms는 이 helper 사용. §14 §4.2.15 ready_handshake.

### 4.10 Locale resolution

discord.js는 `interaction.locale`로 사용자의 Discord client locale을 제공. 우리 i18n 시스템에 mapping:

```typescript
function discordLocaleToOurs(locale: string): "ko" | "en" {
  // ko, ko-KR → ko
  // en, en-US, en-GB → en
  // 그 외 → en (default).
  if (locale.startsWith("ko")) return "ko";
  if (locale.startsWith("en")) return "en";
  return opts.config.locale.default ?? "en";
}
```

slash command response, system_notice 등에 적용. outbox payload에 locale을 포함시키거나 sender가 user를 lookup해 사용.

DM의 경우 owner의 locale은 별도로 fetch 필요. 단순화: pairing 시 settings에 owner locale 저장.

### 4.11 Guild create/delete

```typescript
private async handleGuildCreate(guild: any): Promise<void> {
  this.guildCache.set(guild.id, {
    id: guild.id,
    name: guild.name,
    ownerUserId: null,
    channels: guild.channels.cache.size,
    joinedAt: new Date().toISOString(),
  });
  
  this.emit("guild_join", this.guildCache.get(guild.id)!);
  
  // auto_first_guild pairing check (§03 §4.3).
  if (!this.pairing.isPaired() && this.config.pairing.autoEnrollFirstGuild) {
    try {
      const ownerId = guild.ownerId ?? (await guild.fetchOwner()).user.id;
      const result = this.pairing.tryAutoPairOnFirstGuild(guild.id, ownerId, { source: "system", actor: "system" });
      if (result.paired) {
        this.logger.info({ guildId: guild.id, ownerId }, "auto-paired");
      }
    } catch (err) {
      this.logger.warn({ err, guildId: guild.id }, "auto-pair failed");
    }
  }
}

private async handleGuildDelete(guild: any): Promise<void> {
  this.guildCache.delete(guild.id);
  this.emit("guild_leave", guild.id);
  // workspaces 자동 정리 안 함 — 사용자가 의도적으로 kick했을 수도, 일시 해제일 수도.
  // 다음 시작에서 thread fetch 실패 시 orphaned로 marking.
}
```

## 5. 외부 의존성

- `discord.js@^14`
- `@discordjs/builders`, `@discordjs/rest` (discord.js 14에 포함)
- `@pi-via-discord/storage` — SettingsRepo, OutboxRepo, AuditContext.
- `@pi-via-discord/config` — Config.
- `@pi-via-discord/observability` — Logger, MetricsRegistry.
- 내부: PairingService, ProjectService, WorkspaceService, ApprovalService, JobDispatcher, OutboxService, ReplyRenderer, MessagePipeline.

## 6. 에러 처리

```typescript
export class DiscordError extends BaseError {}
export class GatewayConnectionFailed extends DiscordError {}
export class CommandRegistrationFailed extends DiscordError {}
export class ThreadCreationFailed extends DiscordError {}
export class PermissionDenied extends DiscordError {}
export class RateLimitExhausted extends DiscordError {}
```

정책:

- gateway connection fail (login 30s timeout, 4014 disallowed intent) → exit 1, startup 단계에서 종료.
- 운영 중 reconnect 실패 5회 누적 → degraded presence + alert DM.
- command registration fail → log + degraded (사용자가 slash command 사용 불가, 그 외 정상).
- thread create fail → workspace.failed_create.
- send/edit rate limit → discord.js 내부 retry. 외부 노출은 metric만.
- DM 발신 실패 (사용자가 bot DM 차단) → log warn + 무시.

## 7. 동시성 정책

- discord.js의 event handler는 Node EventEmitter — single thread, sequential.
- outbox sender는 batch 처리. 한 row 처리 중 다른 row 안 만짐 (loop sequential).
- catchup worker는 thread별 sequential, thread 간 sequential.
- interaction handle은 동시 다수 가능 — 각 interaction은 별도 promise. handler 내부 race는 호출 service의 책임.

## 8. 테스트 전략

### Unit

- toIncomingMessage 변환 (forum tag, attachment, mentions).
- SlashCommandRegistry hash가 같은 정의 → 같은 hash.
- buildApprovalDiscordMessage의 customId 형식.
- defer 분기 (1500ms 안 처리 시 expired).

### Integration (fake Discord gateway)

- discord.js의 `MockClient` 사용 또는 직접 mock.
- gateway resume detection.
- outbox row → 실제 send / edit 호출 검증.
- catchup: 100개 메시지 batch fetch + cap 동작.
- button interaction → ApprovalService 호출.

### Live (manual)

- 실제 Discord bot으로 smoke test (CI 외).
- pairing handshake.
- /task start → thread 생성 → message → response.
- approval button click.

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- presence text의 부가 문장. Presence status enum은 §4.5를 따른다.
- approval embed color. Button custom id와 payload는 §08을 따른다.

### 설계 변경 필수

- intent 추가 (특히 privileged: MessageContent, GuildMembers).
- ack 시간 단축.
- catchup cap 대폭 증가 (rate limit 위험).
- outbox poll 짧게 (rate limit 위험).
- 4014 disallowed intent 시 자동 retry (의미 없음).
- shard 사용 (현재 정책: 1 shard만, single-gateway invariant).
- guild_scoped → global default 변경 (전파 시간 차이).
- DM permission 변경.

## 10. 설계서 cross-ref

- 설계서 §8.1 (Bot configuration): §2 client.
- 설계서 §8.2 (Single gateway invariant): §1 책임 (shard 1만).
- 설계서 §8.3 ~ §8.4 (Pairing handshake): §4.6 /pair handling.
- 설계서 §8.9 (Token rotation): §14 recovery + §4.1 disallowed_intent.
- 설계서 §10 (Channel mode): §4.7 thread/forum 인식.
- 설계서 §13 (Message handling): §4.7 dispatcher.
- 설계서 §21 (Gateway management): §4.1 connection lifecycle.
- 설계서 §21.3 (Snowflake catch-up): §4.4 CatchupWorker.
- 설계서 §21.5 (Slash command versioning): §4.2.
- 설계서 §22.3 (Presence): §4.5.

## 11. 변경 영향

- SlashCommandDefinition 변경: hash 자동 변경 → 다음 시작 시 재등록.
- intent 변경: Discord developer portal + bot 권한 검토.
- outbox payload format 변경: §09 (reply renderer) wiring.
- catchup 정책 변경: 사용자 데이터 손실 위험 — 신중.
- presence 정책 변경: rate limit 확인.
