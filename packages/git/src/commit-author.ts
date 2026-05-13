import type { CommitAuthorEnv } from "./types.js";

export type CommitAuthorMode = "user" | "bot" | "discord_user";

export interface BotIdentity {
  readonly name: string;
  readonly email: string;
}

export interface DiscordUserMapping {
  readonly [userId: string]: { name: string; email: string };
}

export interface CommitTrailerConfig {
  readonly enabled: boolean;
}

export interface CommitAuthorConfig {
  readonly mode: CommitAuthorMode;
  readonly botIdentity: BotIdentity;
  readonly discordUserMapping: DiscordUserMapping;
  readonly trailer: CommitTrailerConfig;
}

export interface CommitAuthorBuilder {
  build(opts: { requestedBy: string; workspaceId: string }): CommitAuthorEnv;
  buildTrailer(opts: {
    workspaceName: string;
    jobId: string;
    requestedBy: string;
  }): string;
}

export function createCommitAuthorBuilder(config: CommitAuthorConfig): CommitAuthorBuilder {
  function build(opts: {
    requestedBy: string;
    workspaceId: string;
  }): CommitAuthorEnv {
    if (config.mode === "user") return {};
    if (config.mode === "bot") {
      return {
        GIT_AUTHOR_NAME: config.botIdentity.name,
        GIT_AUTHOR_EMAIL: config.botIdentity.email,
        GIT_COMMITTER_NAME: config.botIdentity.name,
        GIT_COMMITTER_EMAIL: config.botIdentity.email,
      };
    }
    const mapping = config.discordUserMapping[opts.requestedBy];
    if (mapping === undefined) return {};
    return {
      GIT_AUTHOR_NAME: mapping.name,
      GIT_AUTHOR_EMAIL: mapping.email,
      GIT_COMMITTER_NAME: mapping.name,
      GIT_COMMITTER_EMAIL: mapping.email,
    };
  }

  function buildTrailer(opts: {
    workspaceName: string;
    jobId: string;
    requestedBy: string;
  }): string {
    if (!config.trailer.enabled) return "";
    return [
      "",
      `Pi-Discord-Workspace: ${opts.workspaceName}`,
      `Pi-Discord-Job: ${opts.jobId}`,
      `Pi-Discord-Requested-By: ${opts.requestedBy}`,
    ].join("\n");
  }

  return { build, buildTrailer };
}
