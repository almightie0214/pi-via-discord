import type { WorkspaceRow } from "@pi-via-discord/storage";
import type { WorkspaceRole } from "./lane-router.js";
import type { DebounceBatch, FilteredMessage, NLClassification } from "./types.js";

/** An image attachment ready to be forwarded to pi's prompt RPC. */
export interface DispatchImageInput {
  readonly data: string; // base64
  readonly mimeType: string;
}

/**
 * docs/07-job-runtime-spec.md interface stub.
 * M7 wires the call sites; M8 provides the production implementation.
 */
export interface JobDispatcher {
  dispatchReadJob(opts: {
    msg: FilteredMessage;
    workspace: WorkspaceRow;
    role: WorkspaceRole;
    classification: NLClassification;
    content: string;
    images?: readonly DispatchImageInput[];
  }): Promise<void>;
  dispatchMutateJob(opts: {
    workspace: WorkspaceRow;
    role: WorkspaceRole;
    batch: DebounceBatch;
    riskRaised: boolean;
    images?: readonly DispatchImageInput[];
  }): Promise<void>;
}

/**
 * docs/07-job-runtime-spec.md control bus stub.
 */
export interface ControlBus {
  dispatch(opts: {
    msg: FilteredMessage;
    workspace: WorkspaceRow;
    role: WorkspaceRole;
    classification: NLClassification;
    riskRaised: boolean | undefined;
  }): Promise<void>;
}
