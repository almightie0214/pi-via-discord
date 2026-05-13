export type {
  AttachmentCategory,
  AttachmentDecision,
  AttachmentDecisionKind,
  DebounceBatch,
  DebounceFlushReason,
  DebounceStats,
  FilteredMessage,
  IgnoreReason,
  IncomingAttachment,
  IncomingMessage,
  Lane,
  LaneClassification,
  MessageChannelType,
  MessageSource,
  NLClassification,
  NLClassificationMatched,
  NLCommandAlias,
  NLFallback,
  ProcessingDecision,
} from "./types.js";

export {
  AttachmentBlocked,
  AttachmentDownloadFailed,
  AttachmentTooLarge,
  IntentNotAvailable,
  MessagePipelineError,
} from "./errors.js";

export {
  builtinNLPatterns,
  createNLClassifier,
  type CreateNLClassifierOptions,
  type NLClassifier,
  type NLPattern,
} from "./nl-classifier.js";

export {
  createLaneRouter,
  type CreateLaneRouterOptions,
  type LaneRouter,
  type WorkspaceRole,
} from "./lane-router.js";

export {
  createDebounceWindow,
  type CreateDebounceWindowOptions,
  type DebounceFlushHandler,
  type DebounceWindow,
} from "./debounce.js";

export {
  createAttachmentProcessor,
  type AttachmentProcessor,
  type CreateAttachmentProcessorOptions,
} from "./attachments.js";

export type {
  ControlBus as MessagePipelineControlBus,
  JobDispatcher as MessagePipelineJobDispatcher,
} from "./dispatch-ports.js";

export {
  createMessagePipeline,
  type CreateMessagePipelineOptions,
  type MessagePipeline,
} from "./pipeline.js";
