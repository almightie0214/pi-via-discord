export {
  LogRotationFailed,
  LogWriteFailed,
  ObservabilityError,
} from "./errors.js";

export {
  type RollingFileStreamOptions,
  RollingFileStream,
  createRollingFileStream,
} from "./rolling-file-stream.js";

export {
  type LogLevel,
  type Logger,
  type LoggerOptions,
  createNoopLogger,
  createRootLogger,
} from "./logger.js";

export {
  type CreateJobLoggerOptions,
  type JobLogger,
  createJobLogger,
} from "./job-logger.js";

export {
  type Counter,
  type HistogramSnapshot,
  type MetricsRegistry,
  type MetricsSnapshot,
  createMetricsRegistry,
} from "./metrics.js";

export {
  JOB_EVENT_KINDS,
  type JobEventKind,
  type JobEventPayload,
  serializeJobEventPayload,
} from "./job-events.js";

export {
  type InfoSnapshot,
  buildInfoSnapshot,
} from "./info.js";

/** Retained for callers that consumed the minimal M2 surface. */
export type LogContext = Readonly<Record<string, unknown>>;
