// docs/10-discord-spec.md §4.2 — SlashCommandRegistry.
//
// Command definitions are shipped as plain JSON-able objects so we can pass
// them to `client.application.commands.set(...)` directly. We do NOT depend
// on discord.js's SlashCommandBuilder because the shape is upstream-stable
// and using the builder couples our spec to discord.js's option type enums.
//
// Type numbers come from Discord's docs:
//   https://discord.com/developers/docs/interactions/application-commands#application-command-object-application-command-option-type
//   SUB_COMMAND=1, SUB_COMMAND_GROUP=2, STRING=3, INTEGER=4, BOOLEAN=5,
//   USER=6, CHANNEL=7, ROLE=8, MENTIONABLE=9, NUMBER=10, ATTACHMENT=11.

const OPTION_TYPE = {
  SUB_COMMAND: 1,
  SUB_COMMAND_GROUP: 2,
  STRING: 3,
  INTEGER: 4,
  BOOLEAN: 5,
  USER: 6,
  CHANNEL: 7,
} as const;

export interface SlashCommandChoice {
  readonly name: string;
  readonly value: string | number;
}

export interface SlashCommandOption {
  readonly name: string;
  readonly description: string;
  readonly type: number;
  readonly required?: boolean;
  readonly choices?: readonly SlashCommandChoice[];
  readonly autocomplete?: boolean;
  readonly options?: readonly SlashCommandOption[];
}

export interface SlashCommandDefinition {
  readonly name: string;
  readonly description: string;
  readonly dmPermission?: boolean;
  readonly options?: readonly SlashCommandOption[];
}

/**
 * Full spec-defined command list (docs/10-discord-spec.md §4.2).
 *
 * Order matters only insofar as `/pair` is the lone DM-enabled command and
 * gets split into the "global" registration bucket; everything else lives in
 * the "guild_scoped" bucket. The split logic is in `registerSlashCommands`.
 */
