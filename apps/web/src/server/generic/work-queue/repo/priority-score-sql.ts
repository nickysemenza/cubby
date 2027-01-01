import {
  PRIORITY_SCORE_CONSTANTS as weights,
  type PriorityScoreInput,
} from "@cubby/schemas/work-priority";
import { sql, type SQL } from "drizzle-orm";

const nonNegativeFinite = (value: SQL) =>
  sql`(CASE WHEN ${value} > 0 AND ${value} < 'Infinity'::float8 THEN ${value}::float8 ELSE 0::float8 END)`;

/** SQL implementation of priorityScore for ranking before the candidate LIMIT. */
export function priorityScoreSql(input: {
  [K in keyof PriorityScoreInput]: SQL;
}) {
  const waiting = nonNegativeFinite(input.waitingDays);
  const age = nonNegativeFinite(input.ageDays);
  const fixable = nonNegativeFinite(input.fixableWeight);
  const amount = nonNegativeFinite(sql`abs(${input.amount})`);
  return sql`round((
    (CASE WHEN ${input.urgent} THEN ${weights.urgentBonus}::float8 ELSE 0 END) +
    (CASE WHEN ${input.boosted} THEN ${weights.boostBonus}::float8 ELSE 0 END) +
    (CASE WHEN ${input.ageDays} IS NULL THEN ${weights.recencyUndated}::float8
      ELSE ${weights.recencyMax}::float8 / (1 + ${age} / ${weights.recencyHalfLifeDays}::float8) END) +
    ${weights.valueMax}::float8 * least(1, log(1 + ${amount}) / ${weights.valueLogScale}::float8) +
    ${weights.fixableMax}::float8 * (${fixable} / (${fixable} + 1)) +
    (CASE WHEN ${waiting} > 0 THEN ${weights.agingMax}::float8 /
      (1 + power(${weights.agingHalfLifeDays}::float8 / ${waiting}, 2)) ELSE 0 END)
  )::numeric, 3)::float8`;
}
