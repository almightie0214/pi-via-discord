import { minimatch } from "minimatch";
import type { ProtectedBranchAction, ProtectedBranchDecision } from "./types.js";

export interface ProtectedBranchChecker {
  isProtected(branchName: string): boolean;
  decide(opts: {
    action: ProtectedBranchAction;
    targetBranch: string;
  }): ProtectedBranchDecision;
  matchedGlobs(branchName: string): string[];
}

const DESTRUCTIVE: ReadonlySet<ProtectedBranchAction> = new Set([
  "push",
  "force_push",
  "reset",
  "branch_delete",
]);

export function createProtectedBranchChecker(opts: {
  readonly protectedBranches: readonly string[];
  readonly policy: "block" | "block_with_override";
}): ProtectedBranchChecker {
  const patterns = [...opts.protectedBranches];

  function isProtected(branchName: string): boolean {
    return patterns.some((p) => minimatch(branchName, p));
  }

  return {
    isProtected,
    decide({ action, targetBranch }) {
      if (!isProtected(targetBranch)) return { allowed: true };
      if (!DESTRUCTIVE.has(action)) return { allowed: true };
      if (opts.policy === "block") {
        return { allowed: false, reason: "blocked_unconditional" };
      }
      return { allowed: "approval_required", reason: "block_with_override" };
    },
    matchedGlobs(branchName) {
      return patterns.filter((p) => minimatch(branchName, p));
    },
  };
}
