// Error hierarchy — docs/00-overview.md §9. External-environment errors
// (Discord API, filesystem, child process, network) must be wrapped in a
// subclass before propagating out of the package that observed them.

export interface BaseErrorOptions {
  readonly cause?: unknown;
  readonly context?: Readonly<Record<string, unknown>>;
}

/** Root of the error hierarchy. */
export class BaseError extends Error {
  readonly context: Readonly<Record<string, unknown>>;
  constructor(message: string, options: BaseErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.context = options.context ?? {};
  }
}

/** Retryable failure (rate limit, network blip). */
export class TransientError extends BaseError {}

/** Code, configuration, or input problem — retry is meaningless. */
export class PermanentError extends BaseError {}

/** Requires a user decision (dirty worktree, ambiguous binding, etc.). */
export class UserDataError extends BaseError {}

/** Should-never-happen failure. Process must exit with `INVARIANT_EXIT_CODE`. */
export class InvariantViolation extends BaseError {}

/** Linux `EX_SOFTWARE` — process exit code for `InvariantViolation`. */
export const INVARIANT_EXIT_CODE = 70 as const;

// Discord snowflake brand types — ADR-016. All IDs are 19-character zero-padded
// strings; compared and stored as `string`.

declare const __discordSnowflakeBrand: unique symbol;
export type DiscordSnowflake = string & { readonly [__discordSnowflakeBrand]: true };

export type DiscordUserId = DiscordSnowflake;
export type DiscordChannelId = DiscordSnowflake;
export type DiscordGuildId = DiscordSnowflake;
export type DiscordMessageId = DiscordSnowflake;
export type DiscordRoleId = DiscordSnowflake;
export type DiscordApplicationId = DiscordSnowflake;

// Internal ULID brand types — ADR-018. 26-character base32.

declare const __ulidBrand: unique symbol;
export type Ulid = string & { readonly [__ulidBrand]: true };

export type WorkspaceId = Ulid;
export type JobId = Ulid;
export type ApprovalId = Ulid;
export type OutboxId = Ulid;
export type InboxId = Ulid;
export type ProjectId = Ulid;
export type TaskThreadId = Ulid;
