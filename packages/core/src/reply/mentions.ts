// docs/09-reply-render-spec.md §4.6.
//
// Fail-closed: default returns parse=[], no users, no roles, no @everyone.
// Caller MUST opt-in by passing allowedUsers/allowRoles/allowEveryone. We
// never echo a user-controlled mention list back without filtering.

import type { AllowedMentions } from "./types.js";

export interface BuildAllowedMentionsOptions {
  readonly allowedUsers?: readonly string[];
  readonly allowRoles?: boolean;
  readonly allowEveryone?: boolean;
  readonly pingRepliedUser?: boolean;
}

export function buildAllowedMentions(opts: BuildAllowedMentionsOptions = {}): AllowedMentions {
  const parse: ("users" | "roles" | "everyone")[] = [];

  // We never trust a free-form parse list. Each parse value is opt-in.
  if (opts.allowRoles === true) parse.push("roles");
  if (opts.allowEveryone === true) parse.push("everyone");

  // Users: prefer the explicit-id list over parse="users" because the spec
  // surface lets the caller restrict to specific user ids (e.g. just the
  // job requester). Empty list → no users pinged at all.
  const users = (opts.allowedUsers ?? []).filter((id) => id.length > 0);

  const out: AllowedMentions = {
    parse,
    ...(users.length > 0 ? { users: [...users] } : {}),
    ...(opts.pingRepliedUser === true ? { repliedUser: true } : {}),
  };
  return out;
}
