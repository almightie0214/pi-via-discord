// Unit tests for the InteractionDispatcher (docs/10-discord-spec.md §4.6).
//
// We don't go through discord.js — the dispatcher accepts an `Interaction`
// shape that we hand-construct. Slash command handlers are stubbed via the
// `handlers` test seam so we can assert the dispatcher routes correctly.

import type { ApprovalService, PairingService } from "@pi-via-discord/core";
import { createNoopLogger } from "@pi-via-discord/observability";
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  Interaction,
} from "discord.js";
import { MessageFlags } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { createInteractionDispatcher } from "../../src/interaction-dispatcher.js";
import type { SlashCommandServices } from "../../src/slash-handlers.js";

function fakeClient(): Client {
  return { on: vi.fn(), off: vi.fn() } as unknown as Client;
}

function fakePairing(authorized: boolean): PairingService {
  return {
    authorize: vi.fn().mockReturnValue({ authorized, role: authorized ? "owner" : null }),
    tryClaimWithCode: vi.fn().mockReturnValue({ ok: true, ownerId: "owner-1" }),
  } as unknown as PairingService;
}

function fakeApproval(replyText: string): ApprovalService {
  return {
    handleButtonInteraction: vi.fn().mockResolvedValue({
      kind: "approval",
      replyText,
    }),
  } as unknown as ApprovalService;
}

function fakeSlashInteraction(opts: {
  commandName: string;
  subcommand?: string;
  userId?: string;
  guildId?: string | null;
}): ChatInputCommandInteraction {
  return {
    commandName: opts.commandName,
    isChatInputCommand: () => true,
    isButton: () => false,
    user: { id: opts.userId ?? "user-1" },
    guildId: opts.guildId ?? "guild-1",
    options: {
      getSubcommand: (_required?: boolean) => opts.subcommand ?? null,
      getString: () => null,
      getInteger: () => null,
      getBoolean: () => null,
    },
    replied: false,
    deferred: false,
    reply: vi.fn().mockResolvedValue(undefined),
    deferReply: vi.fn().mockImplementation(function (this: { deferred: boolean }) {
      this.deferred = true;
      return Promise.resolve(undefined);
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
  } as unknown as ChatInputCommandInteraction;
}

function fakeButtonInteraction(opts: {
  customId: string;
  userId?: string;
  messageId?: string;
}): ButtonInteraction {
  return {
    isChatInputCommand: () => false,
    isButton: () => true,
    customId: opts.customId,
    user: { id: opts.userId ?? "owner-1" },
    message: { id: opts.messageId ?? "msg-1" },
    replied: false,
    deferred: false,
    reply: vi.fn().mockResolvedValue(undefined),
    deferReply: vi.fn().mockImplementation(function (this: { deferred: boolean }) {
      this.deferred = true;
      return Promise.resolve(undefined);
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
  } as unknown as ButtonInteraction;
}

const SERVICES_STUB = {} as unknown as SlashCommandServices;

describe("InteractionDispatcher — slash command routing", () => {
  it("routes a top-level command to the matching handler", async () => {
    const helpHandler = vi.fn();
    const dispatcher = createInteractionDispatcher({
      client: fakeClient(),
      pairing: fakePairing(true),
      approval: fakeApproval(""),
      services: SERVICES_STUB,
      logger: createNoopLogger(),
      handlers: { help: helpHandler },
    });
    const interaction = fakeSlashInteraction({ commandName: "help" });
    await dispatcher.handle(interaction as Interaction);
    expect(helpHandler).toHaveBeenCalledTimes(1);
  });

  it("routes a subcommand using `command.subcommand` key", async () => {
    const bindHandler = vi.fn();
    const dispatcher = createInteractionDispatcher({
      client: fakeClient(),
      pairing: fakePairing(true),
      approval: fakeApproval(""),
      services: SERVICES_STUB,
      logger: createNoopLogger(),
      handlers: { "project.bind": bindHandler },
    });
    const interaction = fakeSlashInteraction({
      commandName: "project",
      subcommand: "bind",
    });
    await dispatcher.handle(interaction as Interaction);
    expect(bindHandler).toHaveBeenCalledTimes(1);
  });

  it("rejects unauthorized users with 'Not authorized.'", async () => {
    const fakeHandler = vi.fn();
    const interaction = fakeSlashInteraction({ commandName: "info" });
    const dispatcher = createInteractionDispatcher({
      client: fakeClient(),
      pairing: fakePairing(false),
      approval: fakeApproval(""),
      services: SERVICES_STUB,
      logger: createNoopLogger(),
      handlers: { info: fakeHandler },
    });
    await dispatcher.handle(interaction as Interaction);
    expect(fakeHandler).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Not authorized (undefined).",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("allows /pair even when unauthorized", async () => {
    const pairHandler = vi.fn();
    const interaction = fakeSlashInteraction({
      commandName: "pair",
      guildId: null,
    });
    const dispatcher = createInteractionDispatcher({
      client: fakeClient(),
      pairing: fakePairing(false), // ownerless bot, unauthorized
      approval: fakeApproval(""),
      services: SERVICES_STUB,
      logger: createNoopLogger(),
      handlers: { pair: pairHandler },
    });
    await dispatcher.handle(interaction as Interaction);
    expect(pairHandler).toHaveBeenCalledTimes(1);
  });

  it("defers the reply before invoking the handler", async () => {
    const interaction = fakeSlashInteraction({ commandName: "info" });
    const dispatcher = createInteractionDispatcher({
      client: fakeClient(),
      pairing: fakePairing(true),
      approval: fakeApproval(""),
      services: SERVICES_STUB,
      logger: createNoopLogger(),
      handlers: { info: vi.fn() },
    });
    await dispatcher.handle(interaction as Interaction);
    expect(interaction.deferReply).toHaveBeenCalledTimes(1);
  });

  it("replies with 'Unknown command' for an unmapped command", async () => {
    const interaction = fakeSlashInteraction({ commandName: "nope" });
    const dispatcher = createInteractionDispatcher({
      client: fakeClient(),
      pairing: fakePairing(true),
      approval: fakeApproval(""),
      services: SERVICES_STUB,
      logger: createNoopLogger(),
      handlers: { info: vi.fn() },
    });
    await dispatcher.handle(interaction as Interaction);
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Unknown command: nope",
      flags: MessageFlags.Ephemeral,
    });
  });
});

describe("InteractionDispatcher — button routing", () => {
  it("delegates ButtonInteraction to ApprovalService.handleButtonInteraction", async () => {
    const interaction = fakeButtonInteraction({
      customId: "approval:abc:nonce:approve",
    });
    const approval = fakeApproval("Approved by you.");
    const dispatcher = createInteractionDispatcher({
      client: fakeClient(),
      pairing: fakePairing(true),
      approval,
      services: SERVICES_STUB,
      logger: createNoopLogger(),
      handlers: {},
    });
    await dispatcher.handle(interaction as Interaction);
    expect(approval.handleButtonInteraction).toHaveBeenCalledWith({
      customId: "approval:abc:nonce:approve",
      clickedBy: "owner-1",
      messageId: "msg-1",
    });
    expect(interaction.editReply).toHaveBeenCalledWith({ content: "Approved by you." });
  });
});
