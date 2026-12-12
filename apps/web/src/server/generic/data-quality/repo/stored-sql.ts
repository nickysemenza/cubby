import {
  dataCheckAssessed,
  dataCheckKind,
  dataChecksByEntity,
  type DataCheck,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { researchChecks } from "@cubby/schemas/work-queue-policy";
import { getTableName, sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { historyHeldEmailSql } from "~/server/domains/email/repo/email-sql";
import type { ScoredTable } from "~/server/generic/data-quality/repo/registry";

import { storedEntryFor } from "./entry";
import { waitingQualityReasons } from "./exception-reasons";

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
      WHERE dq."entityId" = ${t.id} AND dq.kind = ${kind} AND dq."rulesVersion" = ${storedEntryFor(kind).rulesVersion})`;

/** A parked lookup is still missing in the checklist. Work eligibility
 * deliberately reads the original waiver through storedCheckStateSql. */
export function checklistStatesSql(kind: ScoredEntity, t: ScoredTable) {
  const checks = visibleQualityChecksSql(kind, t, sql`dq.checks`);
  if (
    !dataChecksByEntity[kind].options.some((check) => researchChecks.has(check))
  )
    return checks;
  return sql`(${checks} || coalesce((
    SELECT jsonb_object_agg(w."check", ${sqlEnumConstant(entityQualityCheckState, "gap")}::text)
    FROM "DataException" w
    WHERE w."entityId" = dq."entityId"
      AND w.reason = ANY(${textArrayParam([...waitingQualityReasons])})
      AND dq.checks->>w."check" = ${sqlEnumConstant(entityQualityCheckState, "waived")}
  ), '{}'::jsonb))`;
}

/**
 * How many published checks are unresolved; null when nothing applies, so an
 * unassessed record never ranks as complete. Worklists order by this.
 */
export const storedGapCountSql = (kind: ScoredEntity, t: ScoredTable): SQL =>
  // A key a rules change removed stays until republication; it is not a gap.
  sql`(SELECT nullif(count(*) FILTER (WHERE c.value <> ${"not_applicable"}), 0) * 0
        + count(*) FILTER (WHERE c.value = ${"gap"})
      FROM "QualitySnapshot" dq, jsonb_each_text(${checklistStatesSql(kind, t)}) c
      WHERE dq."entityId" = ${t.id} AND dq.kind = ${kind} AND dq."rulesVersion" = ${storedEntryFor(kind).rulesVersion}
        AND c.key = ANY(ARRAY[${sql.join(
          dataChecksByEntity[kind].options.map((check) => sql`${check}`),
          sql`, `,
        )}]::text[]))`;

/**
 * Per-row published counts the numeric score and defect rank both read:
 * assessed passes and gaps (the score's denominator) and unresolved defect
 * gaps (diagnostics included, as `qualityStatusOf` counts them).
 */
const storedCountsSql = (
  kind: ScoredEntity,
  t: ScoredTable,
  select: (counts: { passed: SQL; missing: SQL; defects: SQL }) => SQL,
): SQL => {
  const checks = dataChecksByEntity[kind].options;
  const assessed = checks.filter((check) => dataCheckAssessed[check]);
  const defects = checks.filter((check) => dataCheckKind[check] === "defect");
  const keys = (list: readonly DataCheck[]) =>
    list.length === 0
      ? sql`ARRAY[]::text[]`
      : sql`ARRAY[${sql.join(
          list.map((check) => sql`${check}`),
          sql`, `,
        )}]::text[]`;
  return sql`(SELECT ${select({
    passed: sql`s.passed`,
    missing: sql`s.missing`,
    defects: sql`s.defects`,
  })} FROM (SELECT
      count(*) FILTER (WHERE c.value = ${"pass"} AND c.key = ANY(${keys(assessed)})) AS passed,
      count(*) FILTER (WHERE c.value = ${"gap"} AND c.key = ANY(${keys(assessed)})) AS missing,
      count(*) FILTER (WHERE c.value = ${"gap"} AND c.key = ANY(${keys(defects)})) AS defects
    FROM "QualitySnapshot" dq, jsonb_each_text(${checklistStatesSql(kind, t)}) c
    WHERE dq."entityId" = ${t.id} AND dq.kind = ${kind} AND dq."rulesVersion" = ${storedEntryFor(kind).rulesVersion}
  ) s)`;
};

/**
 * `completenessScore(passed, missing)` in SQL: the exact integer 0..100 a row
 * displays, null when no assessed check counts. 100 is reserved for a closed
 * denominator, so any open gap caps at 99.
 */
export const storedScoreSql = (kind: ScoredEntity, t: ScoredTable): SQL =>
  storedCountsSql(
    kind,
    t,
    ({ passed, missing }) => sql`CASE
      WHEN ${passed} + ${missing} = 0 THEN NULL
      WHEN ${missing} = 0 THEN 100
      ELSE least(99, round(100.0 * ${passed} / (${passed} + ${missing})))::int END`,
  );

/** 0 when an unresolved defect check holds a gap, else 1; sorts defects first. */
export const storedDefectRankSql = (kind: ScoredEntity, t: ScoredTable): SQL =>
  sql`coalesce(${storedCountsSql(
    kind,
    t,
    ({ defects }) => sql`CASE WHEN ${defects} > 0 THEN 0 ELSE 1 END`,
  )}, 1)`;
