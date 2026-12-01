// docs/10-discord-spec.md §4.6 — InteractionDispatcher.
//
// Routes `interactionCreate` events from discord.js into:
//   - Slash command handlers (from `slash-handlers.ts`) for ChatInputCommand
//   - ApprovalService.handleButtonInteraction for ButtonInteraction
//
// Defer policy (spec §4.6 "Defer 정책"):
//   - Slash commands: always `deferReply` before handler. Handlers use
//     `editReply` exclusively.
//   - Buttons: `deferReply({ephemeral: true})` first, then `editReply`.
//   - 1500ms deferral budget — if defer fails the handler is skipped.
//
// `/pair` is special-cased: it runs even when the user is unauthorized
// (the bot may be ownerless, and `/pair` is how that first owner is
// claimed).

import type { ApprovalService, PairingService } from "@pi-via-discord/core";
import type { Logger } from "@pi-via-discord/observability";
import type {
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  Interaction,
} from "discord.js";
import { MessageFlags } from "discord.js";
import {
  type SlashAutocompleteHandler,
  type SlashCommandContext,
  type SlashCommandHandler,
  type SlashCommandServices,
  createAutocompleteRegistry,
  createHandlerRegistry,
} from "./slash-handlers.js";

export interface InteractionDispatcherOptions {
  readonly client: Client;
  readonly pairing: PairingService;
  readonly approval: ApprovalService;
  readonly services: SlashCommandServices;
  readonly logger: Logger;
  /** Test seam: override the handler registry. */
  readonly handlers?: Record<string, SlashCommandHandler>;
  /** Test seam: override the autocomplete handler registry. */
  readonly autocompleteHandlers?: Record<string, SlashAutocompleteHandler>;
}

export interface InteractionDispatcher {
  start(): void;
  stop(): void;
  /** Test seam: drive a single interaction without depending on Discord events. */
  handle(interaction: Interaction): Promise<void>;
}

