import { describe, expect, it } from "vitest";
import { adaptDiscordMessage } from "../../src/index.js";

const APP_ID = "111111111111111111";

describe("adaptDiscordMessage", () => {
  it("maps a basic text channel message", () => {
    const out = adaptDiscordMessage(
      {
        id: "1000",
        channelId: "777",
        channelType: 0,
        guildId: "555",
        author: { id: "u-1", bot: false },
        content: "hello",
      },
      { applicationId: APP_ID, source: "gateway" },
    );
    expect(out.messageId).toBe("1000");
    expect(out.channelType).toBe("TEXT");
    expect(out.isBot).toBe(false);
    expect(out.isWebhook).toBe(false);
    expect(out.content).toBe("hello");
    expect(out.source).toBe("gateway");
  });

  it("detects bot author", () => {
    const out = adaptDiscordMessage(
      {
        id: "1",
        channelId: "c",
        channelType: 0,
        author: { id: "u", bot: true },
      },
      { applicationId: APP_ID },
    );
    expect(out.isBot).toBe(true);
  });

  it("detects webhook by webhookId", () => {
    const out = adaptDiscordMessage(
      {
        id: "1",
        channelId: "c",
        channelType: 0,
        author: { id: "u" },
        webhookId: "wh-1",
      },
      { applicationId: APP_ID },
    );
    expect(out.isWebhook).toBe(true);
  });

  it("recognizes thread channel types", () => {
    expect(
      adaptDiscordMessage(
        { id: "1", channelId: "c", channelType: 11, author: { id: "u" } },
        { applicationId: APP_ID },
      ).channelType,
    ).toBe("THREAD_PUBLIC");
    expect(
      adaptDiscordMessage(
        { id: "1", channelId: "c", channelType: 12, author: { id: "u" } },
        { applicationId: APP_ID },
      ).channelType,
    ).toBe("THREAD_PRIVATE");
    expect(
      adaptDiscordMessage(
        { id: "1", channelId: "c", channelType: 15, author: { id: "u" } },
        { applicationId: APP_ID },
      ).channelType,
    ).toBe("FORUM_POST");
  });

  it("detects bot mentions via has()", () => {
    const out = adaptDiscordMessage(
      {
        id: "1",
        channelId: "c",
        channelType: 0,
        author: { id: "u" },
        mentions: { has: (id) => id === APP_ID },
      },
      { applicationId: APP_ID },
    );
    expect(out.mentionsBot).toBe(true);
  });

  it("flattens attachment arrays and Maps", () => {
    const out = adaptDiscordMessage(
      {
        id: "1",
        channelId: "c",
        channelType: 0,
        author: { id: "u" },
        attachments: [
          {
            id: "a1",
            filename: "x.png",
            contentType: "image/png",
            size: 100,
            url: "https://x/a1",
            proxyURL: "https://x/a1",
          },
        ],
      },
      { applicationId: APP_ID },
    );
    expect(out.attachments).toHaveLength(1);
    expect(out.attachments[0]?.filename).toBe("x.png");
  });

  it("preserves forum tags and thread name", () => {
    const out = adaptDiscordMessage(
      {
        id: "1",
        channelId: "c",
        channelType: 15,
        author: { id: "u" },
        appliedTags: ["bug", "high"],
        threadName: "thread-x",
      },
      { applicationId: APP_ID },
    );
    expect(out.forumTags).toEqual(["bug", "high"]);
    expect(out.threadName).toBe("thread-x");
  });
});
