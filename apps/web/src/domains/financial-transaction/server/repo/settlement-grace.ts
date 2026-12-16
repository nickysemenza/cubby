import { sql, type SQL } from "drizzle-orm";

import { householdLocalDate } from "~/lib/household-date";
import { householdDaySql } from "~/server/db/helpers/query";

/** Two complete Monday-Friday days after the evidence date. The second
 * following weekday ends the grace at the next household midnight. Resolve
 * the evidence date once: its transaction lookup must not be inlined into
 * every deadline operand, and historical age must not expand a date series. */
export const awaitingPostingSql = (
  start: SQL,
  now = new Date(),
): SQL<boolean> => sql`(
  WITH evidence_day AS MATERIALIZED (SELECT (${start})::date AS day)
  SELECT COALESCE(${householdLocalDate(now)}::date <= day + ${postingGraceDays}, true)
  FROM evidence_day
)`;

const postingGraceDays = sql`CASE extract(isodow FROM day) WHEN 4 THEN 4 WHEN 5 THEN 4 WHEN 6 THEN 3 ELSE 2 END`;

export const transactionPostingStartSql = (alias: string): SQL => sql`coalesce(
  ${sql.raw(`${alias}."transactionDate"`)}, ${sql.raw(`${alias}."postedDate"`)},
  ${householdDaySql(sql.raw(`${alias}."createdAt"`))})`;