export const SPEC_SLASH_COMMANDS: readonly SlashCommandDefinition[] = [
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
      {
        name: "code",
        type: OPTION_TYPE.STRING,
        description: "6-character pairing code",
        required: true,
      },
    ],
  },

  // ── /project ───────────────────────
  {
    name: "project",
    description: "Project binding management",
    dmPermission: false,
    options: [
      {
        name: "bind",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Bind this channel to a repo",
        options: [
          {
            name: "repo",
            type: OPTION_TYPE.STRING,
            description: "Repository path (default: cwd)",
          },
          { name: "name", type: OPTION_TYPE.STRING, description: "Project name" },
          {
            name: "remote",
            type: OPTION_TYPE.STRING,
            description: "Canonical remote (default: origin)",
          },
          {
            name: "move-project-id",
            type: OPTION_TYPE.STRING,
            description: "Move existing project with the same origin into this channel",
          },
          {
            name: "skip-validation",
            type: OPTION_TYPE.BOOLEAN,
            description: "Skip git repo + remote validation (use for local-only repos)",
          },
          {
            name: "create",
            type: OPTION_TYPE.BOOLEAN,
            description:
              "Create the repo directory if it doesn't exist (default false; protects from typos)",
          },
        ],
      },
      {
        name: "unbind",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Unbind this channel",
      },
      {
        name: "move",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Move binding to another channel",
        options: [
          {
            name: "to-channel",
            type: OPTION_TYPE.CHANNEL,
            description: "Target channel",
            required: true,
          },
          {
            name: "force",
            type: OPTION_TYPE.BOOLEAN,
            description: "Force unbind target if bound",
          },
        ],
      },
      { name: "list", type: OPTION_TYPE.SUB_COMMAND, description: "List bound projects" },
      {
        name: "status",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Show this project's status",
      },
    ],
  },

  // ── /task ──────────────────────────
  {
    name: "task",
    description: "Workspace lifecycle",
    dmPermission: false,
    options: [
      {
        name: "start",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Start a new workspace thread",
        options: [
          {
            name: "slug",
            type: OPTION_TYPE.STRING,
            description: "Branch slug (English recommended)",
          },
          {
            name: "base",
            type: OPTION_TYPE.STRING,
            description: "Base branch (default: project main)",
          },
          {
            name: "private",
            type: OPTION_TYPE.BOOLEAN,
            description: "Create as private thread",
          },
        ],
      },
      {
        name: "close",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Close this workspace",
        options: [
          {
            name: "force",
            type: OPTION_TYPE.BOOLEAN,
            description: "Force close (ignore dirty/unpushed)",
          },
          {
            name: "remove-worktree",
            type: OPTION_TYPE.BOOLEAN,
            description: "Also remove worktree directory",
          },
          {
            name: "remove-branch",
            type: OPTION_TYPE.BOOLEAN,
            description: "Also delete branch",
          },
        ],
      },
      {
        name: "reset",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Reset workspace (recreate worktree)",
        options: [
          {
            name: "allow-active",
            type: OPTION_TYPE.BOOLEAN,
            description: "Allow reset from active status",
          },
        ],
      },
      { name: "list", type: OPTION_TYPE.SUB_COMMAND, description: "List workspaces" },
    ],
  },

  // ── /git ───────────────────────────
  {
    name: "git",
    description: "Direct git operations (parent-side, approval-gated)",
    dmPermission: false,
    options: [
      {
        name: "diff",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Show worktree diff",
        options: [
          {
            name: "from",
            type: OPTION_TYPE.STRING,
            description: "Baseline ref (default: baseline_commit)",
          },
          {
            name: "stat",
            type: OPTION_TYPE.BOOLEAN,
            description: "Show stats only",
          },
        ],
      },
      { name: "status", type: OPTION_TYPE.SUB_COMMAND, description: "Show git status" },
      {
        name: "log",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Show commit log",
        options: [
          {
            name: "limit",
            type: OPTION_TYPE.INTEGER,
            description: "Commit count (default 10)",
          },
        ],
      },
      {
        name: "commit",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Make a commit",
        options: [
          {
            name: "message",
            type: OPTION_TYPE.STRING,
            description: "Commit message",
            required: true,
          },
          {
            name: "all",
            type: OPTION_TYPE.BOOLEAN,
            description: "Stage all changes",
          },
        ],
      },
      {
        name: "push",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Push current branch (approval required)",
        options: [
          {
            name: "remote",
            type: OPTION_TYPE.STRING,
            description: "Remote (default: canonical)",
          },
        ],
      },
      {
        name: "force-push",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Force push (high risk)",
        options: [{ name: "remote", type: OPTION_TYPE.STRING, description: "Remote" }],
      },
    ],
  },

  // ── /approval ──────────────────────
  {
    name: "approval",
    description: "Approval management",
    dmPermission: false,
    options: [
      {
        name: "history",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Show recent approvals",
      },
      {
        name: "grant",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Pre-approve a later action",
        options: [
          {
            name: "action",
            type: OPTION_TYPE.STRING,
            description: "Action name",
            required: true,
          },
          {
            name: "scope",
            type: OPTION_TYPE.STRING,
            description: "action_only | exact_args | target_ref",
            required: true,
            choices: [
              { name: "Action only", value: "action_only" },
              { name: "Exact args", value: "exact_args" },
              { name: "Target ref", value: "target_ref" },
            ],
          },
          {
            name: "duration-min",
            type: OPTION_TYPE.INTEGER,
            description: "Duration in minutes",
            required: true,
          },
          {
            name: "target",
            type: OPTION_TYPE.STRING,
            description: "Target ref (for target_ref scope)",
          },
        ],
      },
      {
        name: "revoke",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Revoke a grant",
        options: [
          {
            name: "id",
            type: OPTION_TYPE.STRING,
            description: "Grant id",
            required: true,
          },
        ],
      },
      {
        name: "list-grants",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "List active grants",
      },
    ],
  },

  // ── /guild ──────────────────────────
  {
    name: "guild",
    description: "Guild whitelist management (owner only)",
    dmPermission: false,
    options: [
      {
        name: "allow",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Add current guild to whitelist",
      },
      { name: "revoke", type: OPTION_TYPE.SUB_COMMAND, description: "Remove current guild" },
      { name: "list", type: OPTION_TYPE.SUB_COMMAND, description: "List allowed guilds" },
    ],
  },

  // ── /collaborator ───────────────────
  {
    name: "collaborator",
    description: "Manage collaborators",
    dmPermission: false,
    options: [
      {
        name: "add",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Add a collaborator",
        options: [
          { name: "user", type: OPTION_TYPE.USER, description: "User", required: true },
          {
            name: "role",
            type: OPTION_TYPE.STRING,
            description: "Role",
            required: true,
            choices: [
              { name: "Viewer", value: "viewer" },
              { name: "Contributor", value: "contributor" },
            ],
          },
          { name: "note", type: OPTION_TYPE.STRING, description: "Optional note" },
        ],
      },
      {
        name: "remove",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Remove a collaborator",
        options: [{ name: "user", type: OPTION_TYPE.USER, description: "User", required: true }],
      },
      { name: "list", type: OPTION_TYPE.SUB_COMMAND, description: "List collaborators" },
    ],
  },

  // ── /pi ──────────────────────────────
  {
    name: "pi",
    description: "pi runtime controls",
    dmPermission: false,
    options: [
      {
        name: "cancel",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Cancel current job in this workspace",
      },
      {
        name: "mode",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Switch pi runtime mode",
        options: [
          {
            name: "kind",
            type: OPTION_TYPE.STRING,
            description: "Mode kind",
            required: true,
            choices: [
              { name: "Steering: all", value: "steering.all" },
              { name: "Steering: after-current-tool", value: "steering.after_current_tool" },
              { name: "Steering: block", value: "steering.block" },
              { name: "Interrupt: wait", value: "interrupt.wait" },
              { name: "Interrupt: always", value: "interrupt.always" },
            ],
          },
        ],
      },
      {
        name: "model",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Select one enabled model for this workspace's pi session",
        options: [
          {
            name: "model",
            type: OPTION_TYPE.STRING,
            description: "Enabled model to use",
            required: true,
            autocomplete: true,
          },
        ],
      },
      {
        name: "models",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "List enabled models available to pi",
      },
      {
        name: "scoped-models",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "List or change enabled/disabled pi models",
        options: [
          {
            name: "action",
            type: OPTION_TYPE.STRING,
            description: "What to do",
            choices: [
              { name: "list", value: "list" },
              { name: "enable", value: "enable" },
              { name: "disable", value: "disable" },
            ],
          },
          {
            name: "model",
            type: OPTION_TYPE.STRING,
            description: "Model to enable or disable",
            autocomplete: true,
          },
        ],
      },
      {
        name: "thinking",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Set pi's thinking depth for subsequent prompts",
        options: [
          {
            name: "level",
            type: OPTION_TYPE.STRING,
            description: "Thinking depth",
            required: true,
            choices: [
              { name: "low", value: "low" },
              { name: "medium", value: "medium" },
              { name: "high", value: "high" },
            ],
          },
        ],
      },
      {
        name: "stats",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Show session stats (token usage, message count)",
      },
      {
        name: "compact",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Manually compact context (long sessions)",
        options: [
          {
            name: "instructions",
            type: OPTION_TYPE.STRING,
            description: "Optional guidance for the compaction summarizer",
          },
        ],
      },
      {
        name: "rename",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Rename the current pi session",
        options: [
          {
            name: "name",
            type: OPTION_TYPE.STRING,
            description: "New session name",
            required: true,
          },
        ],
      },
      {
        name: "new",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Start a fresh pi session (drops memory of current one)",
      },
      {
        name: "branch",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Start a new session that inherits memory from a chosen one",
        options: [
          {
            name: "from",
            type: OPTION_TYPE.STRING,
            description:
              "Parent session id to fork from (default: current). Get ids via /pi tree.",
          },
        ],
      },
      {
        name: "clone",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Duplicate the current session into a new one",
      },
      {
        name: "tree",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "List sessions for this workspace (by file timestamp)",
      },
    ],
  },

  // ── /admin (owner-only maintenance) ───────────────
  //
  // Self-service update commands the bot owner can run from Discord
  // instead of SSH-ing to the host. Both are gated owner-only at the
  // handler level (the upstream dispatcher accepts any collaborator,
  // so the gate has to live in the handler itself).
  {
    name: "admin",
    description: "Owner-only maintenance (pi update, self-update)",
    dmPermission: false,
    options: [
      {
        name: "pi-update",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Run `pi update` and recycle pi children for new versions",
        options: [
          {
            name: "force",
            type: OPTION_TYPE.BOOLEAN,
            description:
              "Also recycle active conversations (default: queue them after current job)",
          },
        ],
      },
      {
        name: "self-update",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "git pull + npm run build, then exit 0 so supervisor restarts",
      },
      {
        name: "bot-log",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Tail the bot's own log file (pi-via-discord.log)",
        options: [
          {
            name: "lines",
            type: OPTION_TYPE.INTEGER,
            description: "How many trailing lines (default 50, max 5000 when file:true)",
            required: false,
          },
          {
            name: "grep",
            type: OPTION_TYPE.STRING,
            description: "Filter lines containing this substring (case-insensitive)",
            required: false,
          },
          {
            name: "file",
            type: OPTION_TYPE.BOOLEAN,
            description: "Send as .txt attachment instead of inline (bypasses Discord 2000-char limit)",
            required: false,
          },
        ],
      },
      {
        name: "test-attach",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "E2E test: send a tiny test attachment to this channel",
      },
    ],
  },

  // ── /safe-path (per-project fs-write allowlist) ───
  // Operator-curated set of paths where pi's fs.edit / fs.write / fs.read
  // auto-approve. Without this, developing a real project via the bot is
  // unusable — pi would prompt for every code edit. Operator opts in:
  //   /safe-path add path:./src
  //   /safe-path list
  //   /safe-path remove path:./src
  // Scope is per-PROJECT, so all threads of the same project share the
  // allowlist. Paths may be absolute or worktree-relative; the check
  // resolves both at match time.
  {
    name: "safe-path",
    description: "Manage filesystem paths where pi can edit without per-call approval",
    dmPermission: false,
    options: [
      {
        name: "add",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Add a path to the project's safe zone",
        options: [
          {
            name: "path",
            type: OPTION_TYPE.STRING,
            description:
              "Absolute path or worktree-relative path (e.g., ./src, packages/foo/, /abs/path)",
            required: true,
          },
        ],
      },
      {
        name: "remove",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "Remove a path from the safe zone (exact string match)",
        options: [
          {
            name: "path",
            type: OPTION_TYPE.STRING,
            description: "Same path string you used in /safe-path add",
            required: true,
          },
        ],
      },
      {
        name: "list",
        type: OPTION_TYPE.SUB_COMMAND,
        description: "List safe paths registered for this project",
      },
    ],
  },

  // ── /pwd (show resolved paths) ───
  // Operator-facing diagnostic. From inside Discord, surfaces every
  // filesystem location the bot is working with: home dir, shared
  // memory/wiki/graphify roots, the bound project's repo, the current
  // thread's worktree. Useful for "where did pi write that?" or
  // "where's my data?" without needing terminal access.
  {
    name: "pwd",
    description: "Show resolved filesystem paths for this bot / channel / thread",
    dmPermission: false,
  },

  // ── /logs (read-only diagnostics) ───
  {
    name: "logs",
    description: "Show recent log lines for this workspace",
    dmPermission: false,
    options: [
      {
        name: "lines",
        type: OPTION_TYPE.INTEGER,
        description: "Line count (default 30, max 200)",
      },
      {
        name: "level",
        type: OPTION_TYPE.STRING,
        description: "Min level",
        choices: [
          { name: "trace", value: "trace" },
          { name: "debug", value: "debug" },
          { name: "info", value: "info" },
          { name: "warn", value: "warn" },
          { name: "error", value: "error" },
        ],
      },
    ],
  },
];

/**
 * docs/10-discord-spec.md §4.2: `/pair` is the only DM-enabled command;
 * it must always register globally so an ownerless bot in DM still answers.
 * Everything else goes into the guild_scoped bucket (or global, if the
 * operator opts in via `config.discord.commandRegistration === "global"`).
 */
export function splitForRegistration(
  commands: readonly SlashCommandDefinition[],
  mode: "guild_scoped" | "global",
): {
  globalDefs: readonly SlashCommandDefinition[];
  guildDefs: readonly SlashCommandDefinition[];
} {
  if (mode === "global") {
    return { globalDefs: commands, guildDefs: [] };
  }
  return {
    globalDefs: commands.filter((c) => c.name === "pair"),
    guildDefs: commands.filter((c) => c.name !== "pair"),
  };
}
