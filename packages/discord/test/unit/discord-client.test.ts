// M12 P2 — discord-client adapter unit tests.
//
// We pass a fake Client whose surface matches the slice of discord.js we
// touch. No network calls; no real gateway connection.

import { createNoopLogger } from "@pi-via-discord/observability";
import type { Client } from "discord.js";
import { Events } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { createDiscordClient } from "../../src/discord-client.js";

interface FakeChannel {
  send: ReturnType<typeof vi.fn>;
  messages: { fetch: ReturnType<typeof vi.fn> };
}

interface FakeUser {
  send: ReturnType<typeof vi.fn>;
}

interface FakeMessage {
  edit: ReturnType<typeof vi.fn>;
}

function makeClient(overrides: Partial<Client> = {}): Client {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const c: Record<string, unknown> = {
    on: (event: string, handler: (...args: unknown[]) => void) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return c;
    },
    once: (_event: string, _handler: () => void) => c,
    isReady: () => true,
    login: vi.fn().mockResolvedValue("ok"),
    destroy: vi.fn().mockResolvedValue(undefined),
    application: { id: "app-1", commands: { set: vi.fn().mockResolvedValue(undefined) } },
    users: { fetch: vi.fn() },
    channels: { fetch: vi.fn() },
    /** test helper to fire an event into the registered handlers */
    __fire(event: string, arg: unknown): void {
      for (const h of handlers.get(event) ?? []) h(arg);
    },
    ...overrides,
  };
  return c as unknown as Client;
}

describe("createDiscordClient — DiscordEventSource", () => {
  it("forwards messageCreate to the registered handler", () => {
    const client = makeClient();
    const wrapper = createDiscordClient({
      token: "t",
      applicationId: "app-1",
      logger: createNoopLogger(),
      client,
    });
    const received: unknown[] = [];
    wrapper.eventSource.on("messageCreate", (raw) => received.push(raw));
    const fakeMsg = { id: "msg-1", channelId: "chan-1", content: "hi" };
    (client as unknown as { __fire: (e: string, m: unknown) => void }).__fire(
      Events.MessageCreate,
      fakeMsg,
    );
    expect(received).toEqual([fakeMsg]);
  });

  it("forwards messageDelete with messageId + channelId only", () => {
    const client = makeClient();
    const wrapper = createDiscordClient({
      token: "t",
      applicationId: "app-1",
      logger: createNoopLogger(),
      client,
    });
    const received: Array<{ messageId: string; channelId: string }> = [];
    wrapper.eventSource.on("messageDelete", (info) => received.push(info));
    (client as unknown as { __fire: (e: string, m: unknown) => void }).__fire(
      Events.MessageDelete,
      { id: "msg-7", channelId: "chan-9", content: "removed" },
    );
    expect(received).toEqual([{ messageId: "msg-7", channelId: "chan-9" }]);
  });
});

