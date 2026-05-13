import { describe, expect, it } from "vitest";
import {
  PatternCompileError,
  builtinPatterns,
  compilePatterns,
  shannonEntropy,
} from "../../src/index.js";

describe("compilePatterns", () => {
  it("compiles builtin patterns without error", () => {
    const set = compilePatterns(builtinPatterns);
    expect(set.patterns.length).toBe(builtinPatterns.length);
    expect(set.resolvedOrder.length).toBe(builtinPatterns.length);
    expect(set.byId.size).toBe(builtinPatterns.length);
  });

  it("rejects duplicate ids", () => {
    expect(() =>
      compilePatterns([
        {
          id: "x",
          category: "high",
          description: "first",
          kind: "regex",
          regex: /a/,
        },
        {
          id: "x",
          category: "high",
          description: "duplicate",
          kind: "regex",
          regex: /b/,
        },
      ]),
    ).toThrow(PatternCompileError);
  });

  it("forces `g` flag and strips sticky `y` on regex patterns", () => {
    const set = compilePatterns([
      {
        id: "user:test",
        category: "high",
        description: "x",
        kind: "regex",
        regex: /abc/y,
      },
    ]);
    const compiled = set.byId.get("user:test");
    expect(compiled?.regex?.flags).toContain("g");
    expect(compiled?.regex?.flags).not.toContain("y");
  });

  it("sorts by category critical → high → safe, preserving definition order within category", () => {
    const set = compilePatterns([
      {
        id: "a",
        category: "high",
        description: "x",
        kind: "regex",
        regex: /a/,
      },
      {
        id: "b",
        category: "critical",
        description: "x",
        kind: "regex",
        regex: /b/,
      },
      {
        id: "c",
        category: "high",
        description: "x",
        kind: "regex",
        regex: /c/,
      },
    ]);
    expect(set.resolvedOrder).toEqual(["b", "a", "c"]);
  });

  it("rejects regex pattern with no regex", () => {
    expect(() =>
      compilePatterns([
        {
          id: "user:bad",
          category: "high",
          description: "x",
          kind: "regex",
        },
      ]),
    ).toThrow(PatternCompileError);
  });

  it("rejects entropy pattern missing contextRegex or valueRegex", () => {
    expect(() =>
      compilePatterns([
        {
          id: "user:bad",
          category: "high",
          description: "x",
          kind: "entropy",
        },
      ]),
    ).toThrow(PatternCompileError);
  });
});

describe("shannonEntropy", () => {
  it("is 0 for an empty string", () => {
    expect(shannonEntropy("")).toBe(0);
  });

  it("is 0 for a uniform string", () => {
    expect(shannonEntropy("aaaa")).toBe(0);
  });

  it("is >= 4 bits/char for a high-entropy base64 secret", () => {
    expect(shannonEntropy("Z3R/4kPpJqxAB9TmW1uYL2cVdEsNoXf+H8")).toBeGreaterThan(4);
  });

  it("is low for hex-only repetitive content", () => {
    expect(shannonEntropy("00000000aaaa0000")).toBeLessThan(2);
  });
});
