# pi-via-discord

[![CI](https://github.com/almightie0214/pi-via-discord/actions/workflows/build.yml/badge.svg?branch=main&event=push)](https://github.com/almightie0214/pi-via-discord/actions/workflows/build.yml)

*Read this in [한국어](./README.ko.md).*

A Discord bot that turns each thread into a **long-lived pi coding-agent
session** with its own git worktree. Memory persists across restarts, risky
tool calls are gated by in-Discord approval buttons, and the bot only answers
to one Discord user until that user explicitly adds collaborators.

- **One pi per workspace, kept warm** — each task thread holds a dedicated pi
  RPC process. Follow-up messages skip the 5–10 s spawn cost, and pi keeps the
  conversation history that built its understanding of the task.
- **Memory survives bot restarts** — pi's session JSONL lives on disk; the bot
  resumes the same session id after a crash or upgrade. Long-running tasks
  don't lose context.
- **Cross-workspace memory stack** *(optional)* — three pi extensions
  (`pi-hermes-memory`, `@zosmaai/pi-llm-wiki`, `graphifyy`) wire up a structured
  note store, a self-maintaining markdown wiki (with auto-recall at every
  turn and immutable source capture), and a per-project code-graph index
  under `~/.pi-via-discord/shared/`. Junctions inside each worktree make them
  feel native to pi.
- **Per-task git worktree** — every thread gets its own branch + worktree off
  the project's main branch, so parallel tasks never step on each other.
- **In-Discord approval flow** — a `tool_call` hook intercepts every risky
  action pi tries (push, force-push, `rm -rf`, …) and posts an Approve / Deny
  button in the thread. Approve → pi proceeds. Deny → pi sees the tool was
  blocked and reasons about an alternative.
- **Trusted-project zones** — `/safe-path add` lets the operator declare a
  directory pi can edit without per-call approval, so working on real code
  doesn't bury you in prompts.
- **Recovery-safe** — bot state lives in SQLite + git worktrees, not process
  memory. A crash mid-job replays cleanly on the next start.
- **Owner-only by default** — bot answers to one Discord user. Collaborators
  (viewer / contributor) are added explicitly via slash command or CLI.

For troubleshooting, see [TROUBLESHOOTING.md](./TROUBLESHOOTING.md).
For development setup, see [CONTRIBUTING.md](./CONTRIBUTING.md).

---

## How it works

### One pi per workspace, long-lived

When you run `/task start`, the bot creates a Discord thread, a git worktree,
and registers a *workspace* in SQLite. The first message you send in the
thread spawns a `pi --mode rpc` child process bound to that worktree. The
child stays alive after pi finishes responding — follow-ups go to the same
process, so pi keeps the conversation history that informed its earlier
answers.

A workspace pool tracks one pi per workspace. After `runtime.piIdleKillMs`
(default 4 hours) with no activity, the child is killed to free memory. The
next message respawns pi with `--session <id>` and resumes from the JSONL —
context is preserved across the kill.

The same resume mechanism handles bot restarts: shut the bot down, bring it
back, and the next message in a thread picks up exactly where pi left off.

### Memory stack (optional, recommended)

Three pi extensions, when installed, give pi durable memory across all your
workspaces and tasks:

| Extension | What it stores | Scope |
|---|---|---|
| [`pi-hermes-memory`](https://www.npmjs.com/package/pi-hermes-memory) | Structured note store (key/value with tags) | Cross-workspace (shared) |
| [`@zosmaai/pi-llm-wiki`](https://pi.dev/packages/@zosmaai/pi-llm-wiki?name=pi-llm-wiki) | Layered markdown vault: raw source packets → source pages → canonical wiki pages, with `wiki_recall` auto-search at every turn | **Per project** |
| [`graphifyy`](https://pypi.org/project/graphifyy/) (pi skill — installs as the `graphify` binary) | Code graph index (functions, callers, deps) | **Per project** |

The bot wires these so:
- **Hermes** writes to `~/.pi-via-discord/shared/hermes-memory/` — one global
  store across all your projects.
- **Wiki** writes its vault to `~/.pi-via-discord/shared/wiki/<projectId>/.llm-wiki/`
  — `@zosmaai/pi-llm-wiki` packs the entire vault (config, templates,
  source packets, wiki pages, generated metadata) inside a single
  `.llm-wiki/` directory. Pages are scoped to the project they were
  created in; a "Bot Memory Stack" page made in project A is not visible
  from project B.
- **Graphify** writes to `~/.pi-via-discord/shared/graphify-out/<projectId>/` —
  same per-project namespacing.

Inside each worktree the bot creates two filesystem junctions
(`.llm-wiki`, `graphify-out`) pointing at the right per-project subdir,
so pi sees them as relative paths inside the work directory. No per-task
copy, no extension reconfiguration.

Setup is in [Install the memory stack](#install-the-memory-stack-optional)
below.

### Approval model

Every tool the pi LLM tries runs through a `tool_call` hook in
`pi-via-discord-policy.ts`. The hook classifies the action:

- **Low risk** (read-only: `read`, `git_status`, `git_diff`, wiki `_search`,
  …) — auto-approved.
- **Memory namespace** (`memory.*` for wiki/hermes writes, bash inside the
  memory zone) — auto-approved.
- **Inside a registered safe path** — auto-approved.
- **Inside the project repo after `/project bind create:true`** — auto-
  approved (the bot created the dir; you opted in).
- **Outside all of the above** — bot posts an Approve / Deny button. Pi
  blocks on the response. You can pre-approve repeats via `/approval grant`.
- **Always-ask actions** (push to protected branch, force-push, `rm -rf`,
  branch deletion) — ask every time, regardless of safe-path coverage.

Use `/safe-path add path:./src` to register a code directory. From then on
pi's `fs.edit`/`fs.write`/`fs.read` inside it skip the prompt. Approve once,
not 200 times.

### Session branching

Pi sessions are JSONL files at `~/.pi-via-discord/pi-sessions/<workspaceId>/`.
The bot exposes the tree via slash commands:

- `/pi tree` — list sessions for this workspace with their ids, first user
  prompt, and last-modified time. The current session is marked `← current`.
- `/pi branch [from:<id>]` — start a new session that inherits memory from
  `<id>` (default: current). Use it to explore an alternate plan without
  losing the original conversation.
- `/pi clone` — duplicate the current session.
- `/pi new` — start fresh (memory dropped from pi's context, JSONL kept on
  disk).

`/pi tree` is the menu; `/pi branch from:<id>` is the fork.

---

## Prerequisites

- **Node.js** `>=20.18.0 <25` (LTS 20 / 22 / 24; use nvm: `nvm install`)
- **npm** `>=10 <12` (bundled with Node 20)
- **git** `>=2.30` — the bot creates worktrees off your repo
- **pi coding agent** `>=0.74.0` (RPC mode is required) — installed any way
  you like. The bot's resolver checks (1) `PI_COMMAND` env, (2) `pi` on
  `PATH`, (3) the npm-global `bin/pi`.
  ```bash
  # official installer
  curl -fsSL https://pi.dev/install.sh | sh
  # or via npm
  npm install -g @earendil-works/pi-coding-agent
  ```
  Confirm with `pi --version` from the same shell that will run
  `pi-via-discord start`.
- **A Discord application + bot user** — see [Create the Discord app](#create-the-discord-app).

Verified on **Windows 11** and **POSIX (Linux / macOS)**. On Windows the bot
prepends Git for Windows' `bash` to the child PATH automatically (so pi's
bash tool works without WSL).

## Create the Discord app

1. Open the [Discord Developer Portal](https://discord.com/developers/applications)
   and click **New Application**.
2. Under **Bot**, **Reset Token** to get a bot token. **Copy it** — you won't
   see it again.
3. Under **Bot → Privileged Gateway Intents**, enable:
   - **Message Content Intent** (the bot reads thread messages)
   - **Server Members Intent** (so the bot can map mentions to user IDs)
4. Under **OAuth2 → URL Generator**, select scopes `bot` and `applications.commands`.
   Bot permissions (least privilege):
   - View Channels, Send Messages, Send Messages in Threads, Read Message
     History, Create Public Threads, Create Private Threads (only if you
     use `/task start private:true`), Manage Threads, Embed Links.

   Or use the permission integer `395137076224`:
   `https://discord.com/api/oauth2/authorize?client_id=<APPLICATION_ID>&permissions=395137076224&scope=bot%20applications.commands`
5. Open the generated URL and invite the bot to your server.
6. From **General Information**, copy the **Application ID**.

## Install pi-via-discord

```bash
git clone https://github.com/almightie0214/pi-via-discord.git
cd pi-via-discord
npm install
npm run build
```

For a global `pi-via-discord` binary on `PATH`:

```bash
cd packages/cli
npm link
```

## Install the memory stack (optional)

If you want pi to remember things across tasks, install these alongside pi.
Skip if you only need single-session usage.

```bash
# hermes-memory + zosmaai wiki (npm-packaged pi extensions)
npm install -g pi-hermes-memory @zosmaai/pi-llm-wiki
pi install npm:pi-hermes-memory
pi install npm:@zosmaai/pi-llm-wiki

# graphify (Python pi skill — PyPI name is `graphifyy` with two y's;
# the installed binary is `graphify`)
uv tool install graphifyy    # or: pipx install graphifyy / pip install --user graphifyy
graphify install --platform pi
```

Loading is automatic. Pi auto-discovers extensions registered in
`~/.pi/agent/settings.json#packages` (which `pi install` writes for
you) and skills under `~/.pi/agent/skills/`. The bot mirrors both into
the pi child's HOME on each boot. The env-var route below is a manual
override for absolute-path opt-in cases — most operators don't need it.

```bash
# .env (optional — only when you want explicit, settings.json-bypassing opt-in)
PI_VIA_DISCORD_USER_EXTENSIONS=pi-hermes-memory,@zosmaai/pi-llm-wiki
PI_VIA_DISCORD_USER_SKILLS=graphify
```

First-time vault init: ask pi in any task thread, e.g. "initialize an
llm wiki here", and pi will call `wiki_bootstrap` which populates the
`.llm-wiki/` directory with config.json, templates, and the empty
sources/wiki/meta layout. After that, `wiki_capture_source` →
`wiki_ingest` is the canonical capture pipeline; `wiki_recall` auto-runs
at every turn to inject relevant pages into context.

Bootstrap resolves each name to its installed location and passes
`--extension <abs>` / `--skill <abs>` to every pi child. Wiki/graphify
per-project namespacing and the in-worktree junctions are handled
automatically.

## Configure

The repo ships a [`.env.example`](./.env.example) with every supported
key, grouped into required / recommended / optional sections with
inline comments. Copy it once and fill in real values:

```bash
cp .env.example .env
# then edit .env with your DISCORD_TOKEN, DISCORD_APPLICATION_ID,
# PI_VIA_DISCORD_OWNER_USER_ID, …
```

`.env` is git-ignored — never commit a populated copy.

Minimum env vars:

| Variable | Required | Description |
|---|---|---|
| `DISCORD_TOKEN` | yes | Bot token from the Developer Portal. |
| `DISCORD_APPLICATION_ID` | yes | Application snowflake (17-20 digits). |
| `PI_VIA_DISCORD_HOME` | recommended | Where SQLite, worktrees, sessions, and shared memory live. Default `~/.pi-via-discord`. |
| `PI_VIA_DISCORD_OWNER_USER_ID` | optional | Your Discord user snowflake. If set, the bot auto-pairs on first start. |

Optional fine-tuning:

| Variable | Description |
|---|---|
| `PI_COMMAND` | Absolute path to the `pi` binary. Default: search `PATH` then npm-global. |
| `PI_VIA_DISCORD_USER_EXTENSIONS` | CSV of pi extension package names to load (memory stack). |
| `PI_VIA_DISCORD_USER_SKILLS` | CSV of pi skill names to load (e.g., `graphify`). |
| `PI_VIA_DISCORD_PROVIDER_ENV_ALLOW` | CSV of provider env keys (e.g., `OPENAI_API_KEY`) to pass to pi children. Default: stripped. |
| `PI_VIA_DISCORD_CHILD_ENV_EXTRA_ALLOW` | CSV of additional env keys passed to pi children. |
| `PI_VIA_DISCORD_PROTECTED_BRANCHES` | Comma-separated branch names protected from push/force-push (default: `main,master`). |
| `PI_VIA_DISCORD_LOG_LEVEL` | `trace` / `debug` / `info` (default) / `warn` / `error` / `fatal`. |
| `PI_VIA_DISCORD_LOG_QUIET` | `1` / `true` — suppress stdout (file still gets logs). |
| `PI_VIA_DISCORD_LOG_RAW` | `1` / `true` — raw JSON on stdout (default: pretty one-line format). |

Settings without env-var shortcuts (edit a JSON/yaml config file or accept
defaults): `runtime.piIdleKillMs` (4 h), `platform.mode`
(`windows-native` / `wsl` / `posix`), `pi.thinking`, `pi.model`,
`approval.timeouts`, etc. See [`packages/config/src/schema.ts`](./packages/config/src/schema.ts)
for the full list.

Example `.env`:

```env
DISCORD_TOKEN=MTAxxxxxxxxxxxxxxxxxxxxx.GxxxxXxx
DISCORD_APPLICATION_ID=111111111111111111
PI_VIA_DISCORD_HOME=/home/me/.pi-via-discord
PI_VIA_DISCORD_OWNER_USER_ID=999999999999999999
PI_VIA_DISCORD_USER_EXTENSIONS=pi-hermes-memory,@zosmaai/pi-llm-wiki
PI_VIA_DISCORD_USER_SKILLS=graphify
```

## First-time setup

```bash
pi-via-discord start
```

You should see:

```
pi-via-discord start: configuration validated
  paths.home:            /home/me/.pi-via-discord
  discord.applicationId: 111111111111111111
pi-via-discord ready=true.
```

**If `PI_VIA_DISCORD_OWNER_USER_ID` is not set:**

```
pi-via-discord ready=false — pairing wait mode. Owner must run /pair from DM.
```

Pair via DM:
```bash
pi-via-discord status      # prints a fresh 6-character code
```
DM the bot `/pair <code>` from Discord. The bot returns
`Paired as owner (<your-id>)` and is immediately ready.

Or from the CLI directly (no Discord round-trip):
```bash
pi-via-discord set-owner --user-id <your-discord-user-snowflake>
```

To get your Discord user ID: **Settings → Advanced → Developer Mode → ON**,
then right-click your name → **Copy User ID**.

## Bind a project to a Discord channel

Inside the channel where you want to drive pi:

```
/project bind repo:/path/to/your/repo
```

Options:
- `name` — friendly project name (default: derived from repo dir).
- `remote` — canonical git remote (default: `origin`).
- `skip-validation:true` — for local-only repos with no remote.
- `create:true` — create the directory if missing. Combined with a bare name
  (no `/`, no `\`, no drive letter), the bot places the new repo under
  `<PI_VIA_DISCORD_HOME>/workspaces/<name>/`, `git init`s it, and auto-registers
  the path as a safe zone. Great for ad-hoc projects:

  ```
  /project bind repo:my-experiment create:true
  ```

The bot verifies the path is a git repo, registers it in SQLite, and prints
the project id. Use `/project list`, `/project status`, `/project unbind`,
`/project move` to manage.

## Using the bot

In a bound channel:

```
/task start slug:fix-login
```

The bot creates a thread plus a git worktree off the project's main branch.
Inside the thread you talk to pi directly — every non-command message is a
prompt the LLM runs.

When pi tries a risky tool, an Approve / Deny button appears. Approve and pi
continues; Deny and pi sees the block. While pi is generating, the bot edits
its reply in-place; once done, the message stops auto-updating.

Use `/git status`, `/git diff`, `/git log` to inspect the worktree without
leaving Discord. Use `/safe-path add path:./src` early in a coding session
to register your code directory and stop the approval flood.

When you're done:

```
/task close                # archives thread; optionally remove worktree + branch
```

Deleting the thread directly (from Discord's UI) also triggers cleanup —
the bot detects `ThreadDelete` and removes the worktree + branch on its end.

### Memory & session controls

| Command | Purpose |
|---|---|
| `/pi tree` | List sessions in this workspace with first prompt + timestamp. |
| `/pi branch [from:<id>]` | New session inheriting memory from `<id>` (default: current). |
| `/pi clone` | Duplicate the current session. |
| `/pi new` | Start fresh (drops memory from pi's context). |
| `/pi rename name:<text>` | Rename the current session. |
| `/pi stats` | Show token usage + message count. |
| `/pi compact [instructions:<text>]` | Manually compact context for long sessions. |
| `/pi models` | List available models. |
| `/pi model provider:<p> model-id:<m>` | Switch model. |
| `/pi thinking level:<low\|medium\|high>` | Set reasoning depth. |
| `/pi cancel` | Stop the active job. |

### Safe paths

| Command | Purpose |
|---|---|
| `/safe-path add path:<path>` | Register a path where pi can edit without per-call approval. |
| `/safe-path list` | Show registered safe paths for this project. |
| `/safe-path remove path:<path>` | Remove a safe path. |

Paths can be absolute or relative to the worktree (e.g., `./src`,
`packages/foo/`, `/abs/path`). Scope is per-project — all threads in a
project share the allowlist.

### Diagnostics

| Command | Purpose |
|---|---|
| `/pwd` | Show every resolved filesystem path (home, db, worktrees, shared roots, this project's repo + worktree). |
| `/logs lines:<n>` | Tail the recent log lines for this workspace (n ≤ 200). |
| `/info` | Bot pairing state, application id, collaborator counts. |

### Other slash commands

| Command | Purpose |
|---|---|
| `/pair code:<code>` | (DM only) Claim ownership using a pairing code. |
| `/project bind` / `unbind` / `move` / `list` / `status` | Channel ↔ repo binding. |
| `/task start` / `close` / `reset` / `list` | Workspace + worktree lifecycle. |
| `/git diff` / `status` / `log` | Inspect the workspace worktree. |
| `/approval grant` / `revoke` / `list-grants` / `history` | Pre-approve repeat actions. |
| `/guild allow` / `revoke` / `list` | Guild allow-list (owner only). |
| `/collaborator add` / `remove` / `list` | Manage non-owner users. |
| `/help` | Brief usage hint. |

## Operator CLI reference

```
pi-via-discord start                                       Run the bot.

pi-via-discord set-owner --user-id <id> [--force]          Pair (or re-pair).
pi-via-discord reset-pair --confirm                        Clear owner, keep guilds + collaborators.
pi-via-discord hard-reset --confirm                        Clear EVERYTHING.

pi-via-discord allow-guild --guild-id <id>                 Add guild to whitelist.
pi-via-discord revoke-guild --guild-id <id>                Remove guild from whitelist.
pi-via-discord list-guilds                                 Print guild whitelist.

pi-via-discord add-collaborator --user-id <id> --role <viewer|contributor> [--note <text>]
pi-via-discord remove-collaborator --user-id <id>
pi-via-discord list-collaborators

pi-via-discord status [--json]                             Print pairing state.

pi-via-discord --version | --help
```

## Data layout

```
~/.pi-via-discord/
├─ pi-via-discord.sqlite                 Bot state — pairing, projects, workspaces, jobs, safe paths.
├─ pi-child-home/                    HOME we set for pi children. Recreated on every start.
│   └─ .pi/agent/
│       ├─ auth.json                 Mirrored from your real ~/.pi/agent/auth.json.
│       ├─ multi-auth.json           Mirrored.
│       ├─ settings.json             Mirrored (lists npm-installed pi extensions).
│       ├─ skills/                   Mirrored auto-discovery dir.
│       ├─ prompt-templates/         Mirrored.
│       └─ hermes-memory-config.json Bot-written: points memoryDir at ~/.pi-via-discord/shared/hermes-memory/.
├─ pi-sessions/<wsId>/                Pi session JSONL files. `/pi tree` reads from here.
├─ worktrees/<wsId>/                  Git worktrees the bot creates per task.
│   ├─ .llm-wiki/                     (junction → ~/.pi-via-discord/shared/wiki/<projectId>/.llm-wiki/)
│   └─ graphify-out/                  (junction → ~/.pi-via-discord/shared/graphify-out/<projectId>/)
├─ workspaces/                        Auto-created project repos from /project bind create:true <bare-name>.
├─ shared/
│   ├─ hermes-memory/                 Cross-workspace structured note store (via hermes-memory-config.json).
│   ├─ wiki/<projectId>/.llm-wiki/    Per-project zosmaai wiki vault (config, templates, raw, wiki pages, meta).
│   └─ graphify-out/<projectId>/      Per-project code graph index.
├─ quarantine/                        Failed-create / unsafe worktrees moved aside.
└─ logs/
    ├─ pi-via-discord.log                 Root bot log (rotated, 16 MiB × 5).
    └─ <wsId>/<jobId>.log             Per-job log (one file per pi child run).
```

Safe to delete while the bot is stopped: `pi-child-home/` (recreated on next
start), `worktrees/<wsId>/` of closed workspaces, `quarantine/`. Don't delete
`pi-via-discord.sqlite` unless you mean to factory-reset; don't touch
`shared/` unless you mean to wipe memory.

## Security model

- **Owner-only by default** — one Discord user is paired at first. Add
  others explicitly via `/collaborator add` (viewer / contributor).
- **Mirrored HOME for pi children** — the bot sets `HOME`/`USERPROFILE` to a
  parent-managed `pi-child-home/` for every pi child. Your real `~/.pi/agent/`
  is **copied** into the child's HOME on each boot (auth files,
  `settings.json`, `skills/`, `prompt-templates/`) rather than shared, so
  the child can't write back into your global config. Extensions resolve via
  `npm root -g` (system-wide, not HOME-bound) — only what you've `pi install`-
  ed loads. Pi spawns with `--offline --no-themes --no-context-files` to keep
  the startup surface minimal.
- **Provider env explicitly opted in** — `OPENAI_API_KEY`,
  `ANTHROPIC_API_KEY`, etc. are stripped from the pi child env by default;
  opt in per key via `PI_VIA_DISCORD_PROVIDER_ENV_ALLOW`.
- **Protected branches** — `main`/`master` (configurable via
  `PI_VIA_DISCORD_PROTECTED_BRANCHES`) cannot be pushed to without an explicit
  approval; force-push asks every time regardless.
- **Trusted-project zones** — `/safe-path` is per-project and stored in
  SQLite. A safe path auto-approves `fs.edit` / `fs.write` / `fs.read` and
  bash commands targeting *only* paths inside it. Always-ask actions
  (destructive bash, push to protected branch, branch delete) bypass the
  auto-approval regardless of safe-path coverage.
- **Memory namespace auto-approval** — `wiki_*`, `memory_*`, hermes tool
  calls, and bash commands that touch only `pi-child-home/memory/` or
  `shared/wiki/` are auto-approved. This is what lets pi take notes without
  approval interruptions.
- **Audit log** — every state transition writes to SQLite with a
  source/actor tag. Inspect with any SQLite reader.

## Run as a 24h service (PM2)

The repo ships [`ecosystem.config.cjs`](./ecosystem.config.cjs) with the
bot pre-configured for PM2 — single-process, auto-restart, 1 GiB memory
ceiling, logs under `~/.pi-via-discord/logs/pm2/`. `cwd` resolves to the
config file's directory so `.env` is picked up automatically.

```bash
npm install -g pm2
pm2 start ecosystem.config.cjs
pm2 save                          # persist for boot resurrection
pm2 logs pi-via-discord            # live tail
pm2 status                         # health + memory
```

**Windows boot autostart** — PM2 itself does not register as a service.
Pair with [`pm2-installer`](https://github.com/jessety/pm2-installer):

```powershell
npm install -g pm2-installer
# admin PowerShell:
pm2-installer install
# when prompted, choose "run as user account" — PM2 must share the
# operator's npm-global / ~/.pi/agent for `pi update` to work
```

**Linux / macOS boot autostart**:

```bash
pm2 startup       # prints a sudo command; run it
pm2 save
```

After setup, code updates flow through Discord:

```
/admin self-update     # bot pulls, rebuilds, exits 0 → PM2 brings it back
/admin pi-update       # `pi update` + recycle idle children + queue active ones
```

## Where to read next

- [TROUBLESHOOTING.md](./TROUBLESHOOTING.md) — common boot/runtime issues.
- [docs/00-overview.md](./docs/00-overview.md) — system overview.
- [docs/07-job-runtime-spec.md](./docs/07-job-runtime-spec.md) — pi child runtime, RPC, extension isolation.
- [docs/08-approval-spec.md](./docs/08-approval-spec.md) — approval flow + risk classifier.
- [docs/14-recovery-spec.md](./docs/14-recovery-spec.md) — recovery contract.

## License

MIT.
