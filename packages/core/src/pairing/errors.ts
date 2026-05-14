import { BaseError, PermanentError } from "@pi-via-discord/types";

export class PairingError extends BaseError {}
export class PairingCodeExpired extends PairingError {}
export class PairingCodeInvalid extends PairingError {}
export class AlreadyPaired extends PairingError {}
export class GuildNotAllowed extends PairingError {}
export class MultipleOwnerCollision extends PairingError {}
export class InvalidGuildId extends PermanentError {}
export class InvalidApplicationId extends PermanentError {}
export class InvalidUserId extends PermanentError {}
