import {
  dataChecksByEntity,
  type DataCheck,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { getTableName, sql, type SQL } from "drizzle-orm";

import { historyHeldEmailSql } from "~/server/domains/email/repo/email-sql";
import type { ScoredTable } from "~/server/generic/data-quality/repo/registry";

export const heldHistoryChecks = [
  "email_relevance_undecided",
  "email_original_missing",
] as const;

/** A settings change also applies to Email quality published before the switch. */
export function visibleQualityChecksSql(
  kind: ScoredEntity,
  t: ScoredTable,
  checks: SQL,
) {
  return kind === "email"
    ? sql`(CASE WHEN ${historyHeldEmailSql(getTableName(t))}
        THEN ${checks} - ${heldHistoryChecks[0]} - ${heldHistoryChecks[1]} ELSE ${checks} END)`
    : checks;
}

/**
 * QualitySnapshot holds the declared check outcomes (ADR 0025): each check state
 * is a key of its `checks` object. These are primary-key lookups, so they stay
 * valid under any FROM clause.
 */
export const storedCheckStateSql = (
  kind: ScoredEntity,
  check: DataCheck,
  t: ScoredTable,
): SQL =>
  sql`(SELECT ${visibleQualityChecksSql(kind, t, sql`dq.checks`)}->>${check} FROM "QualitySnapshot" dq
      WHERE dq."entityId" = ${t.id} AND dq.kind = ${kind})`;

/**
 * How many published checks are unresolved; null when nothing applies, so an
 * unassessed record never ranks as complete. Worklists order by this.
 */
export const storedGapCountSql = (kind: ScoredEntity, t: ScoredTable): SQL =>
  // A key a rules change removed stays until republication; it is not a gap.
  sql`(SELECT nullif(count(*) FILTER (WHERE c.value <> ${"not_applicable"}), 0) * 0
        + count(*) FILTER (WHERE c.value = ${"gap"})
      FROM "QualitySnapshot" dq, jsonb_each_text(${visibleQualityChecksSql(kind, t, sql`dq.checks`)}) c
      WHERE dq."entityId" = ${t.id} AND dq.kind = ${kind}
        AND c.key = ANY(ARRAY[${sql.join(
          dataChecksByEntity[kind].options.map((check) => sql`${check}`),
          sql`, `,
        )}]::text[]))`;
