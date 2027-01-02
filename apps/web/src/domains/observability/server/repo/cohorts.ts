import {
  completenessScore,
  dataCheckAssessed,
  dataCheckKind,
  dataChecksByEntity,
  qualityScoringOptionsFor,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { qualityOverviewData } from "@cubby/schemas/observability";
import { researchChecks } from "@cubby/schemas/work-queue-policy";
import { sql, type SQL } from "drizzle-orm";

import { historyHeldEmailSql } from "~/server/db/computed/mail-history";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  isPossibleDuplicateQuestionSql,
  isRetiredPurchaseDuplicateQuestionSql,
  needsYouQuestionStatus,
} from "~/server/db/tables/needs-you";
import { entityKindLiveCountsSql } from "~/server/entity-kernel/repo/entity-identity-writer";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { waitingQualitySql } from "~/server/generic/data-quality/repo/exception-reasons";
import { heldHistoryStatesSql } from "~/server/generic/data-quality/repo/stored-sql";

import { reportRows } from "./query";
const shape = qualityOverviewData.shape;
const state = entityQualityCheckState.enum;
const researchCheckKeys = [...researchChecks];

function entityQualitySpec(kind: (typeof scoredEntities)[number]) {
  const allKeys = dataChecksByEntity[kind].options;
  const keys = allKeys.filter((check) => dataCheckAssessed[check]);
  const defectKeys = allKeys.filter(
    (check) => dataCheckKind[check] === "defect",
  );
  const scoring = qualityScoringOptionsFor(kind);
  return {
    kind,
    label: entityKernelFacts[kind].singular,
    version: storedEntryFor(kind).rulesVersion,
    checkCount: keys.length,
    keys,
    defectKeys,
    problemOnly: Boolean(scoring.problemOnly),
    requiredPassCheck: scoring.requiredPassCheck ?? null,
  };
}

/** Shared per-record check tallies backing the household quality scorecard (expects `s.keys`, `s.defect_keys`, and `s.required_pass_check`). */
function entityCheckFlagsSelectSql(checksExpr: SQL, waitsJsonbExpr: SQL): SQL {
  return sql`SELECT count(*) FILTER (WHERE c.val = ${state.pass} AND c.key=ANY(s.keys)) AS satisfied,
    count(*) FILTER (WHERE (c.val = ${state.gap} OR (c.val = ${state.waived} AND coalesce(${waitsJsonbExpr} ? c.key, false))) AND c.key=ANY(s.keys)) AS open,
    count(*) FILTER (WHERE c.val = ${state.waived} AND NOT coalesce(${waitsJsonbExpr} ? c.key, false) AND (c.key=ANY(s.keys) OR c.key=ANY(s.defect_keys))) AS excepted,
    count(*) FILTER (WHERE c.val = ${state.waived} AND coalesce(${waitsJsonbExpr} ? c.key, false) AND (c.key=ANY(s.keys) OR c.key=ANY(s.defect_keys))) AS waiting,
    count(*) FILTER (WHERE c.val = ${state.not_applicable} AND c.key=ANY(s.keys)) AS not_applicable,
    count(*) FILTER (WHERE c.val <> ${state.not_applicable} AND c.key=ANY(s.keys)) AS assessed_checks,
    count(*) FILTER (WHERE (c.val = ${state.gap} OR (c.val = ${state.waived} AND coalesce(${waitsJsonbExpr} ? c.key, false))) AND c.key=ANY(s.defect_keys)) AS diagnostics,
    count(*) FILTER (WHERE c.val = ${state.pass} AND c.key=ANY(s.defect_keys)) AS defect_passed,
    count(*) FILTER (WHERE s.required_pass_check IS NOT NULL AND c.val = ${state.pass} AND c.key = s.required_pass_check) AS required_passed,
    count(*) FILTER (WHERE c.val = ${state.gap} AND c.key=ANY(s.keys) AND c.key = ANY(${textArrayParam(researchCheckKeys)})) AS research_gaps
  FROM jsonb_each_text(${checksExpr}) AS c(key, val)`;
}