describe("createDiscordClient — DiscordRecoveryPort", () => {
  it("sendOwnerDms fetches user once and sends each DM", async () => {
    const fakeUser: FakeUser = { send: vi.fn().mockResolvedValue(undefined) };
    const client = makeClient({
      users: { fetch: vi.fn().mockResolvedValue(fakeUser) } as unknown as Client["users"],
    });
    const wrapper = createDiscordClient({
      token: "t",
      applicationId: "app-1",
      ownerUserId: "999",
      logger: createNoopLogger(),
      client,
    });
    await wrapper.recoveryPort.sendOwnerDms([
      { kind: "info", templateId: "a", args: {} },
      { kind: "warn", templateId: "b", args: { x: 1 } },
    ]);
    expect((client.users.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    expect(fakeUser.send.mock.calls).toHaveLength(2);
  });

  it("sendOwnerDms is a warn-and-skip when ownerUserId is absent", async () => {
    const fetchSpy = vi.fn();
    const client = makeClient({
      users: { fetch: fetchSpy } as unknown as Client["users"],
    });
    const wrapper = createDiscordClient({
      token: "t",
      applicationId: "app-1",
      logger: createNoopLogger(),
      client,
    });
    await wrapper.recoveryPort.sendOwnerDms([{ kind: "info", templateId: "a", args: {} }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sendOwnerDmNow fetches and sends without batching", async () => {
    const fakeUser: FakeUser = { send: vi.fn().mockResolvedValue(undefined) };
    const client = makeClient({
      users: { fetch: vi.fn().mockResolvedValue(fakeUser) } as unknown as Client["users"],
    });
    const wrapper = createDiscordClient({
      token: "t",
      applicationId: "app-1",
      ownerUserId: "999",
      logger: createNoopLogger(),
      client,
    });
    await wrapper.recoveryPort.sendOwnerDmNow({
      kind: "info",
      templateId: "recovery.cwd_matched",
      args: { projectName: "p" },
    });
    expect(fakeUser.send.mock.calls).toHaveLength(1);
  });

  it("registerSlashCommandsIfChanged returns (false, false, 0) when no defs", async () => {
    const client = makeClient();
    const wrapper = createDiscordClient({
      token: "t",
      applicationId: "app-1",
      logger: createNoopLogger(),
      client,
    });
    const r = await wrapper.recoveryPort.registerSlashCommandsIfChanged();
    expect(r).toEqual({ registered: false, changed: false, commandCount: 0 });
  });

  it("registerSlashCommandsIfChanged calls commands.set when defs present", async () => {
    const setSpy = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({
      application: { id: "app-1", commands: { set: setSpy } } as unknown as Client["application"],
    });
    const wrapper = createDiscordClient({
      token: "t",
      applicationId: "app-1",
      logger: createNoopLogger(),
      client,
      slashCommands: [{ name: "info", description: "info" }],
    });
    const r = await wrapper.recoveryPort.registerSlashCommandsIfChanged();
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(r.commandCount).toBe(1);
    expect(r.registered).toBe(true);
  });
});

describe("createDiscordClient — OutboxSenderPort", () => {
  function fakeChannel(): FakeChannel {
    return {
      send: vi.fn().mockResolvedValue({ id: "msg-sent-1" }),
      messages: { fetch: vi.fn() },
    };
  }

  it("sendThreadMessage returns ok=true with messageId", async () => {
    const channel = fakeChannel();
    const client = makeClient({
      channels: { fetch: vi.fn().mockResolvedValue(channel) } as unknown as Client["channels"],
    });
    const wrapper = createDiscordClient({
      token: "t",
      applicationId: "app-1",
      logger: createNoopLogger(),
      client,
    });
    const r = await wrapper.senderPort.sendThreadMessage({
      threadId: "thread-1",
      content: "hello",
    });
    expect(r).toEqual({ ok: true, messageId: "msg-sent-1" });
    expect(channel.send).toHaveBeenCalledWith({
      content: "hello",
      allowedMentions: { parse: [] }, // fail-closed default
    });
  });

  it("sendThreadMessage returns thread_not_found when channel.fetch yields null", async () => {
    const client = makeClient({
      channels: { fetch: vi.fn().mockResolvedValue(null) } as unknown as Client["channels"],
    });
    const wrapper = createDiscordClient({
      token: "t",
      applicationId: "app-1",
      logger: createNoopLogger(),
      client,
    });
    const r = await wrapper.senderPort.sendThreadMessage({
      threadId: "thread-1",
      content: "hello",
    });
    expect(r).toEqual({ ok: false, reason: "thread_not_found" });
  });

  it("editMessage returns ok=true after channel + message fetch + edit", async () => {
    const fakeMessage: FakeMessage = { edit: vi.fn().mockResolvedValue(undefined) };
    const channel: FakeChannel = {
      send: vi.fn(),
      messages: { fetch: vi.fn().mockResolvedValue(fakeMessage) },
    };
    const client = makeClient({
      channels: { fetch: vi.fn().mockResolvedValue(channel) } as unknown as Client["channels"],
    });
    const wrapper = createDiscordClient({
      token: "t",
      applicationId: "app-1",
      logger: createNoopLogger(),
      client,
    });
    const r = await wrapper.senderPort.editMessage({
      threadId: "thread-1",
      messageId: "msg-5",
      content: "edited",
    });
    expect(r).toEqual({ ok: true });
    expect(channel.messages.fetch).toHaveBeenCalledWith("msg-5");
    expect(fakeMessage.edit).toHaveBeenCalledWith({
      content: "edited",
      allowedMentions: { parse: [] },
    });
  });
});
