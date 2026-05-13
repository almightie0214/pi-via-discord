export {
  ChannelTypeMismatchError,
  NotAGitRepositoryError,
  OriginAlreadyBoundError,
  ProjectAlreadyBoundError,
  ProjectError,
  ProjectNotFoundError,
  RemoteNotFoundError,
  RepoPathInvalidError,
  RepoPathTraversalError,
} from "./errors.js";

export type {
  BindFailReason,
  BindRequest,
  BindResult,
  BindWarning,
  CwdMatchResult,
  MoveRequest,
  MoveResult,
  ProjectStatusReport,
  RepoDetectionResult,
  UnbindResult,
} from "./types.js";

export { normalizeOriginUrl } from "./normalize.js";

export {
  type CreateProjectServiceOptions,
  type ProjectService,
  createProjectService,
} from "./service.js";
