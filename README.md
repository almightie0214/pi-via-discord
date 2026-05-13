# pi-discord

A Discord bot that drives the [pi coding agent](https://pi.dev) inside Discord
threads. Each task gets its own git worktree on the operator's machine, every
risky tool call is gated by an in-Discord approval, and the operator is the
only person who can talk to the bot until they explicitly add collaborators.

- **Per-task isolation** — each Discord thread runs in its own git worktree
  off your repo's main branch.
- **Policy-extension gated** — every tool call the pi LLM tries flows through
  a `tool_call` hook that asks for your approval before destructive operations
  (`rm -rf`, force-push, branch delete, …).
- **Recovery-safe** — the bot's state lives in SQLite + git worktrees, not in
  process memory. A crash mid-job is recovered on the next start.
- **Owner-only by default** — the bot answers to one Discord user until that
  user explicitly adds collaborators.

For troubleshooting, see [TROUBLESHOOTING.md](./TROUBLESHOOTING.md).
For development setup, see [CONTRIBUTING.md](./CONTRIBUTING.md).

---

## Prerequisites

- **Node.js** `>=20.18.0 <23` (use nvm: `nvm install`)
- **npm** `>=10 <12` (bundled with Node 20)
- **git** `>=2.30` — the bot creates worktrees off your repo
- **pi coding agent** — the bot spawns `pi` as a child process. Any install method works as long as `pi --version` returns successfully in the same shell that runs `pi-discord start`. Either:
  ```
  # via the official installer
  curl -fsSL https://pi.dev/install.sh | sh

  # or via npm
  npm install -g @earendil-works/pi-coding-agent
  ```
  The bot's resolver checks (1) `PI_DISCORD_PI_COMMAND` env if set, (2) `pi` on `PATH`, (3) the npm global prefix's `bin/pi`. If you have pi installed any other way (manual build, scoop, brew, …), point at it via `PI_DISCORD_PI_COMMAND=/abs/path/to/pi`.
- **A Discord application + bot user** — see _Create the Discord app_ below.

The bot has been verified on **Windows 11** and **POSIX (Linux / macOS)**. WSL
also works but is recommended only if your target repo lives on the Linux side
of the WSL filesystem boundary.

## Create the Discord app

1. Open the [Discord Developer Portal](https://discord.com/developers/applications)
   and click **New Application**.
2. Under **Bot**, **Reset Token** to get a bot token. **Copy it** — you won't
   see it again.
3. Under **Bot → Privileged Gateway Intents**, enable:
   - **Message Content Intent** (the bot reads thread messages)
   - **Server Members Intent** (so the bot can map mentions to user IDs)
4. Under **OAuth2 → URL Generator**, select scopes `bot` and `applications.commands`.
   Under bot permissions, select exactly these eight (least privilege; everything else stays off):
   - **View Channels**
   - **Send Messages**
   - **Send Messages in Threads**
   - **Read Message History**
   - **Create Public Threads**
   - **Create Private Threads** (only if you'll use `/task start private:true`)
   - **Manage Threads** (for `/task close` archive)
   - **Embed Links**

   Or skip the UI and craft the URL directly with permission integer `395137076224`:
   `https://discord.com/api/oauth2/authorize?client_id=<APPLICATION_ID>&permissions=395137076224&scope=bot%20applications.commands`
5. Copy the generated URL, open it in a browser, and **invite the bot to your
   server**.
6. From **General Information**, copy the **Application ID**.

## Install pi-discord

From a git checkout:

```bash
git clone <this repo>
cd pi-discord
npm install
npm run build
```

For a global `pi-discord` binary on `PATH`:

```bash
cd packages/cli
npm link
```

## Configure

The bot reads configuration from environment variables. The minimum:

| Variable | Required | Description |
|---|---|---|
| `DISCORD_TOKEN` | yes | Bot token from the Developer Portal. |
| `DISCORD_APPLICATION_ID` | yes | Application snowflake (17-20 digits). |
| `PI_DISCORD_HOME` | recommended | Where SQLite, worktrees, and logs live. Default `~/.pi-discord`. |
| `PI_DISCORD_OWNER_USER_ID` | optional | Your Discord user snowflake. If set, the bot auto-pairs on first start. |

Optional fine-tuning:

| Variable | Description |
|---|---|
| `PI_DISCORD_LOG_LEVEL` | `trace` / `debug` / `info` (default) / `warn` / `error` |
| `PI_DISCORD_PI_COMMAND` | Override the pi binary (default: `pi` from PATH). |
| `PI_DISCORD_PROTECTED_BRANCHES` | Comma-separated list (default: `main,master`). |
| `PI_DISCORD_PLATFORM_MODE` | `windows-native` (default on Windows) / `wsl` / `posix`. |
| `PI_OFFLINE=1` | Set on the bot **and** its pi child to disable network startup checks. |

Example `.env` (use any process supervisor — systemd, pm2, etc.):

```env
DISCORD_TOKEN=MTAxxxxxxxxxxxxxxxxxxxxx.GxxxxXxx
DISCORD_APPLICATION_ID=111111111111111111
PI_DISCORD_HOME=/home/me/.pi-discord
PI_DISCORD_OWNER_USER_ID=999999999999999999
```

## First-time setup

After installing and configuring, on first start:

```bash
pi-discord start
```

You should see:

```
pi-discord start: configuration validated
  paths.home:            /home/me/.pi-discord
  discord.applicationId: 111111111111111111
pi-discord ready=true.
```

**If `PI_DISCORD_OWNER_USER_ID` is NOT set:**

```
pi-discord ready=false — pairing wait mode. Owner must run /pair from DM.
```

The bot is now connected to Discord but won't process any messages until you
pair. Two ways to pair:

- **DM the bot `/pair <code>`** — start the bot first with the `PI_DISCORD_OWNER_USER_ID` env var unset, then run from a second terminal:
  ```
  pi-discord status
  ```
  This prints a fresh 6-character pairing code. DM the bot `/pair <code>` from Discord — the bot returns `Paired as owner (<your-id>)` and is immediately ready.

- **Or from the CLI directly** (no Discord round-trip):
  ```bash
  pi-discord set-owner --user-id <your-discord-user-snowflake>
  ```

To get your Discord user ID: in Discord, **Settings → Advanced → Developer Mode → ON**,
then right-click your name → **Copy User ID**.

## Bind a project to a Discord channel

Inside the channel where you want to drive pi:

```
/project bind repo:/path/to/your/repo
```

Optional arguments:
- `name` — friendly project name (default: derived from repo dir).
- `remote` — canonical git remote (default: `origin`).

The bot verifies the path is a git repo, registers it, and confirms in-channel.
Use `/project list` to see what's bound; `/project status` to see worktree state
and last activity; `/project unbind` to detach.

## Using the bot

In a bound channel:

```
/task start slug:fix-login          # creates a new thread + worktree
```

The bot creates a thread and an isolated git worktree off `main`. Inside the
thread you talk to pi directly — every message is a prompt the LLM agent runs
against.

When pi tries a risky tool (`git push`, `git push --force`, `rm -rf …`), the
policy extension intercepts the tool call inside the pi child and the bot
posts an **Approve / Deny** button in the thread. Approve → pi proceeds.
Deny → pi reports the tool was blocked.

When a job finishes, the bot edits the in-progress reply in-place with the
final output. Use `/git status`, `/git diff`, `/git log` to inspect the
worktree without leaving Discord.

When you're done:

```
/task close                         # archives thread, optionally removes worktree
```

### Common slash commands

| Command | Purpose |
|---|---|
| `/info` | Show bot status (owner, pairing, application id, counts). |
| `/help` | Brief usage hint. |
| `/pair code:<code>` | (DM only) Claim ownership using a pairing code. |
| `/project bind` / `unbind` / `move` / `list` / `status` | Channel ↔ repo binding. |
| `/task start` / `close` / `reset` / `list` | Workspace + worktree lifecycle. |
| `/git diff` / `status` / `log` | Inspect the workspace worktree. |
| `/approval grant` / `revoke` / `list-grants` / `history` | Pre-approve repeat actions. |
| `/guild allow` / `revoke` / `list` | Guild allow-list (owner only). |
| `/collaborator add` / `remove` / `list` | Manage non-owner users. |
| `/pi cancel` | Stop the active job in this workspace. |
| `/logs` | Tail the recent log lines for this workspace. |

## Operator CLI reference

```
pi-discord start                                       Run the bot.

pi-discord set-owner --user-id <id> [--force]          Pair (or re-pair) the bot.
pi-discord reset-pair --confirm                        Clear owner, keep guilds + collaborators.
pi-discord hard-reset --confirm                        Clear EVERYTHING (owner + guilds + collaborators).

pi-discord allow-guild --guild-id <id>                 Add guild to the whitelist.
pi-discord revoke-guild --guild-id <id>                Remove guild from the whitelist.
pi-discord list-guilds                                 Print the guild whitelist.

pi-discord add-collaborator --user-id <id> --role <viewer|contributor> [--note <text>]
pi-discord remove-collaborator --user-id <id>
pi-discord list-collaborators

pi-discord status [--json]                             Print current pairing state.

pi-discord --version | --help
```

## Data layout

The bot's persistent state lives under `PI_DISCORD_HOME` (default `~/.pi-discord`):

```
~/.pi-discord/
├─ pi-discord.sqlite       Bot state — pairing, projects, workspaces, jobs.
├─ pi-child-home/          Isolated HOME for pi children (DCR-004).
├─ pi-sessions/<wsId>/     Pi RPC session files (one dir per workspace).
├─ worktrees/<wsId>/       Git worktrees the bot creates per task.
├─ quarantine/             Failed-create / unsafe worktrees moved aside.
└─ logs/
   ├─ pi-discord.log       Root bot log (rotated).
   └─ <wsId>/<jobId>.log   Per-job log (one file per pi child run).
```

You can safely delete `pi-child-home/` while the bot is stopped — it's
recreated empty on every start (DCR-004 security invariant). Don't delete
`pi-discord.sqlite` unless you mean to factory-reset.

## Security model

- **Owner-only by default** — only one Discord user pairs with the bot.
  Collaborators are added explicitly via CLI; viewers can read, contributors
  can act, owners can also manage pairing.
- **Sealed HOME for pi children** — the bot sets `HOME`/`USERPROFILE` to a
  parent-managed empty dir before spawning pi, so pi's `~/.pi/agent/extensions/`
  auto-discovery cannot leak your real home extensions into a remote-driven
  child (DCR-004).
- **No network during pi startup** — `--offline` blocks update checks and
  remote model registry fetches.
- **Provider env explicitly opted in** — `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
  etc. are stripped from the child env by default; the operator opts in per key
  via `pi.providerEnvAllow` + `runtime.childEnvExtraAllow` in config.
- **Audit log** — every state transition writes to SQLite with a source/actor
  tag. Inspect with any SQLite reader.

## Where to read next

- [TROUBLESHOOTING.md](./TROUBLESHOOTING.md) — common boot/runtime issues and fixes.
- [docs/00-overview.md](./docs/00-overview.md) — system overview.
- [docs/07-job-runtime-spec.md](./docs/07-job-runtime-spec.md) — pi child runtime, RPC, extension isolation.
- [docs/08-approval-spec.md](./docs/08-approval-spec.md) — approval flow + risk classifier + fingerprint TOCTOU defense.
- [docs/14-recovery-spec.md](./docs/14-recovery-spec.md) — 17-stage recovery contract.
- [docs/deferred_verifications.md](./docs/deferred_verifications.md) — what's been verified, what's still operator-side smoke.

## License

MIT.
