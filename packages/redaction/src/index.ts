export {
  CriticalRedactionBlocked,
  PatternCompileError,
  RedactionError,
} from "./errors.js";

export {
  type CompiledPatternSet,
  type PatternCategory,
  type PatternId,
  type RedactionPattern,
  compilePatterns,
  shannonEntropy,
} from "./patterns.js";

export { builtinPatterns } from "./patterns.builtin.js";

export {
  type CriticalPolicy,
  type MultilineState,
  type ProcessContext,
  type RedactionEvent,
  partitionPatterns,
  processLine,
} from "./core.js";

export {
  type RedactStringDetailedOptions,
  type RedactionResult,
  redactString,
  redactStringDetailed,
} from "./oneshot.js";

export {
  type RedactionStats,
  type StreamRedactor,
  type StreamRedactorOptions,
  createStreamRedactor,
} from "./stream.js";
