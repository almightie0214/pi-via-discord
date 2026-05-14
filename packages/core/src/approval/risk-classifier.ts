// docs/08-approval-spec.md §4.1.
//
// Tier 1 (critical), Tier 2 (high), Tier 3 (medium). The patterns below are
// spec-defined; changes are §9 design-required.

import type { Logger } from "@pi-via-discord/observability";
import type { RiskClass } from "./types.js";

export interface RiskRule {
  readonly id: string;
  readonly tool: string;
  readonly matches: (args: Record<string, unknown>) => boolean;
  readonly risk: RiskClass;
  readonly description: string;
}

export interface RiskClassifyResult {
  readonly risk: RiskClass;
  readonly matchedRule: string | null;
  readonly reason: string;
}

export interface DirectActionInput {
  readonly action: string;
  readonly args: Record<string, unknown>;
  readonly targetRef: string | null;
  readonly isProtectedTarget: boolean;
}

export interface DirectActionRisk {
  readonly risk: RiskClass;
  readonly reason: string;
}

export interface RiskClassifier {
  classify(opts: {
    tool: string;
    args: Record<string, unknown>;
    workspaceContext?: {
      branchName: string;
      baseBranch: string;
      isProtectedBranch: boolean;
    };
  }): RiskClassifyResult;
  classifyDirectAction(opts: DirectActionInput): DirectActionRisk;
}

function argString(v: unknown): string {
  return typeof v === "string" ? v : v === undefined || v === null ? "" : String(v);
}

export const builtinRiskRules: readonly RiskRule[] = [
  // ── critical ─────────────────────────────────────────────
  {
    id: "bash:rm-rf",
    tool: "bash",
    matches: (args) => {
      const cmd = argString(args.command);
      if (!/\brm\b/.test(cmd)) return false;
      // Combined short flag containing both 'r' and 'f' in either order.
      if (
        /\brm\b[^|;&\n]*\s-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\b/.test(cmd) ||
        /\brm\b[^|;&\n]*\s-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\b/.test(cmd)
      ) {
        return true;
      }
      // Separate -r/--recursive and -f/--force flags anywhere after rm.
      const hasR = /\brm\b[^|;&\n]*\s(?:-[a-zA-Z]*r[a-zA-Z]*|--recursive)\b/.test(cmd);
      const hasF = /\brm\b[^|;&\n]*\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)\b/.test(cmd);
      return hasR && hasF;
    },
    risk: "critical",
    description: "Recursive force delete (rm -rf)",
  },
  {
    id: "bash:rm-system",
    tool: "bash",
    matches: (args) => {
      const cmd = argString(args.command);
      return /\brm\b[^|;&]*\s\/(?:etc|usr|var|bin|sbin|boot|sys|proc|root|lib|lib64|opt|home)(?:\/|\s|$)/.test(
        cmd,
      );
    },
    risk: "critical",
    description: "Delete in system directory",
  },
  {
    id: "bash:dd-disk",
    tool: "bash",
    matches: (args) => /\bdd\s+if=.+of=\/dev\//.test(argString(args.command)),
    risk: "critical",
    description: "Raw disk write",
  },
  {
    id: "bash:fork-bomb",
    tool: "bash",
    matches: (args) =>
      /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(argString(args.command)),
    risk: "critical",
    description: "Fork bomb pattern",
  },

  // ── high ─────────────────────────────────────────────────
  {
    id: "bash:git-push-force",
    tool: "bash",
    matches: (args) =>
      /\bgit\s+push\s+(?:.*\s)?(?:-f|--force(?:-with-lease)?)\b/.test(argString(args.command)),
    risk: "high",
    description: "git push --force",
  },
  {
    id: "bash:git-reset-hard",
    tool: "bash",
    matches: (args) => /\bgit\s+reset\s+(?:--hard|--mixed)\b/.test(argString(args.command)),
    risk: "high",
    description: "git reset --hard",
  },
  {
    id: "bash:git-clean",
    tool: "bash",
    matches: (args) => /\bgit\s+clean\s+(?:.*\s)?-[fdxX]/.test(argString(args.command)),
    risk: "high",
    description: "git clean -fdx",
  },
  {
    id: "bash:npm-publish",
    tool: "bash",
    matches: (args) => /\b(?:npm|pnpm|yarn|bun)\s+publish\b/.test(argString(args.command)),
    risk: "high",
    description: "Package publish",
  },
  {
    id: "bash:curl-pipe-sh",
    tool: "bash",
    matches: (args) =>
      /\b(?:curl|wget)\s+[^|]+\|\s*(?:sudo\s+)?(?:bash|sh|zsh)\b/.test(argString(args.command)),
    risk: "high",
    description: "Pipe curl to shell",
  },
  {
    id: "bash:sudo",
    tool: "bash",
    matches: (args) => /^\s*sudo\b/.test(argString(args.command)),
    risk: "high",
    description: "sudo invocation",
  },
  {
    id: "bash:chmod-recursive",
    tool: "bash",
    matches: (args) => /\bchmod\s+(?:.*\s)?-R\s+(?:777|0?777|a\+w)\b/.test(argString(args.command)),
    risk: "high",
    description: "Broad recursive chmod",
  },

  // ── medium ───────────────────────────────────────────────
  {
    id: "write:env-file",
    tool: "write",
    matches: (args) => {
      const path = argString(args.path) || argString(args.file);
      return /\.env(?:\.[\w-]+)?$|credentials|secret|token/i.test(path);
    },
    risk: "medium",
    description: "Write to env/secret file",
  },
  {
    id: "edit:env-file",
    tool: "edit",
    matches: (args) =>
      /\.env(?:\.[\w-]+)?$|credentials|secret|token/i.test(
        argString(args.path) || argString(args.file),
      ),
    risk: "medium",
    description: "Edit env/secret file",
  },
  {
    id: "write:system-config",
    tool: "write",
    matches: (args) => {
      const p = argString(args.path) || argString(args.file);
      return /^\/etc\/|^\/usr\/local\/etc\/|^C:\\Windows\\|^C:\\Program Files/i.test(p);
    },
    risk: "high",
    description: "Write to system config",
  },
  {
    id: "bash:database-drop",
    tool: "bash",
    matches: (args) => /\bdrop\s+(?:database|table|schema)\b/i.test(argString(args.command)),
    risk: "high",
    description: "Database DROP",
  },
];

