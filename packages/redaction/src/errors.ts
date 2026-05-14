import { BaseError } from "@pi-via-discord/types";
import type { RedactionPattern } from "./patterns.js";

export class RedactionError extends BaseError {}
export class PatternCompileError extends RedactionError {}

export class CriticalRedactionBlocked extends RedactionError {
  readonly pattern: RedactionPattern;
  constructor(pattern: RedactionPattern) {
    super(`Output blocked by critical pattern: ${pattern.id}`);
    this.pattern = pattern;
  }
}
