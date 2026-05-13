// docs/08-approval-spec.md §4.2.
//
// Canonical deterministic hash over (workspaceId, action, normalized args,
// targetRef, risk). Used for:
//   - Idempotency: re-submitted requests find the existing pending row.
//   - TOCTOU defense: re-compute at execution time and compare against the
//     approved row's fingerprint; mismatch → supersede + deny.

import { createHash } from "node:crypto";
import type { FingerprintInput, FingerprintResult, RiskClass } from "./types.js";

export function normalizeArgsForFingerprint(
  args: Record<string, unknown>,
): Record<string, unknown> {
  return normalizeValue(args) as Record<string, unknown>;
}

function normalizeValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v.trim().replace(/\s+/g, " ");
  if (typeof v === "number" || typeof v === "boolean") return v;
  if (Array.isArray(v)) return v.map(normalizeValue);
  if (typeof v === "object") {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(v as Record<string, unknown>).sort();
    for (const key of keys) {
      sorted[key] = normalizeValue((v as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return String(v);
}

export function computeActionFingerprint(input: FingerprintInput): FingerprintResult {
  const normalized = normalizeArgsForFingerprint(input.normalizedArgs);
  const canonical = {
    workspaceId: input.workspaceId,
    action: input.action,
    args: normalized,
    targetRef: input.targetRef ?? null,
    risk: input.risk satisfies RiskClass,
  };
  const json = JSON.stringify(canonical);
  const fingerprint = createHash("sha256").update(json).digest("hex");
  return { fingerprint, normalizedJson: json };
}
