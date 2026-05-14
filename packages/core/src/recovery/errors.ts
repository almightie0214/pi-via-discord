import { BaseError } from "@pi-via-discord/types";
import type { RecoveryStage } from "./types.js";

export class RecoveryError extends BaseError {
  readonly stage: RecoveryStage;
  readonly code: string;
  constructor(stage: RecoveryStage, code: string, message: string) {
    super(message);
    this.stage = stage;
    this.code = code;
  }
}
