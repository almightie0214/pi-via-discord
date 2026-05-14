// docs/07-job-runtime-spec.md §4.11.

import type { Logger } from "@pi-via-discord/observability";
import type { Database, JobRepo, OutboxRepo, WorkspaceRow } from "@pi-via-discord/storage";
import { createJobRepo, createOutboxRepo } from "@pi-via-discord/storage";
import type {
  FilteredMessage,
  IncomingMessage,
  NLClassification,
} from "../message-pipeline/index.js";
import type { JobDispatcher } from "./dispatcher.js";

export interface ControlBus {
  dispatch(opts: {
    msg: FilteredMessage | IncomingMessage;
    workspace: WorkspaceRow;
    role: "owner" | "contributor" | "viewer";
    classification: NLClassification;
    riskRaised: boolean | undefined;
  }): Promise<void>;
}

export interface CreateControlBusOptions {
  readonly db: Database;
  readonly jobDispatcher: JobDispatcher;
  readonly logger: Logger;
}

export function createControlBus(opts: CreateControlBusOptions): ControlBus {
  const jobs: JobRepo = createJobRepo(opts.db);
  const outbox: OutboxRepo = createOutboxRepo(opts.db);

  return {
    async dispatch({ msg, workspace, role, classification }) {
      const alias = classification.commandAlias;
      if (alias === undefined) {
        opts.logger.warn({ msgId: msg.messageId }, "control lane but no command alias");
        return;
      }
      const command = alias.command;

      if (role === "viewer" && command !== "pi.cancel") {
        opts.logger.info({ msgId: msg.messageId, role, command }, "viewer command rejected");
        return;
      }

      switch (command) {
        case "pi.cancel": {
          const active = opts.jobDispatcher.getActiveJob(workspace.id);
          if (active === null) {
            outbox.enqueue({
              threadId: workspace.threadId,
              kind: "system_notice",
              payload: {
                templateId: "job.no_active_job",
                args: {},
              },
            });
            return;
          }
          if (role === "viewer") {
            const jobRow = jobs.getById(active.jobId);
            if (jobRow === null || jobRow.requestedBy !== msg.authorId) {
              return;
            }
          }
          await opts.jobDispatcher.cancel({
            workspaceId: workspace.id,
            jobId: active.jobId,
            reason: "user_cancel",
            requestedBy: msg.authorId,
          });
          return;
        }
        case "pi.mode":
          // Mode-switch wiring lands when pi RPC `set_steering_mode` is wired
          // through the dispatcher (M9 / M10). For now the alias is logged.
          opts.logger.info(
            { msgId: msg.messageId, command, args: alias.args },
            "pi.mode received (deferred)",
          );
          return;
        case "task.close":
          // task.close is handled by §05 WorkspaceService.closeTask;
          // ControlBus surfaces the intent for callers that wire to it.
          opts.logger.info(
            { msgId: msg.messageId, command },
            "task.close received — caller routes to WorkspaceService",
          );
          return;
        default:
          opts.logger.warn({ msgId: msg.messageId, command }, "unknown control command");
      }
    },
  };
}
