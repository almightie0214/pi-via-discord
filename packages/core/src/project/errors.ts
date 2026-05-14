import { BaseError, PermanentError } from "@pi-via-discord/types";

export class ProjectError extends BaseError {}
export class ProjectAlreadyBoundError extends ProjectError {}
export class OriginAlreadyBoundError extends ProjectError {}
export class RepoPathInvalidError extends PermanentError {}
export class RepoPathTraversalError extends PermanentError {}
export class RemoteNotFoundError extends ProjectError {}
export class NotAGitRepositoryError extends ProjectError {}
export class ProjectNotFoundError extends ProjectError {}
export class ChannelTypeMismatchError extends ProjectError {}
