import type { Config } from "@pi-via-discord/config";
import type { Logger } from "@pi-via-discord/observability";
import type { WorkspaceRow } from "@pi-via-discord/storage";
import type { IncomingMessage, LaneClassification } from "./types.js";
import type { NLClassification } from "./types.js";

export type WorkspaceRole = "owner" | "contributor" | "viewer";

export interface LaneRouter {
  route(opts: {
    msg: IncomingMessage;
    nl: NLClassification;
    workspace: WorkspaceRow | null;
    role: WorkspaceRole | null;
  }): LaneClassification;
}

export interface CreateLaneRouterOptions {
  readonly config: Config;
  readonly logger: Logger;
}

export function createLaneRouter(_opts: CreateLaneRouterOptions): LaneRouter {
  return {
    route({ nl, workspace, role }) {
      if (workspace !== null && workspace.status === "ignored") {
        return { lane: "ignored", ignoreReason: "workspace_ignored" };
      }
      if (workspace !== null && workspace.status !== "active") {
        return { lane: "ignored", ignoreReason: "workspace_not_active" };
      }

      if (role === "viewer" && nl.lane !== "read" && nl.lane !== "control") {
        return { lane: "ignored", ignoreReason: "unauthorized_user" };
      }

      if (nl.lane === "ignored") {
        const base: LaneClassification = {
          lane: "ignored",
          ignoreReason: "lane_negation",
          ...(nl.commandAlias ? { commandAlias: nl.commandAlias } : {}),
        };
        return base;
      }

      const riskRaised = nl.fallback === "raise_risk";
      const out: LaneClassification = {
        lane: nl.lane,
        ...(nl.commandAlias ? { commandAlias: nl.commandAlias } : {}),
        ...(riskRaised ? { riskRaised: true } : {}),
      };
      return out;
    },
  };
}
