import {
  dataCheckAssessed,
  dataCheckKind,
  dataCheckWeight,
  dataChecksByEntity,
  dataQualityScoreBand,
  qualityScoringOptionsFor,
  type DataCheck,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { getTableName, sql, type SQL } from "drizzle-orm";

import { historyHeldEmailSql } from "~/server/db/computed/mail-history";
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

type StoredCounts =
  | {
      problemOnly: false;
      earnedWeight: SQL;
      totalWeight: SQL;
      defects: SQL;
      activeWaivers: SQL;
      essentialMissing?: SQL;
    }
  | {
      problemOnly: true;
      passedDefects: SQL;
      defects: SQL;
      activeWaivers: SQL;
      verifiedResult?: SQL;
    };

/**
 * Per-row published counts the numeric score and defect rank both read (ADR 0039):
 * - Ordinary records: weighted earned and total denominator over assessed checks
 *   (weight 1..3), unresolved essential (weight 3) and defect (weight 0) gaps,
 *   and active non-waiting waivers (including waived defects, which cap at 99).
 * - Problem-only system types: passing defect count, open defects, active
 *   waivers, and (for `run`) whether `run_target_outcomes` passed.
 */
const storedCountsSql = (
  kind: ScoredEntity,
  t: ScoredTable,
  select: (counts: StoredCounts) => SQL,
): SQL => {
  const checks = dataChecksByEntity[kind].options;
  const scoring = qualityScoringOptionsFor(kind);
  const defects = checks.filter((check) => dataCheckKind[check] === "defect");
  const waiverKeys = checks.filter(
    (check) => dataCheckAssessed[check] || dataCheckKind[check] === "defect",
  );
  if (scoring.problemOnly) {
    const requiredPassCheck = scoring.requiredPassCheck;
    return sql`(SELECT ${select({
      problemOnly: true,
      passedDefects: sql`s."passedDefects"`,
      defects: sql`s.defects`,
      activeWaivers: sql`s."activeWaivers"`,
      ...(requiredPassCheck ? { verifiedResult: sql`s."verifiedResult"` } : {}),
    })} FROM (SELECT
        count(*) FILTER (WHERE c.value = ${"pass"} AND c.key = ANY(${textArrayParam(defects)})) AS "passedDefects",
        count(*) FILTER (WHERE c.value = ${"gap"} AND c.key = ANY(${textArrayParam(defects)})) AS defects,
        count(*) FILTER (WHERE c.value = ${"waived"} AND c.key = ANY(${textArrayParam(waiverKeys)})) AS "activeWaivers"${
          requiredPassCheck
            ? sql`,
        count(*) FILTER (WHERE c.value = ${"pass"} AND c.key = ${requiredPassCheck}) AS "verifiedResult"`
            : sql``
        }
      FROM "QualitySnapshot" dq, jsonb_each_text(${checklistStatesSql(kind, t)}) c
      WHERE dq."entityId" = ${t.id} AND dq.kind = ${kind} AND dq."rulesVersion" = ${storedEntryFor(kind).rulesVersion}
    ) s)`;
  }
  const assessed = checks.filter((check) => dataCheckAssessed[check]);
  const hasEssential = assessed.some((check) => dataCheckWeight[check] === 3);
  const weightsJson = JSON.stringify(
    Object.fromEntries(
      assessed.map((check) => [check, dataCheckWeight[check]]),
    ),
  );
  const weightsParam = sql`${weightsJson}::jsonb`;
  return sql`(SELECT ${select({
    problemOnly: false,
    earnedWeight: sql`s."earnedWeight"`,
    totalWeight: sql`s."totalWeight"`,
    defects: sql`s.defects`,
    activeWaivers: sql`s."activeWaivers"`,
    ...(hasEssential ? { essentialMissing: sql`s."essentialMissing"` } : {}),
  })} FROM (SELECT
      coalesce(sum((${weightsParam}->>c.key)::int) FILTER (WHERE c.value = ${"pass"} AND ${weightsParam} ? c.key), 0)::int AS "earnedWeight",
      coalesce(sum((${weightsParam}->>c.key)::int) FILTER (WHERE c.value IN (${"pass"}, ${"gap"}) AND ${weightsParam} ? c.key), 0)::int AS "totalWeight",
      count(*) FILTER (WHERE c.value = ${"gap"} AND c.key = ANY(${textArrayParam(defects)})) AS defects,
      count(*) FILTER (WHERE c.value = ${"waived"} AND c.key = ANY(${textArrayParam(waiverKeys)})) AS "activeWaivers"${
        hasEssential
          ? sql`,
      count(*) FILTER (WHERE c.value = ${"gap"} AND (${weightsParam}->>c.key)::int = 3) AS "essentialMissing"`
          : sql``
      }
    FROM "QualitySnapshot" dq, jsonb_each_text(${checklistStatesSql(kind, t)}) c
    WHERE dq."entityId" = ${t.id} AND dq.kind = ${kind} AND dq."rulesVersion" = ${storedEntryFor(kind).rulesVersion}
  ) s)`;
};

/**
 * `completenessScore` over weighted counts or problem-only gates (ADR 0039):
 * exact integer 0..100, or null when unscored/blank. 100 requires every
 * applicable check passing with zero active waivers and zero open defects
 * (plus verified result pass on `run`).
 */
const scoreOf = (counts: StoredCounts): SQL => {
  if (counts.problemOnly) {
    return sql`(CASE
      WHEN ${counts.defects} = 0 AND ${counts.activeWaivers} = 0 AND ${counts.passedDefects} > 0${
        counts.verifiedResult ? sql` AND ${counts.verifiedResult} > 0` : sql``
      } THEN 100
      ELSE NULL END)`;
  }
  const {
    earnedWeight,
    totalWeight,
    defects,
    activeWaivers,
    essentialMissing,
  } = counts;
  return sql`(CASE
      WHEN ${totalWeight} = 0 THEN NULL${
        essentialMissing
          ? sql`
      WHEN ${essentialMissing} > 0 THEN least(99, round(50.0 * ${earnedWeight} / ${totalWeight}))::int`
          : sql``
      }
      WHEN ${earnedWeight} < ${totalWeight} THEN least(99, round(100.0 * ${earnedWeight} / ${totalWeight}))::int
      WHEN ${activeWaivers} > 0 OR ${defects} > 0 THEN 99
      ELSE 100 END)`;
};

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
