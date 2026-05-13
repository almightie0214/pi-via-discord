// Quick diagnostic: dump the entire `settings` table from a pi-discord SQLite file.
// Usage:
//   node scripts/dump-settings.mjs                  # default ~/.pi-discord/pi-discord.sqlite
//   node scripts/dump-settings.mjs /path/to/db      # explicit path
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const argPath = process.argv[2];
const dbPath =
  argPath ??
  process.env.PI_DISCORD_HOME
    ? path.join(process.env.PI_DISCORD_HOME ?? homedir(), "pi-discord.sqlite")
    : path.join(homedir(), ".pi-discord", "pi-discord.sqlite");

console.log(`Reading: ${dbPath}\n`);

const db = new Database(dbPath, { readonly: true, fileMustExist: true });
const rows = db.prepare("SELECT key, value FROM settings ORDER BY key").all();
for (const r of rows) {
  console.log(`  ${r.key} = ${r.value}`);
}
console.log(`\n(${rows.length} rows)`);
db.close();