function entityCompleteFromFlagsSql(alias: string, checkCountExpr: SQL): SQL {
  const f = sql.identifier(alias);
  return sql`(CASE WHEN s.problem_only THEN
      ${f}.defect_passed > 0
      AND (s.required_pass_check IS NULL OR ${f}.required_passed > 0)
      AND ${f}.open = 0 AND ${f}.excepted = 0 AND ${f}.diagnostics = 0
    ELSE
      ${f}.assessed_checks > 0
      AND ${f}.assessed_checks + ${f}.not_applicable = ${checkCountExpr}
      AND ${f}.open = 0 AND ${f}.excepted = 0 AND ${f}.diagnostics = 0
    END)`;
}

/**
 * Single-owner SQL completeness predicate matching the household quality
 * scorecard and `scoreSql = 100`:
 * - Ordinary entities: all assessed checks present, at least one applicable,
 *   zero open gaps/waits, zero terminal waivers, zero open diagnostic checks.
 * - Problem-only system types: at least one applicable defect check passed,
 *   zero open problems/waivers (and for `run`, `run_target_outcomes` passed).
 */
export function entityRecordCompleteSql(
  kind: (typeof scoredEntities)[number],
  checksExpr: SQL,
  waitsJsonbExpr: SQL,
): SQL {
  const spec = entityQualitySpec(kind);
  return sql`(${checksExpr} IS NOT NULL AND EXISTS (
    SELECT 1 FROM (
      SELECT ${textArrayParam(spec.keys)} AS keys,
        ${textArrayParam(spec.defectKeys)} AS defect_keys,
        ${spec.problemOnly}::boolean AS problem_only,
        ${spec.requiredPassCheck}::text AS required_pass_check
    ) s
    CROSS JOIN LATERAL (
      ${entityCheckFlagsSelectSql(checksExpr, waitsJsonbExpr)}
    ) f
    WHERE ${entityCompleteFromFlagsSql("f", sql`${spec.checkCount}`)}
  ))`;
}

