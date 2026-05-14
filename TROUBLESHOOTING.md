# Troubleshooting

Practical fixes for the issues an operator most commonly hits during install,
pair, and run. If your problem isn't listed here, check the per-job log
(`~/.pi-via-discord/logs/<wsId>/<jobId>.log`) and the root log
(`~/.pi-via-discord/logs/pi-via-discord.log`).

---

## Startup fails

### `ConfigError: DISCORD_TOKEN is required`

The bot couldn't find your bot token in the environment. Either export it
before launch, or use an env file with your process supervisor:

```bash
export DISCORD_TOKEN=MTAxxxxx...
export DISCORD_APPLICATION_ID=111111111111111111
pi-via-discord start
```

The token must start with `MTA…`/`MTI…`/`MTM…` (modern Discord bot tokens) or
`OTk…` (legacy). If yours looks different, you may have copied the **client
secret** instead — back to **Developer Portal → Bot → Reset Token**.

### `Error: ENOTSUP` / SQLite native binding fails on first start

The `better-sqlite3` native module didn't build for your Node version. Easiest
fix:

```bash
cd <pi-via-discord checkout>
npm rebuild better-sqlite3
```

On Linux you may need `python3` + `build-essential`. On macOS, `xcode-select --install`.
On Windows, the bundled Node 20 has prebuilt binaries — if those aren't getting
picked, ensure you're on Node ≥ 20.18.

### `pi binary not resolved at bootstrap; jobs will refuse to dispatch`

The bot couldn't find `pi` on `PATH`. Either:

- Install pi globally: `npm install -g @earendil-works/pi-coding-agent` — then
  verify with `which pi` (POSIX) / `where pi` (Windows).
- Or set `PI_VIA_DISCORD_PI_COMMAND` to the absolute path of `pi`:
  ```
  PI_VIA_DISCORD_PI_COMMAND=/Users/me/.npm-global/bin/pi pi-via-discord start
  ```

The bot **starts** without pi (recovery + Discord still work) but **refuses to
dispatch jobs** until a real pi binary is wired. You can fix pi and restart.

### `bootstrap invariant: recovery completed without opening the database`

The recovery loop failed at stage 1 (`open_db`) before producing a usable
Database. Most common cause: the SQLite file is held open by another
`pi-via-discord` process. Stop the other instance, then restart.

If you're sure no other process is holding the file, on Linux check `fuser`:

```bash
fuser ~/.pi-via-discord/pi-via-discord.sqlite
```

On Windows, `Get-Process | Where-Object {$_.Modules.FileName -match 'better-sqlite3'}`
shows Node processes that have the native binding loaded.

---

## Connection and pairing

### Bot connects to Discord but doesn't respond to mentions

Three usual causes:

1. **Pairing wait mode.** The bot logged `pi-via-discord ready=false — pairing wait mode`
   on startup. Pair via:
   ```
   pi-via-discord set-owner --user-id <your-discord-snowflake>
   ```
   Then restart the bot.
2. **Channel not bound.** The bot only listens in channels that have been
   bound to a project. Until `/bind` slash command ships, alpha operators
   should run from inside their repo's directory so the recovery stage 16
   `match_cwd_to_project` flow can auto-detect and DM you.
3. **Message Content Intent disabled.** In Developer Portal, **Bot → Privileged
   Gateway Intents → Message Content Intent** must be ON. Discord requires
   this for bots in 100+ servers and recommends it for all bots that read
   message text.

### Owner DMs aren't arriving

The bot's recovery flow queues owner DMs (`pendingOwnerDms`) and flushes
them once the Discord gateway is ready (stage 15 `ready_handshake`). If
nothing arrives:

