import { z } from "zod";

const SnowflakeSchema = z
  .string()
  .regex(/^\d{17,20}$/, "must be a Discord snowflake (17-20 digits)");

const PairingConfigSchema = z.object({
  ownerUserId: SnowflakeSchema.optional(),
  autoEnrollFirstGuild: z.boolean().default(false),
  allowDmCode: z.boolean().default(true),
  dmCodeTtlMs: z.number().int().positive().default(300_000),
});

const PlatformConfigSchema = z.object({
  mode: z.enum(["windows-native", "wsl", "posix"]).default("windows-native"),
});

const SecurityConfigSchema = z.object({
  bannedRepoPathPrefixes: z
    .array(z.string().min(1))
    .default([
      "/etc",
      "/var",
      "/usr",
      "/bin",
      "/sbin",
      "/boot",
      "/sys",
      "/proc",
      "C:\\Windows",
      "C:\\Program Files",
      "C:\\Program Files (x86)",
    ]),
});

const BotIdentitySchema = z.object({
  name: z.string().min(1).default("pi-via-discord"),
  email: z.string().min(1).default("pi-via-discord@localhost"),
});

const DiscordUserMappingSchema = z.record(
  z.string(),
  z.object({ name: z.string().min(1), email: z.string().min(1) }),
);

const CommitTrailerSchema = z.object({
  enabled: z.boolean().default(false),
});

const GitConfigSchema = z.object({
  protectedBranches: z.array(z.string().min(1)).default(["main", "master"]),
  protectedBranchPolicy: z.enum(["block", "block_with_override"]).default("block_with_override"),
  commitAuthor: z.enum(["user", "bot", "discord_user"]).default("user"),
  botIdentity: BotIdentitySchema.default({}),
  discordUserMapping: DiscordUserMappingSchema.default({}),
  commitTrailer: CommitTrailerSchema.default({}),
  autoInitSubmodules: z.boolean().default(false),
});

const StorageConfigSchema = z.object({
  /** Absolute path to the SQLite file. Defaults to `${paths.home}/pi-via-discord.sqlite` if absent. */
  dbPath: z.string().min(1).optional(),
  /** Root directory for git worktrees. Defaults to `${paths.home}/worktrees`. */
  worktreeRoot: z.string().min(1).optional(),
  /** Root directory for quarantined worktrees. Defaults to `${paths.home}/quarantine`. */
  quarantineRoot: z.string().min(1).optional(),
  /** Application data root. Defaults to `${paths.home}`. */
  dataDir: z.string().min(1).optional(),
});

const WorkspaceConfigSchema = z.object({
  /** Global cap on (active + creating) workspaces. 0 disables the cap. */
  maxActive: z.number().int().nonnegative().default(0),
});

const ForumTagMappingSchema = z.object({
  enabled: z.boolean().default(false),
  tagToBaseBranch: z.record(z.string(), z.string().min(1)).default({}),
  defaultBaseBranch: z.string().min(1).optional(),
});

const ProjectConfigSchema = z.object({
  threadAutoArchiveMinutes: z
    .number()
    .int()
    .positive()
    .default(60 * 24 * 7),
  autoAdoptThread: z.boolean().default(false),
  forumTagMapping: ForumTagMappingSchema.default({}),
});

const HookNameSchema = z.enum(["pre-push", "pre-commit", "post-commit"]);

const GitHooksPolicySchema = z.object({
  hooksToInstall: z.array(HookNameSchema).default(["pre-push"]),
  installMode: z.enum(["prompt", "auto", "force", "disabled"]).default("auto"),
  failOpenOnError: z.boolean().default(false),
});

const PolicyConfigSchema = z.object({
  gitHooks: GitHooksPolicySchema.default({}),
});

const DiscordConfigSchema = z.object({
  token: z.string().min(1, "must be a non-empty Discord bot token"),
  applicationId: SnowflakeSchema,
  ownerUserId: SnowflakeSchema.optional(),
  /** docs/06-message-pipeline-spec.md §4.1 Phase 3. */
  messageContentMode: z.enum(["required", "mention_only", "slash_only"]).default("required"),
});