export function createInteractionDispatcher(
  opts: InteractionDispatcherOptions,
): InteractionDispatcher {
  const handlers = opts.handlers ?? createHandlerRegistry();
  const autocompleteHandlers = opts.autocompleteHandlers ?? createAutocompleteRegistry();
  let running = false;

  function commandKey(interaction: ChatInputCommandInteraction | AutocompleteInteraction): string {
    // discord.js raises if the subcommand isn't required at definition
    // time — we use getSubcommand(false) to mean "if any subcommand".
    const sub = interaction.options.getSubcommand(false);
    return sub ? `${interaction.commandName}.${sub}` : interaction.commandName;
  }

  async function safeReply(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    text: string,
  ): Promise<void> {
    try {
      if (interaction.deferred) {
        await interaction.editReply({ content: text });
      } else if (!interaction.replied) {
        await interaction.reply({ content: text, flags: MessageFlags.Ephemeral });
      }
    } catch (err) {
      opts.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "interaction safeReply failed",
      );
    }
  }

  async function handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const fullName = commandKey(interaction);

    // /pair is the bootstrap command. It must work even when unauthorized
    // (ownerless bot) — that's the entire point of pairing. Anything else
    // requires authorization.
    if (interaction.commandName !== "pair") {
      const authz = opts.pairing.authorize(interaction.user.id, interaction.guildId);
      if (!authz.authorized) {
        const diag =
          authz.reason === "guild_not_allowed"
            ? ` saw guild_id=${interaction.guildId} user_id=${interaction.user.id}`
            : authz.reason === "not_owner_not_collab"
              ? ` saw user_id=${interaction.user.id}`
              : "";
        try {
          await interaction.reply({
            content: `Not authorized (${authz.reason}).${diag}`,
            flags: MessageFlags.Ephemeral,
          });
        } catch {
          // ignore: token may have expired (>3s)
        }
        return;
      }
    }

    const handler = handlers[fullName] ?? handlers[interaction.commandName];
    if (handler === undefined) {
      try {
        await interaction.reply({
          content: `Unknown command: ${fullName}`,
          flags: MessageFlags.Ephemeral,
        });
      } catch {
        // ignore
      }
      return;
    }

    // Defer before handler. Most handlers do I/O > 1.5s.
    if (!interaction.replied && !interaction.deferred) {
      try {
        await interaction.deferReply(
          // Pairing replies are ephemeral by default — leak less.
          interaction.commandName === "pair" ? { flags: MessageFlags.Ephemeral } : {},
        );
      } catch (err) {
        opts.logger.warn(
          { err: err instanceof Error ? err.message : String(err), fullName },
          "interaction defer failed",
        );
        return;
      }
    }

    const ctx: SlashCommandContext = { interaction, services: opts.services };
    try {
      await handler(ctx);
    } catch (err) {
      opts.logger.error(
        {
          err: err instanceof Error ? err.message : String(err),
          fullName,
          userId: interaction.user.id,
        },
        "slash command handler threw",
      );
      await safeReply(
        interaction,
        `Internal error: ${err instanceof Error ? err.message : "unknown"}`,
      );
    }
  }

  async function handleButton(interaction: ButtonInteraction): Promise<void> {
    if (!interaction.replied && !interaction.deferred) {
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      } catch {
        return;
      }
    }
    try {
      const result = await opts.approval.handleButtonInteraction({
        customId: interaction.customId,
        clickedBy: interaction.user.id,
        messageId: interaction.message.id,
      });
      // After a decision is recorded, mute the original prompt so the user
      // can't click again and so the message reads as "settled". We strip
      // components entirely and append a single-line footer with WHO
      // decided and WHAT. Failure to edit isn't fatal (the decision is
      // already recorded server-side).
      if (result.ok && isApprovalDecisionReply(result.replyText)) {
        try {
          const original = interaction.message.content ?? "";
          await interaction.message.edit({
            content: `${original}\n— *${result.replyText.replace(/\.$/, "")} by <@${interaction.user.id}>*`,
            components: [],
          });
        } catch (editErr) {
          opts.logger.warn(
            { err: editErr instanceof Error ? editErr.message : String(editErr) },
            "approval message edit (button strip) failed",
          );
        }
      }
      await safeReply(interaction, result.replyText);
    } catch (err) {
      opts.logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        "button handler threw",
      );
      await safeReply(
        interaction,
        `Internal error: ${err instanceof Error ? err.message : "unknown"}`,
      );
    }
  }

  function isAutocompleteInteraction(
    interaction: Interaction,
  ): interaction is AutocompleteInteraction {
    const maybe = interaction as { isAutocomplete?: unknown };
    return typeof maybe.isAutocomplete === "function" && maybe.isAutocomplete() === true;
  }

  async function handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const fullName = commandKey(interaction);
    const handler = autocompleteHandlers[fullName] ?? autocompleteHandlers[interaction.commandName];
    if (handler === undefined) {
      await interaction.respond([]);
      return;
    }
    try {
      await handler({ interaction, services: opts.services });
    } catch (err) {
      opts.logger.warn(
        { err: err instanceof Error ? err.message : String(err), fullName },
        "autocomplete handler failed",
      );
      try {
        await interaction.respond([]);
      } catch {
        // ignore expired interaction token
      }
    }
  }

  async function handle(interaction: Interaction): Promise<void> {
    try {
      if (isAutocompleteInteraction(interaction)) {
        await handleAutocomplete(interaction);
      } else if (interaction.isChatInputCommand()) {
        await handleSlashCommand(interaction);
      } else if (interaction.isButton()) {
        await handleButton(interaction);
      }
    } catch (err) {
      opts.logger.error(
        {
          err: err instanceof Error ? err.message : String(err),
          interactionType: interaction.type,
        },
        "interaction dispatch error",
      );
    }
  }

  const listener = (interaction: Interaction): void => {
    void handle(interaction);
  };

  return {
    start(): void {
      if (running) return;
      running = true;
      opts.client.on("interactionCreate", listener);
    },
    stop(): void {
      if (!running) return;
      running = false;
      opts.client.off("interactionCreate", listener);
    },
    handle,
  };
}

/**
 * Only mutate the original approval message when the click actually
 * recorded a decision. Other ok=true replies (info-style "Already
 * decided", "approval not found", etc.) shouldn't strip buttons —
 * the message either no longer has them or belongs to another flow.
 */
function isApprovalDecisionReply(replyText: string): boolean {
  return (
    replyText === "Approved." ||
    replyText === "Denied." ||
    replyText === "Proceeding." ||
    replyText === "Aborted."
  );
}