- Verify the owner is paired: `pi-via-discord status` shows the owner snowflake.
- Verify your Discord privacy: in the server where the bot lives,
  **Server Settings → Privacy → Allow direct messages from server members**
  must be ON (otherwise Discord blocks the bot's DM).
- Check the bot log for `owner DM fetch failed` or `owner DM send failed`.
- The DM templates currently render as `[i] template.id — key=value`. This
  is the alpha-stage rendering; a richer renderer will replace it.

### `Cannot read property 'application' of null` during slash command registration

The bot tried to register commands before `client.application` was populated
(happens before the `ready` gateway event). Slash command registration is
currently a no-op (`slashCommands: []`) so this error shouldn't fire. If it
does, file a bug and check the per-job log.

---

## Approval flow

### Every tool call gets denied with `pi-via-discord parent unreachable`

The policy extension inside pi can't reach the bot over RPC stdin/stdout. The
child process has crashed or the bot's `JobDispatcher` lost the RPC channel.
Check the per-job log for `rpc parse failed (fatal — DCR-002)` — that means pi
emitted a malformed JSON frame and the runtime tore down. The corresponding
job moves to `status=failed`.

Restart the bot. If the issue persists, the pi binary version may be
incompatible with the framing format we expect. See DCR-003 in
`final_design_change_request.md` — the expected format is LF-delimited JSONL.

### Every tool call asks for approval, even `read` / `grep` / `ls`

The default risk classifier maps unknown actions to `medium` risk. For pure
read tools (no side effects), the policy extension should fall through to
the parent's `classifyDirectAction` which returns `low` and auto-approves.

If you're seeing reads gated, you might be running a custom build that
modified `deriveActionFromToolName` in `packages/core/src/approval/service.ts`.
The default mapping recognizes `read`, `grep`, `find`, `ls` as `read.<tool>`,
which is then `low` risk.

### The bot accepted my click but pi proceeded with **different** args (TOCTOU)

This is exactly the case DV-003 guards against. The policy extension always
sends pi's CURRENT `event.input` to the bot. `requireApprovalForDirectCommand`
compares the args-derived fingerprint against any existing approved grant; a
mismatch → no grant matches → fresh approval flow with the new args. If you
think this defense failed, file a bug with the per-job log; we want to know.

---

## Recovery

### Bot restarts and immediately re-emits all the owner DMs from the last session

Stage 15 `ready_handshake` flushes `pendingOwnerDms`. After a clean shutdown
that flush already happened, so a restart shouldn't re-DM you. If it does,
the previous shutdown was unclean (SIGKILL or crash) and the DM queue is
in-memory, so restart with the same setup is expected to NOT duplicate —
the recovery flow regenerates DMs based on the new state, not the queue.

If the bot DMs you about the SAME long-stale event over and over, the
recovery driver is re-running a stage that should be idempotent. File a bug
with the root log.

### A job stuck in `running` after a crash

Stage 8 `finalize_unfinished_jobs` transitions every job whose status is
`queued`/`running`/`waiting_approval` to `failed` with reason
`parent_exit`, and enqueues a recovery notice to the user's thread. The
OutboxSender drains it on its next poll.

If you see a job stuck in `running` after at least one restart:

- Check `pi-via-discord.sqlite` directly:
  ```
  sqlite3 ~/.pi-via-discord/pi-via-discord.sqlite "select id, status, finished_at from jobs where status='running';"
  ```
- Stage 8 only finalizes rows where `listUnfinished()` returns them. If your
  row isn't there, the storage layer may not consider it unfinished —
  inspect `status` carefully.
- As a last resort: `pi-via-discord hard-reset --confirm` wipes the entire bot
  state.

### Recovery says `extension isolation probe FAILED — fail-closed`

The probe seeded a canary extension under `<piChildHome>/.pi/agent/extensions/`
and detected that pi loaded it despite `--no-extensions`. The bot REFUSES TO
SPAWN any pi child until you upgrade or downgrade pi to a version where the
flag works as expected.

To re-probe after upgrading pi:

```bash
# Delete the cached probe result; the next start will re-probe.
sqlite3 ~/.pi-via-discord/pi-via-discord.sqlite \
  "delete from settings where key='pi_extension_isolation_strategy';"
pi-via-discord start
```

The probe takes ~15 seconds (per the `timeoutMs` default).

---

## Outbox / sending

### Replies sit in the outbox and never reach Discord

Open `pi-via-discord.sqlite` and look:

```sql
SELECT id, thread_id, kind, status, attempts, last_error FROM outbox WHERE status='pending';
```

If `last_error` says `permission_denied`, the bot lacks send rights in that
thread/channel — re-check the bot's role permissions in your server.

If `last_error` says `rate_limited`, you've hit a Discord global or per-channel
rate limit. The OutboxSender backs off with `attempts`; rows turn terminal
after `config.outbox.maxRetries` (default 3). Wait a minute and either let the
bot retry on its own poll or restart it.

If `attempts` is high but `last_error` is null, the OutboxSender worker may
not be running. Restart the bot.

### `notifyEditFailed enqueues a new continuation row` shows up everywhere

This is the M10 fallback path: when an edit to an existing message fails
(thread archived, message deleted), the renderer enqueues a fresh continuation
row. If you see this constantly, somebody is archiving threads while jobs are
in flight. Either stop doing that or accept the extra messages.

---

## Logs

| Where | What |
|---|---|
| stdout / stderr of `pi-via-discord start` | Boot summary, signal handling, fatal errors. |
| `~/.pi-via-discord/logs/pi-via-discord.log` | Root bot log. Pino JSON lines, rotated at 16 MiB, kept 5 files. |
| `~/.pi-via-discord/logs/<wsId>/<jobId>.log` | Per-job log for each pi child run. |
| `~/.pi-via-discord/pi-via-discord.sqlite` (table `job_events`) | Structured audit per job — `queued`, `rpc_ready`, `tool_call`, `approval_requested`, … |

To bump the log level temporarily:

```bash
PI_VIA_DISCORD_LOG_LEVEL=debug pi-via-discord start
```

Logs are stream-redacted: keys matching `token`, `password`, `apiKey`,
`headers.authorization`, etc. are replaced with `[REDACTED:<id>]`. Don't
disable the redactor.

---

## Reset / wipe procedures

| Goal | Command |
|---|---|
| Clear pairing only (keep allowed guilds and collaborators) | `pi-via-discord reset-pair --confirm` |
| Clear pairing + allowed guilds + collaborators | `pi-via-discord hard-reset --confirm` |
| Force a re-pair to a different user | `pi-via-discord set-owner --user-id <new-snowflake> --force` |
| Re-probe pi extension isolation | `sqlite3 ~/.pi-via-discord/pi-via-discord.sqlite "delete from settings where key='pi_extension_isolation_strategy';"` |
| Drop everything for a clean re-install | Stop the bot, then `rm -rf ~/.pi-via-discord` |

After `hard-reset`, the bot returns to pairing wait mode on next start.

---

## Reporting bugs

Include in the report:

1. `pi-via-discord --version` output.
2. `pi --version` output (the pi child binary).
3. The contents of `~/.pi-via-discord/logs/pi-via-discord.log` around the failure
   (the redactor has already scrubbed secrets).
4. The relevant `job_events` rows if it's a job-level issue:
   ```
   sqlite3 ~/.pi-via-discord/pi-via-discord.sqlite \
     "select kind, payload_json, created_at from job_events where job_id='<jobId>' order by id;"
   ```
5. Your OS and Node version.

Do **not** attach the full `pi-via-discord.sqlite` — it may contain message
content the operator hasn't shared elsewhere.
