import { RELATIVE_DATE_PATTERN } from "@cubby/schemas/values/filter";
import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";

import { dateTime } from "./codec";

export const operationReceiptKey = z
  .string()
  .regex(/^[ -~]+$/u)
  .trim()
  .min(1)
  .max(200);

/**
 * Shared building blocks for entity schemas, so the fields every entity carries
 * are defined once instead of re-declared per module.
 *
 * These are raw field *maps* (spreadable into `z.object({...})`), not pre-wrapped
 * schemas — the schema modules already standardize on the "object spread + add a
 * few fields" idiom (`productTopLevelFields`, `locationOutFields`, …), and a field
 * map composes with per-entity overrides while still letting `z.object(fields)`
 * build the many derived shapes. Spread them where the entity already places the
 * corresponding keys so field order (and the API contract) is preserved.
 */

export const timestampedFields = {
  createdAt: dateTime,
  updatedAt: dateTime,
} as const;

/**
 * A calendar day as a plain "YYYY-MM-DD" string, timezone-free.
 *
 * `mealDate` in meal-shared.ts aliases this schema.
 */
export const plainDate = withNativeMeta(
  z.iso
    .date()
    .meta({ mockValue: "2024-01-15" })
    .describe('Calendar day as "YYYY-MM-DD"'),
  { swiftType: "CubbyAPISupport.PlainDate" },
);

/**
 * A date range filter bound: a calendar day, or a relative date token
 * (`@today`, `@today-30d`) the entity kernel resolves to the household's
 * day before a repository runs (#2415).
 */
export const dateBound = z
  .string()
  .regex(
    new RegExp(
      `^(?:\\d{4}-\\d{2}-\\d{2}|${RELATIVE_DATE_PATTERN.source.slice(1, -1)})$`,
    ),
    'expected YYYY-MM-DD or "@today", "@today-Nd", "@today+Nd"',
  )
  .refine(
    (value) =>
      RELATIVE_DATE_PATTERN.test(value) || plainDate.safeParse(value).success,
    "expected a valid calendar day or relative date token",
  )
  .meta({ mockValue: "2024-01-15" })
  .describe(
    'Calendar day as "YYYY-MM-DD", or the household\'s today as "@today", "@today-Nd" or "@today+Nd" (N whole days)',
  );

type DateRangeFields<Prefix extends string> = {
  [K in `${Prefix}From`]: z.ZodOptional<typeof dateBound>;
} & {
  [K in `${Prefix}To`]: z.ZodOptional<typeof dateBound>;
};

/**
 * Optional inclusive `{prefix}From`/`{prefix}To` calendar-day filter bounds.
 * Use `opts.describe` to document each bound in MCP.
 */
export const dateRangeFields = <Prefix extends string>(
  prefix: Prefix,
  opts?: { describe?: { from: string; to: string } },
): DateRangeFields<Prefix> => {
  const bound = dateBound.optional();
  const describe = opts?.describe;
  // SAFETY: the two computed keys are derived from the same Prefix used by the
  // return type, and both values are the shared optional date-bound schema.
  return {
    [`${prefix}From`]: describe ? bound.describe(describe.from) : bound,
    [`${prefix}To`]: describe ? bound.describe(describe.to) : bound,
  } as DateRangeFields<Prefix>;
};

export const auditDateFilterFields = {
  ...dateRangeFields("created"),
  ...dateRangeFields("updated"),
} as const;

type NumericRangeFields<Prefix extends string> = {
  [K in `${Prefix}Min`]: z.ZodOptional<z.ZodNumber>;
} & {
  [K in `${Prefix}Max`]: z.ZodOptional<z.ZodNumber>;
};

/**
 * Inclusive `{prefix}Min`/`{prefix}Max` numeric filter bounds. Same generator
 * shape as `dateRangeFields` above — a spreadable field-map factory —
 * specialized to the numeric-range-pair pattern instead of the calendar-day
 * one.
 *
 * `opts.coerce` defaults to `true`: these arrive from the URL as strings
 * (`?costMin=500`), and a bare `z.number()` rejects `"500"`. Pass
 * `coerce: false` for a field that is never bound from a URL query string
 * (e.g. an MCP-only filter already typed as a number).
 *
 * Both optional bounds share the same numeric validation.
 */
export const numericRangeFields = <Prefix extends string>(
  prefix: Prefix,
  opts?: {
    int?: boolean;
    nonnegative?: boolean;
    coerce?: boolean;
  },
): NumericRangeFields<Prefix> => {
  const { int, nonnegative, coerce = true } = opts ?? {};
  let base: z.ZodNumber = coerce ? z.coerce.number() : z.number();
  if (int) base = base.int();
  if (nonnegative) base = base.nonnegative();
  const bound = base.optional();
  // SAFETY: both computed keys are derived from Prefix and each value is the
  // optional numeric schema built from the same constrained base.
  return {
    [`${prefix}Min`]: bound,
    [`${prefix}Max`]: bound,
  } as NumericRangeFields<Prefix>;
};

/**
 * `.refine()` args for an array that must not contain duplicate `keyFn(item)`
 * values — spread into `.refine(...uniqueBy(keyFn, message))`. `keyFn` is the
 * identity function for a raw array of comparable values, or a field accessor
 * (e.g. `(row) => row.key`) for an array of objects deduped by one field.
 */
type UniqueKey = string | number | boolean | bigint | symbol | null | undefined;

export function uniqueBy<T = UniqueKey>(
  keyFn: (item: T) => UniqueKey,
  message: string,
): [(items: T[]) => boolean, string] {
  return [(items) => new Set(items.map(keyFn)).size === items.length, message];
}
