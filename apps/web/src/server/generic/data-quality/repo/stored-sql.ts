import {
  dataCheckAssessed,
  dataCheckEssential,
  dataCheckKind,
  dataChecksByEntity,
  dataQualityScoreBand,
  type DataCheck,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { getTableName, sql, type SQL } from "drizzle-orm";

import { historyHeldEmailSql } from "~/domains/email/server/repo/email-sql";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import type { ScoredTable } from "~/server/generic/data-quality/repo/registry";

import { storedEntryFor } from "./entry";
import { canWaitForEvidence, waitingQualitySql } from "./exception-reasons";

export const heldHistoryChecks = [
  "email_relevance_undecided",
  "email_original_missing",
] as const;

// Keep the keys so comparison and scorecards can distinguish an explicit
// policy exclusion from a check with no published result.
export const heldHistoryStatesSql = sql`${JSON.stringify(Object.fromEntries(heldHistoryChecks.map((key) => [key, entityQualityCheckState.enum.not_applicable])))}::jsonb`;

/** A settings change also applies to Email quality published before the switch. */
export function visibleQualityChecksSql(
  kind: ScoredEntity,
  t: ScoredTable,
  checks: SQL,
) {
  return kind === "email"
    ? sql`(CASE WHEN ${historyHeldEmailSql(getTableName(t))}
        THEN ${checks} || ${heldHistoryStatesSql} ELSE ${checks} END)`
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
    !dataChecksByEntity[kind].options.some((check) => canWaitForEvidence(check))
  )
    return checks;
  return sql`(${checks} || coalesce((
    SELECT jsonb_object_agg(w."check", ${sqlEnumConstant(entityQualityCheckState, "gap")}::text)
    FROM "DataException" w
    WHERE w."entityId" = dq."entityId"
      AND ${waitingQualitySql(sql`w`)}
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
  select: (counts: {
    passed: SQL;
    missing: SQL;
    defects: SQL;
    essentialMissing?: SQL;
  }) => SQL,
): SQL => {
  const checks = dataChecksByEntity[kind].options;
  const assessed = checks.filter((check) => dataCheckAssessed[check]);
  const defects = checks.filter((check) => dataCheckKind[check] === "defect");
  const essential = assessed.filter((check) => dataCheckEssential[check]);
  return sql`(SELECT ${select({
    passed: sql`s.passed`,
    missing: sql`s.missing`,
    defects: sql`s.defects`,
    ...(essential.length > 0
      ? { essentialMissing: sql`s."essentialMissing"` }
      : {}),
  })} FROM (SELECT
      count(*) FILTER (WHERE c.value = ${"pass"} AND c.key = ANY(${textArrayParam(assessed)})) AS passed,
      count(*) FILTER (WHERE c.value = ${"gap"} AND c.key = ANY(${textArrayParam(assessed)})) AS missing,
      count(*) FILTER (WHERE c.value = ${"gap"} AND c.key = ANY(${textArrayParam(defects)})) AS defects${
        essential.length > 0
          ? sql`,
      count(*) FILTER (WHERE c.value = ${"gap"} AND c.key = ANY(${textArrayParam(essential)})) AS "essentialMissing"`
          : sql``
      }
    FROM "QualitySnapshot" dq, jsonb_each_text(${checklistStatesSql(kind, t)}) c
    WHERE dq."entityId" = ${t.id} AND dq.kind = ${kind} AND dq."rulesVersion" = ${storedEntryFor(kind).rulesVersion}
  ) s)`;
};

/**
 * `completenessScore(passed, missing, essentialGap)` over the counts: the exact
 * integer 0..100 a row displays, null when no assessed check counts. 100 is
 * reserved for a closed denominator, so any open gap caps at 99; any open
 * essential assessed gap halves the score once from the raw counts.
 */
const scoreOf = ({
  passed,
  missing,
  essentialMissing,
}: {
  passed: SQL;
  missing: SQL;
  essentialMissing?: SQL;
}): SQL =>
  sql`(CASE
      WHEN ${passed} + ${missing} = 0 THEN NULL
      WHEN ${missing} = 0 THEN 100${
        essentialMissing
          ? sql`
      WHEN ${essentialMissing} > 0 THEN least(99, round(50.0 * ${passed} / (${passed} + ${missing})))::int`
          : sql``
      }
      ELSE least(99, round(100.0 * ${passed} / (${passed} + ${missing})))::int END)`;

/** The numeric score a row displays; see `scoreOf`. */
export const storedScoreSql = (kind: ScoredEntity, t: ScoredTable): SQL =>
  storedCountsSql(kind, t, scoreOf);

/**
 * `qualityScoreBand` from one snapshot read: `defect` outranks the score's
 * band; null when the record has no score.
 */
export const storedScoreBandSql = (
  kind: ScoredEntity,
  t: ScoredTable,
  floors: { partial: number; complete: number },
): SQL =>
  storedCountsSql(kind, t, (counts) => {
    const score = scoreOf(counts);
    const band = (value: (typeof dataQualityScoreBand.options)[number]) =>
      sqlEnumConstant(dataQualityScoreBand, value);
    return sql`CASE
      WHEN ${counts.defects} > 0 THEN ${band("defect")}
      WHEN ${score} IS NULL THEN NULL
      WHEN ${score} >= ${sql.raw(String(floors.complete))} THEN ${band("complete")}
      WHEN ${score} >= ${sql.raw(String(floors.partial))} THEN ${band("partial")}
      ELSE ${band("low")} END`;
  });

/**
 * The `ORDER BY dataQuality` key from one snapshot read, null (sorted last)
 * when unranked. asc: defects first (by score, scoreless last among them),
 * then the lowest score. desc: the highest score first, a defect after a
 * clean record of the same score.
 */
export const storedQualitySortKeySql = (
  kind: ScoredEntity,
  t: ScoredTable,
  direction: "asc" | "desc",
): SQL =>
  storedCountsSql(kind, t, (counts) => {
    const score = scoreOf(counts);
    const clean = sql`(CASE WHEN ${counts.defects} > 0 THEN 0 ELSE 1 END)`;
    return direction === "desc"
      ? sql`${score} * 2 + ${clean}`
      : sql`CASE WHEN ${counts.defects} > 0 THEN coalesce(${score}, 101)
          ELSE 200 + ${score} END`;
  });

/** 0 when an unresolved defect check holds a gap, else 1; sorts defects first. */
export const storedDefectRankSql = (kind: ScoredEntity, t: ScoredTable): SQL =>
  sql`coalesce(${storedCountsSql(
    kind,
    t,
    ({ defects }) => sql`CASE WHEN ${defects} > 0 THEN 0 ELSE 1 END`,
  )}, 1)`;
