/**
 * A JSON integer that keeps its exact value: a plain number while it fits in a double exactly, otherwise a raw JSON
 * number literal (`JSON.rawJSON`, Node ≥ 21) that `JSON.stringify`, and so Fastify's default serializer, writes
 * digit for digit. The field stays a JSON number either way; it never becomes a string (D-084).
 */
export type RawJsonInt = { readonly rawJSON: string };
export type ExactInt = number | RawJsonInt;

// Not in TypeScript's ES2023 lib yet.
const rawJSON = (JSON as unknown as { rawJSON(text: string): RawJsonInt }).rawJSON;

/** Integer text from Postgres (bigint or numeric) or a bigint → ExactInt. Rejects anything that isn't an integer. */
export function exactInt(value: string | bigint): ExactInt {
  const big = typeof value === 'bigint' ? value : BigInt(value);
  const n = Number(big);
  return Number.isSafeInteger(n) ? n : rawJSON(big.toString());
}
