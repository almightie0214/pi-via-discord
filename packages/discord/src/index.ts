export type {
  AdaptedMessage,
  ConnectionStatus,
  DisconnectInfo,
  GuildInfo,
  RateLimitInfo,
  RawDiscordAttachment,
  RawDiscordMessage,
  ThreadDeleteEvent,
} from "./types.js";

export {
  adaptDiscordMessage,
  type MessageAdapterOptions,
} from "./message-adapter.js";

export {
  createMessageDispatcher,
  createThreadDispatcher,
  type CreateMessageDispatcherOptions,
  type CreateThreadDispatcherOptions,
  type DiscordEventSource,
  type MessageDispatcher,
  type ThreadDispatcher,
} from "./dispatchers.js";

export {
  createDiscordClient,
  type DiscordClientOptions,
  type DiscordClientWrapper,
  type EditFailureReason,
  type EditResult,
  type EditThreadMessageRequest,
  type OutboxSenderPort,
  type SendFailureReason,
  type SendResult,
  type SendThreadMessageRequest,
} from "./discord-client.js";

export {
  createOutboxSender,
  type OutboxSender,
  type OutboxSenderOptions,
} from "./outbox-sender.js";

export {
  type SlashCommandChoice,
  type SlashCommandDefinition,
  type SlashCommandOption,
  SPEC_SLASH_COMMANDS,
  splitForRegistration,
} from "./slash-commands.js";

export {
  createHandlerRegistry,
  type SlashCommandContext,
  type SlashCommandHandler,
  type SlashCommandServices,
} from "./slash-handlers.js";

export {
  createInteractionDispatcher,
  type InteractionDispatcher,
  type InteractionDispatcherOptions,
} from "./interaction-dispatcher.js";