const ReactionaryShortSchema = z.object({
  enabled: z.boolean().default(true),
  maxLength: z.number().int().positive().default(6),
  patterns: z
    .array(z.string().min(1))
    .default([
      "ㅋㅋ",
      "ㅎㅎ",
      "ㅇㅋ",
      "ㄱㄷ",
      "굿",
      "감사",
      "ok",
      "okay",
      "thanks",
      "thx",
      "lol",
      "nice",
    ]),
});

const AttachmentBucketSchema = z.object({
  include: z.boolean(),
  maxBytes: z.number().int().nonnegative(),
});

const AttachmentToggleSchema = z.object({
  include: z.boolean(),
});

const MessageAttachmentsSchema = z.object({
  enabled: z.boolean().default(true),
  maxBytesPerMessage: z.number().int().positive().default(10_000_000),
  filenameMaxLen: z.number().int().positive().default(100),
  image: AttachmentBucketSchema.default({
    include: true,
    maxBytes: 5_000_000,
  }),
  text: AttachmentBucketSchema.default({
    include: true,
    maxBytes: 200_000,
  }),
  code: AttachmentBucketSchema.default({
    include: true,
    maxBytes: 200_000,
  }),
  vectorText: AttachmentToggleSchema.default({ include: false }),
  archive: AttachmentToggleSchema.default({ include: false }),
  binary: AttachmentToggleSchema.default({ include: false }),
});

const MessageConfigSchema = z.object({
  debounceMs: z.number().int().positive().default(1_500),
  maxBatchMessages: z.number().int().positive().default(20),
  maxBatchChars: z.number().int().positive().default(8_000),
  reactionaryShortIgnore: ReactionaryShortSchema.default({}),
  attachments: MessageAttachmentsSchema.default({}),
});

const NLConfigSchema = z.object({
  destructiveConfidenceMin: z.number().min(0).max(1).default(0.85),
  ambiguousFallback: z.enum(["raise_risk", "explain_only", "reject"]).default("explain_only"),
});

// docs/07-job-runtime-spec.md §4.14 — provider allowlist.
const PiConfigSchema = z.object({
  command: z.string().min(1).optional(),
  allowNpxFallback: z.boolean().default(false),
  tools: z.array(z.string().min(1)).default([]),
  extraExtensions: z.array(z.string().min(1)).default([]),
  /**
   * Names of pi extensions installed via `pi install npm:<pkg>`. Pi puts
   * the package in the system npm-global-root (`npm root -g` output), and
   * registers the name in `~/.pi/agent/settings.json` under `packages`.
   * Bootstrap resolves each name to its entry file (package.json#pi.extensions
   * or index.ts/.js) and passes it to pi children as `--extension <abs>`.
   *
   * This is the supported way to enable cross-workspace memory extensions
   * (pi-hermes-memory, pi-llm-wiki, etc.) without dropping DCR-004's
   * auto-discovery block: only the names listed here are loaded.
   *
   * Example:
   *   pi.userExtensions: ["pi-hermes-memory", "pi-llm-wiki"]
   */
  userExtensions: z.array(z.string().min(1)).default([]),
  /**
   * Absolute paths to additional pi skills (files or directories) the
   * dispatcher should pass to every pi child as `--skill <path>`. Tests
   * use this; production usually populates it via `userSkills` instead.
   */
  extraSkills: z.array(z.string().min(1)).default([]),
  /**
   * Names of pi skills installed in `~/.pi/agent/skills/<name>/SKILL.md`.
   * Tools like `graphify install --platform pi` install themselves here.
   * Bootstrap resolves each name to its SKILL.md path and passes it to
   * pi children as `--skill <abs>`. We keep `--no-skills` for auto-
   * discovery isolation; CLI-named `--skill` paths bypass that block
   * (verified in pi 0.74.0 resource-loader.js).
   *
   * Example:
   *   pi.userSkills: ["graphify"]
   */
  userSkills: z.array(z.string().min(1)).default([]),
  // DCR-004: user extension / skill auto-discovery는 항상 차단. 이전의 loadUserExtensions /
  // loadUserSkills 토글은 보안 모델 위반 가능성으로 제거됨.
  thinking: z.enum(["low", "medium", "high"]).optional(),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  readyTimeoutMs: z.number().int().positive().default(30_000),
  /** Provider env keys (e.g. OPENAI_API_KEY) the operator explicitly opted in. */
  providerEnvAllow: z.array(z.string().min(1)).default([]),
});

