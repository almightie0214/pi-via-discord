import { InvalidSnowflake } from "./errors.js";

const SNOWFLAKE_DIGITS = 19;
const NUMERIC_RE = /^\d+$/;
const SHORT_NUMERIC_RE = /^\d{1,19}$/;

export function pad19(id: string): string {
  if (!NUMERIC_RE.test(id)) {
    throw new InvalidSnowflake(`not a numeric snowflake: ${id}`);
  }
  if (id.length > SNOWFLAKE_DIGITS) {
    throw new InvalidSnowflake(`snowflake exceeds ${SNOWFLAKE_DIGITS} digits: ${id}`);
  }
  return id.padStart(SNOWFLAKE_DIGITS, "0");
}

export function compareSnowflake(a: string, b: string): number {
  const pa = pad19(a);
  const pb = pad19(b);
  if (pa < pb) return -1;
  if (pa > pb) return 1;
  return 0;
}

export function isSnowflake(id: string): boolean {
  return SHORT_NUMERIC_RE.test(id);
}
