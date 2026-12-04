import { z } from "zod";

/**
 * Raw-statement scalars decoded once at their `execute`. node-postgres returns
 * int8 (`bigint` columns, `count(*)`) as text and JSON aggregates as numbers;
 * each reader declares its row next to its SQL rather than a global int8
 * parser, which would change money columns that read int8 text as `BigInt`.
 */

/** int8/count text or a JSON number → a safe integer; throws past 2^53. */
export const int8 = z
  .union([z.number().int(), z.string().regex(/^-?\d+$/u)])
  .transform(Number)
  .refine(Number.isSafeInteger, "int8 exceeds a safe integer");

/** A `jsonb_object_agg(key, rev)` revision map. */
export const int8Map = z.record(z.string(), int8);

/** `isoText` output → an instant. */
export const isoInstant = z.iso
  .datetime()
  .transform((value) => new Date(value));

type RawResult = { rows: readonly unknown[] };

/** Every row of one raw statement's result through its declared row schema. */
export function decodeRows<S extends z.ZodType>(
  result: RawResult | readonly RawResult[],
  row: S,
): z.output<S>[] {
  if (!("rows" in result))
    throw new Error("decodeRows reads one statement's result");
  return result.rows.map((value) => row.parse(value));
}