const WatchdogConfigSchema = z.object({
  idleMs: z.number().int().positive().default(120_000),
  hardMs: z
    .number()
    .int()
    .positive()
    .default(30 * 60 * 1000),
});

const RuntimeConfigSchema = z.object({
  cancelGraceMs: z.number().int().positive().default(5_000),
  watchdog: WatchdogConfigSchema.default({}),
  childEnvExtraAllow: z.array(z.string().min(1)).default([]),
  steeringMode: z.enum(["all", "after_current_tool", "block"]).default("all"),
  interruptMode: z.enum(["wait", "always"]).default("wait"),
  /**
   * How long a workspace's pi child can sit idle (no active job) before
   * the pool kills it. Pi persists session memory to disk per
   * `sessionDir`, so memory survives the kill — the next message
   * respawns pi with `--session <id>` and resumes from the JSONL. The
   * trade-off is: long idle = warm pi (fast follow-ups, more RAM), short
   * idle = colder restarts (5-10s spawn + resume cost, less RAM).
   *
   * Defaults to 4 hours — covers typical workday gaps without piling up
   * stale pi processes overnight. Set to 0 to disable idle-kill entirely
   * (rely solely on workspace-close + bot shutdown for cleanup).
   */
  piIdleKillMs: z
    .number()
    .int()
    .nonnegative()
    .default(4 * 60 * 60 * 1000),
});

const JobConfigSchema = z.object({
  globalConcurrentMutate: z.number().int().positive().default(4),
  globalConcurrentRead: z.number().int().positive().default(8),
  readLaneConcurrency: z.number().int().positive().default(2),
  maxQueuedPerWorkspace: z.number().int().positive().default(5),
});

// docs/08-approval-spec.md §4.3 — risk-tier timeouts (ms).
const ApprovalTimeoutsSchema = z.object({
  low: z.number().int().nonnegative().default(0),
  medium: z
    .number()
    .int()
    .positive()
    .default(30 * 60_000),
  high: z
    .number()
    .int()
    .positive()
    .default(2 * 60 * 60_000),
  critical: z
    .number()
    .int()
    .positive()
    .default(6 * 60 * 60_000),
});

const ApprovalConfigSchema = z.object({
  timeouts: ApprovalTimeoutsSchema.default({}),
  reminderIntervalMs: z
    .number()
    .int()
    .positive()
    .default(30 * 60_000),
});

// docs/09-reply-render-spec.md §3.4 — edit coalescing.
const ReplyCoalesceSchema = z.object({
  minIntervalMs: z.number().int().positive().default(1_000),
  maxBufferMs: z.number().int().positive().default(1_500),
  continuationThreshold: z.number().int().positive().default(1_900),
  finalFlushAlways: z.boolean().default(true),
});

const ReplyConfigSchema = z.object({
  coalesce: ReplyCoalesceSchema.default({}),
  showThinking: z.boolean().default(false),
});

const OutboxConfigSchema = z.object({
  maxRetries: z.number().int().nonnegative().default(3),
  pollIntervalMs: z.number().int().positive().default(500),
});

export const ConfigSchema = z.object({
  discord: DiscordConfigSchema,
  pi: PiConfigSchema.default({}),
  paths: z.object({
    home: z.string().min(1),
  }),
  pairing: PairingConfigSchema.default({}),
  platform: PlatformConfigSchema.default({}),
  security: SecurityConfigSchema.default({}),
  git: GitConfigSchema.default({}),
  storage: StorageConfigSchema.default({}),
  workspace: WorkspaceConfigSchema.default({}),
  project: ProjectConfigSchema.default({}),
  policy: PolicyConfigSchema.default({}),
  message: MessageConfigSchema.default({}),
  nl: NLConfigSchema.default({}),
  runtime: RuntimeConfigSchema.default({}),
  job: JobConfigSchema.default({}),
  approval: ApprovalConfigSchema.default({}),
  reply: ReplyConfigSchema.default({}),
  outbox: OutboxConfigSchema.default({}),
});

export type Config = z.infer<typeof ConfigSchema>;
