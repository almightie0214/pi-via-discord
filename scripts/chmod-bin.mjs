#!/usr/bin/env node
import { chmod } from "node:fs/promises";
import process from "node:process";

const target = process.argv[2];
if (!target) {
  process.stderr.write("usage: node scripts/chmod-bin.mjs <path>\n");
  process.exit(2);
}

if (process.platform !== "win32") {
  await chmod(target, 0o755);
}
