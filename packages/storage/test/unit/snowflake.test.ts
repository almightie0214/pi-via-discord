import { describe, expect, it } from "vitest";
import { InvalidSnowflake, compareSnowflake, isSnowflake, pad19 } from "../../src/index.js";

describe("pad19", () => {
  it("zero-pads to 19 digits", () => {
    expect(pad19("1")).toBe("0000000000000000001");
    expect(pad19("123")).toBe("0000000000000000123");
    expect(pad19("1234567890123456789")).toBe("1234567890123456789");
  });

  it("rejects non-numeric input", () => {
    expect(() => pad19("abc")).toThrow(InvalidSnowflake);
    expect(() => pad19("123a")).toThrow(InvalidSnowflake);
    expect(() => pad19("")).toThrow(InvalidSnowflake);
  });

  it("rejects > 19 digits", () => {
    expect(() => pad19("12345678901234567890")).toThrow(InvalidSnowflake);
  });
});

describe("compareSnowflake", () => {
  it("orders by numeric value via padded lexicographic compare", () => {
    expect(compareSnowflake("1", "2")).toBe(-1);
    expect(compareSnowflake("10", "9")).toBe(1); // padded → "0...10" > "0...9"... but pad19("10")>"09"
    expect(compareSnowflake("1234567890123456789", "1234567890123456789")).toBe(0);
    expect(compareSnowflake("100", "99")).toBe(1);
  });

  it("compares short vs long via padding", () => {
    expect(compareSnowflake("99", "100")).toBe(-1);
  });
});

describe("isSnowflake", () => {
  it("accepts up to 19 digits", () => {
    expect(isSnowflake("1")).toBe(true);
    expect(isSnowflake("1234567890123456789")).toBe(true);
  });
  it("rejects > 19 or non-numeric", () => {
    expect(isSnowflake("12345678901234567890")).toBe(false);
    expect(isSnowflake("abc")).toBe(false);
    expect(isSnowflake("")).toBe(false);
  });
});
