import { sql, type SQL } from "drizzle-orm";

const VALID_YEAR_RE = "(000[1-9]|00[1-9][0-9]|0[1-9][0-9]{2}|[1-9][0-9]{3})";
const VALID_CALENDAR_DAY_NON_LEAP_RE = `^${VALID_YEAR_RE}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-8]))$`;
const VALID_LEAP_DAY_RE = `^${VALID_YEAR_RE}-02-29$`;
const VALID_OFFSET_TIMESTAMP_RE = `^${VALID_YEAR_RE}-[0-9]{2}-[0-9]{2}[Tt]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\\.[0-9]+)?)?([Zz]|[+-](0[0-9]|1[0-4]):[0-5][0-9])$`;
const VALID_PLAIN_OR_LOCAL_DATE_RE = `^${VALID_YEAR_RE}-[0-9]{2}-[0-9]{2}([Tt]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\\.[0-9]+)?)?)?$`;

/**
 * Safely normalizes a retained JSON date or offset-bearing ISO timestamp text
 * expression to a PostgreSQL UTC `date`, returning `NULL` for malformed values
 * (such as `0000-01-01`, `2026-02-30`, `2026-99-99`, or `not-a-date`) instead
 * of throwing a SQL cast error. Uses `CASE WHEN` barriers before every `::int`,
 * `::date`, and `::timestamptz` cast so PostgreSQL never evaluates a cast out
 * of order via boolean `AND` reordering.
 * Matches TypeScript's `new Date(value).toISOString().slice(0, 10)` for
 * offset-bearing timestamps and `YYYY-MM-DD` for plain dates.
 */
export function safeSqlUtcDate(expr: SQL): SQL {
  const day = sql`left(${expr}, 10)`;
  const validCalendarDay = sql`CASE
    WHEN ${expr} IS NULL THEN false
    WHEN ${day} ~ ${VALID_CALENDAR_DAY_NON_LEAP_RE} THEN true
    WHEN ${day} ~ ${VALID_LEAP_DAY_RE} THEN
      ((left(${expr}, 4)::int % 4 = 0 AND left(${expr}, 4)::int % 100 <> 0)
        OR left(${expr}, 4)::int % 400 = 0)
    ELSE false
  END`;
  return sql`CASE
    WHEN ${validCalendarDay} THEN
      CASE
        WHEN ${expr} ~ ${VALID_OFFSET_TIMESTAMP_RE}
          THEN ((${expr})::timestamptz AT TIME ZONE 'UTC')::date
        WHEN ${expr} ~ ${VALID_PLAIN_OR_LOCAL_DATE_RE}
          THEN ${day}::date
        ELSE NULL::date
      END
    ELSE NULL::date
  END`;
}
