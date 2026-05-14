// PM2 process configuration for pi-via-discord.
//
// Usage:
//   pm2 start ecosystem.config.cjs
//   pm2 save                          # persist for boot-time resurrection
//
// Boot autostart (Windows): install via `pm2-installer install` from an
// admin PowerShell after `pm2 save`. Choose "run as user account" — PM2 must
// share the user's npm-global and ~/.pi/agent for `pi update` and friends to
// work from inside the bot process.
//
// Boot autostart (Linux/macOS): `pm2 startup` then run the command it
// emits with sudo.
//
// File extension: `.cjs` because the root package.json declares `type:
// "module"`. PM2 reads this file with `require()`, which fails on ESM
// without an explicit CJS suffix.

const path = require("node:path");
const os = require("node:os");

// Logs land under the operator's data dir so they live alongside the bot's
// own log file rotation (rather than scattering into PM2's default global
// log location). The PM2 service must have permission to create this dir
// — easiest is to create it once during setup.
const homeDir = process.env.PI_VIA_DISCORD_HOME ?? path.join(os.homedir(), ".pi-via-discord");
const logDir = path.join(homeDir, "logs", "pm2");

module.exports = {
  apps: [
    {
      name: "pi-via-discord",
      script: "packages/cli/dist/bin/pi-via-discord.js",
      interpreter: "node",
      args: "start",
      // `__dirname` makes the config portable across machines: cwd is
      // always the directory containing this file (the repo root), which
      // is also where the bot's loader looks for `.env`.
      cwd: __dirname,

      // Bot is single-process; cluster mode adds nothing here.
      instances: 1,
      exec_mode: "fork",

      // Restart on crash with a small throttle so we don't tight-loop on
      // a permanent error. `max_restarts` is the cap within `min_uptime`
      // — past that PM2 marks the app errored and stops trying.
      autorestart: true,
      restart_delay: 1500,
      min_uptime: "30s",
      max_restarts: 10,

      // Give the bot time to flush in-flight pi child shutdowns and the
      // outbox queue before PM2 SIGKILLs it. Matches the bot's own
      // graceful-shutdown budget.
      kill_timeout: 15000,

      // Pin a memory ceiling so a runaway leak triggers a fresh start
      // instead of swap-thrashing the laptop.
      max_memory_restart: "1G",

      // Don't `watch` — code changes go through /admin self-update which
      // does `git pull && npm run build && process.exit(0)` and relies on
      // PM2 to bring us back. Hot-reload would race with the build.
      watch: false,

      // Logs
      out_file: path.join(logDir, "out.log"),
      error_file: path.join(logDir, "err.log"),
      merge_logs: true,
      time: true,

      // .env in `cwd` is auto-loaded by the bot's config loader, so we
      // don't duplicate keys here. Anything you DO put in `env` overrides
      // .env for this PM2-managed instance specifically.
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};