export async function readCohorts(db: Database) {
  const entitySpecs = scoredEntities.map(entityQualitySpec);
  // Group identical effective check sets before expanding JSON. Include the
  // research waits in the key so the same waiver can count differently on
  // two records. Weight every aggregate, including complete records, by copies.
  const counts = await reportRows(
    db,
    shape.entityScorecard.element.omit({ completenessPct: true }),
    sql`WITH specs AS (
 SELECT r.kind, r.label, r.version, r."checkCount",
   ARRAY(SELECT jsonb_array_elements_text(r.keys)) AS keys,
   ARRAY(SELECT jsonb_array_elements_text(r."defectKeys")) AS defect_keys,
   r."problemOnly" AS problem_only,
   r."requiredPassCheck" AS required_pass_check
 FROM jsonb_to_recordset(${JSON.stringify(entitySpecs)}::jsonb)
   AS r(kind text, label text, version int, "checkCount" int, keys jsonb, "defectKeys" jsonb, "problemOnly" boolean, "requiredPassCheck" text)),
 records AS (${entityKindLiveCountsSql}),
 held_map AS MATERIALIZED (
   SELECT coalesce(jsonb_object_agg(mail.id::text, true), '{}'::jsonb) AS m
   FROM "Email" mail
   WHERE ${historyHeldEmailSql("mail")}
 ),
 waits_map AS MATERIALIZED (
   SELECT coalesce(jsonb_object_agg("entityId"::text, keys), '{}'::jsonb) AS m
   FROM (
     SELECT wait."entityId", to_jsonb(array_agg(wait."check" ORDER BY wait."check")) AS keys
     FROM "DataException" wait
     WHERE ${waitingQualitySql(sql`wait`)}
     GROUP BY wait."entityId"
   ) w
 ),
 patterns AS MATERIALIZED (
   SELECT
     q.kind,
     (SELECT m FROM waits_map) -> q."entityId"::text AS waits,
     CASE
       WHEN q.kind = ${"email"} AND ((SELECT m FROM held_map) ? q."entityId"::text)
         THEN q.checks || ${heldHistoryStatesSql}
       ELSE q.checks
     END AS checks,
     count(*) AS copies
   FROM "QualitySnapshot" q
   JOIN specs s ON s.kind = q.kind AND s.version = q."rulesVersion"
   JOIN "Entity" e ON e.id = q."entityId" AND e.kind = q.kind AND ${notDeleted("e")}
   GROUP BY 1, 2, 3
 ),
 assessed AS (
   SELECT q.kind, sum(q.copies)::int AS published,
     sum(q.copies*f.satisfied)::int AS satisfied, sum(q.copies*f.open)::int AS open,
     sum(q.copies*f.excepted)::int AS excepted, sum(q.copies*f.waiting)::int AS waiting,
     sum(q.copies*f.not_applicable)::int AS not_applicable,
     sum(q.copies*f.assessed_checks)::int AS assessed_checks,
     sum(q.copies*f.research_gaps)::int AS research_gaps,
     sum(q.copies*f.diagnostics)::int AS diagnostics,
     sum(q.copies) FILTER (WHERE ${entityCompleteFromFlagsSql("f", sql`s."checkCount"`)})::int AS complete
   FROM patterns q JOIN specs s ON s.kind=q.kind
   CROSS JOIN LATERAL (
     ${entityCheckFlagsSelectSql(sql`q.checks`, sql`q.waits`)}
   ) f
   GROUP BY q.kind),
 check_counts AS (
   SELECT f.kind, jsonb_object_agg(f.key, jsonb_build_object('open', f.open, 'applicable', f.applicable)) AS counts
   FROM (
     SELECT q.kind, c.key,
       coalesce(sum(q.copies) FILTER (WHERE c.val = ${state.gap}), 0)::int AS open,
       coalesce(sum(q.copies) FILTER (WHERE c.val <> ${state.not_applicable}), 0)::int AS applicable
     FROM patterns q CROSS JOIN LATERAL jsonb_each_text(q.checks) AS c(key, val)
     GROUP BY q.kind, c.key
   ) f
   GROUP BY f.kind),
 work AS (SELECT n."primaryEntity" AS entity, count(*)::int AS member
 FROM "NeedsYouQuestion" n WHERE n.status = ${sqlEnumConstant(needsYouQuestionStatus, needsYouQuestionStatus.enum.open)} AND NOT coalesce(n.metadata ? 'repairAsk' OR n.metadata ? 'repairAsks', false) AND NOT ${isPossibleDuplicateQuestionSql("n")} AND NOT ${isRetiredPurchaseDuplicateQuestionSql("n")} GROUP BY n."primaryEntity")
 SELECT s.kind AS "entityType", s.label, coalesce(records.n, 0)::int AS "totalRecords",
   coalesce(a.open, 0)::int AS open, coalesce(a.satisfied, 0)::int AS satisfied,
   coalesce(a.excepted, 0)::int AS excepted,
   coalesce(a.not_applicable, 0)::int AS "notApplicable",
   greatest(0, coalesce(records.n, 0) * s."checkCount" - coalesce(a.assessed_checks, 0) - coalesce(a.not_applicable, 0))::int AS unassessed,
   coalesce(a.complete,0)::int AS "completeRecords",
   greatest(0,coalesce(records.n,0)-coalesce(a.published,0))::int AS "unavailableRecords",
   jsonb_build_object(
     'researchGaps', coalesce(a.research_gaps, 0),
     'needsYou', coalesce(work.member, 0),
     'waitingEvidence', coalesce(a.waiting, 0),
     'diagnosticGaps', coalesce(a.diagnostics, 0),
     'terminalExempt', coalesce(a.excepted, 0)
   ) AS blockers,
   coalesce(check_counts.counts, '{}'::jsonb) AS "checkCounts"
 FROM specs s
 LEFT JOIN records ON records.kind = s.kind
 LEFT JOIN assessed a ON a.kind = s.kind
 LEFT JOIN check_counts ON check_counts.kind = s.kind
 LEFT JOIN work ON work.entity = s.kind
 ORDER BY s.kind`,
  );
  const entityScorecard = counts.map((row) => ({
    ...row,
    completenessPct: completenessScore(row.satisfied, row.open),
  }));
  return { entityScorecard };
}
