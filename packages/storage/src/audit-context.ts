import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

export interface AuditContext {
  source: "cli" | "discord_dm" | "discord_command" | "startup" | "system" | "test";
  actor: string | null;
}

export const auditContext = new AsyncLocalStorage<AuditContext>();

const SYSTEM_CONTEXT: AuditContext = { source: "system", actor: null };

export function getAuditContext(): AuditContext {
  return auditContext.getStore() ?? SYSTEM_CONTEXT;
}

const SECRET_KEYS = new Set<string>([
  // Tokens and provider API keys are never stored in `settings`; this set is a
  // safety net for accidental writes. Add new keys here if a settings entry
  // becomes secret.
]);

export function redactValueForAudit(key: string, value: string | null): string | null {
  if (value === null) return null;
  if (SECRET_KEYS.has(key)) {
    return `sha256:${sha256Hex(value).slice(0, 16)}`;
  }
  return value;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}
