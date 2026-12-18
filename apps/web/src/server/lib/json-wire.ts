import type { z } from "zod";

type JsonValue = z.infer<ReturnType<typeof z.json>>;

/**
 * The value as a JSON client parses it: Dates become ISO strings, `toJSON`
 * runs and `undefined` properties drop. `structuredClone` keeps all three, so
 * it cannot stand in where callers match the wire shape.
 */
export const jsonWire = (value: unknown): JsonValue =>
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- JSON wire serialization, not a deep clone
  JSON.parse(JSON.stringify(value)) as JsonValue;
