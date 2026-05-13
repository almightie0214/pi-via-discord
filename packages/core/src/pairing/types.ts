// docs/03-pairing-spec.md §2.

export type PairingMode =
  | "unpaired"
  | "config"
  | "dm_code"
  | "auto_first_guild"
  | "cli_set";

export type PairingSetMode = Exclude<PairingMode, "unpaired">;

export type CollaboratorRole = "viewer" | "contributor";

export interface Collaborator {
  userId: string;
  role: CollaboratorRole;
  addedAt: string;
  addedBy: string;
  note: string | null;
}

export interface PairingState {
  ownerId: string | null;
  applicationId: string | null;
  pairedAt: string | null;
  pairedMode: PairingMode | null;
  deviceHostname: string | null;
  deviceId: string | null;
  allowedGuildIds: string[];
  collaborators: Collaborator[];
}

export type ClaimFailReason =
  | "invalid_code"
  | "expired"
  | "already_paired"
  | "guild_not_allowed"
  | "dm_only";

export type ClaimResult =
  | { ok: true; ownerId: string }
  | { ok: false; reason: ClaimFailReason };

export interface AuthorizationResult {
  authorized: boolean;
  role: "owner" | "contributor" | "viewer" | null;
  reason?: "not_owner_not_collab" | "guild_not_allowed" | "no_pairing";
}
