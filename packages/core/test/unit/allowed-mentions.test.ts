import { describe, expect, it } from "vitest";
import { buildAllowedMentions } from "../../src/reply/index.js";

describe("buildAllowedMentions — fail-closed defaults", () => {
  it("returns empty parse list with no opts", () => {
    const m = buildAllowedMentions();
    expect(m.parse).toEqual([]);
    expect(m.users).toBeUndefined();
    expect(m.roles).toBeUndefined();
    expect(m.repliedUser).toBeUndefined();
  });

  it("never enables @everyone unless explicit", () => {
    const m = buildAllowedMentions({ allowedUsers: ["111"] });
    expect(m.parse).not.toContain("everyone");
  });

  it("never enables role mentions unless explicit", () => {
    const m = buildAllowedMentions({ allowedUsers: ["111"] });
    expect(m.parse).not.toContain("roles");
  });

  it("explicit allowRoles adds 'roles' to parse", () => {
    const m = buildAllowedMentions({ allowRoles: true });
    expect(m.parse).toContain("roles");
  });

  it("explicit allowEveryone adds 'everyone' to parse", () => {
    const m = buildAllowedMentions({ allowEveryone: true });
    expect(m.parse).toContain("everyone");
  });

  it("restricts user pings to the explicit allowedUsers list", () => {
    const m = buildAllowedMentions({ allowedUsers: ["123", "456"] });
    expect(m.users).toEqual(["123", "456"]);
    // parse doesn't include "users" — we rely on the explicit id list,
    // which never accidentally pings unlisted ids.
    expect(m.parse).not.toContain("users");
  });

  it("filters empty user ids out of the allowedUsers list", () => {
    const m = buildAllowedMentions({ allowedUsers: ["", "999"] });
    expect(m.users).toEqual(["999"]);
  });

  it("pingRepliedUser stays false by default", () => {
    const m = buildAllowedMentions({ allowedUsers: ["111"] });
    expect(m.repliedUser).toBeUndefined();
  });

  it("pingRepliedUser=true sets repliedUser", () => {
    const m = buildAllowedMentions({
      allowedUsers: ["111"],
      pingRepliedUser: true,
    });
    expect(m.repliedUser).toBe(true);
  });

  it("does not mutate the input allowedUsers array", () => {
    const input = ["111"];
    const m = buildAllowedMentions({ allowedUsers: input });
    expect(m.users).not.toBe(input);
    m.users?.push("222");
    expect(input).toEqual(["111"]);
  });
});