const RISK_ORDER: Record<RiskClass, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

function maxRisk(a: RiskClass, b: RiskClass): RiskClass {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

export interface CreateRiskClassifierOptions {
  readonly rules?: readonly RiskRule[];
  readonly logger: Logger;
}

export function createRiskClassifier(opts: CreateRiskClassifierOptions): RiskClassifier {
  const rules = opts.rules ?? builtinRiskRules;

  return {
    classify({ tool, args, workspaceContext }) {
      let highest: RiskClass = "low";
      let matchedRule: string | null = null;
      let reason = "default";

      for (const rule of rules) {
        if (rule.tool !== "*" && rule.tool !== tool) continue;
        let matched = false;
        try {
          matched = rule.matches(args);
        } catch (err) {
          opts.logger.warn({ ruleId: rule.id, err }, "risk rule threw");
          continue;
        }
        if (!matched) continue;
        if (RISK_ORDER[rule.risk] > RISK_ORDER[highest]) {
          highest = rule.risk;
          matchedRule = rule.id;
          reason = rule.description;
        }
      }

      if (workspaceContext?.isProtectedBranch && highest !== "critical") {
        highest = maxRisk(highest, "high");
        if (matchedRule === null) {
          matchedRule = "context:protected_branch_target";
          reason = "Operation targets protected branch";
        }
      }

      return { risk: highest, matchedRule, reason };
    },

    classifyDirectAction({ action, targetRef: _targetRef, isProtectedTarget }) {
      const actionRiskMap: Record<string, RiskClass> = {
        "git.push": "medium",
        "git.force_push": "critical",
        "git.reset": "high",
        "git.branch_delete": "high",
        "git.commit": "low",
        "task.close": "low",
        "task.reset": "high",
      };

      // Two namespaces get auto-approved (low risk):
      //   - `read.*`  — read-only inspection commands. Pattern detected
      //                 in `deriveActionFromToolName` from tool names
      //                 ending in `_search`, `_status`, `_stats`, etc.
      //   - `memory.*` — operations confined to the bot's memory/wiki/
      //                  graph zones. `wiki_*` tools always live here;
      //                  `memory` tool writes live here; `fs.edit/fs.write`
      //                  to paths under known memory dirs are tagged
      //                  `memory.fs.<op>` instead of `fs.<op>`.
      // The operator opts into a memory tool by `pi install`-ing it; per-
      // call approval inside that opt-in zone is needless friction.
      let risk: RiskClass = actionRiskMap[action] ?? "medium";
      if (
        risk === "medium" &&
        (action.startsWith("read.") || action.startsWith("memory."))
      ) {
        risk = "low";
      }
      let reason = `direct action: ${action}`;

      if (
        isProtectedTarget &&
        (action === "git.push" || action === "git.reset" || action === "git.branch_delete")
      ) {
        risk = "critical";
        reason = `direct action against protected branch: ${action}`;
      }
      if (isProtectedTarget && action === "git.force_push") {
        risk = "critical";
        reason = "force push to protected branch";
      }

      return { risk, reason };
    },
  };
}
