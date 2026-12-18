import {
  completenessScore,
  dataCheckAssessed,
  dataChecksByEntity,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { qualityOverviewData } from "@cubby/schemas/observability";
import { researchChecks } from "@cubby/schemas/work-queue-policy";
import { sql } from "drizzle-orm";

import { historyHeldEmailSql } from "~/domains/email/server/repo/email-sql";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { needsYouQuestionStatus } from "~/server/db/tables/needs-you";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { waitingQualitySql } from "~/server/generic/data-quality/repo/exception-reasons";
import { heldHistoryStatesSql } from "~/server/generic/data-quality/repo/stored-sql";

import { reportRows } from "./query";
const shape = qualityOverviewData.shape;
const state = entityQualityCheckState.enum;
const researchCheckKeys = [...researchChecks];
export async function readCohorts(db: Database) {
  const day = householdLocalDate();
  const entitySpecs = scoredEntities.map((kind) => {
    const keys = dataChecksByEntity[kind].options.filter(
      (check) => dataCheckAssessed[check],
    );
    return {
      kind,
      label: entityKernelFacts[kind].singular,
      version: storedEntryFor(kind).rulesVersion,
      checkCount: keys.length,
      keys,
    };
  });
  // Group identical effective check sets before expanding JSON. Include the
  // research waits in the key so the same waiver can count differently on
  // two records. Weight every aggregate, including complete records, by copies.
  const counts = await reportRows(
    db,
    shape.entityScorecard.element.omit({ completenessPct: true }),
    sql`WITH specs AS (
 SELECT r.kind, r.label, r.version, r."checkCount",
   ARRAY(SELECT jsonb_array_elements_text(r.keys)) AS keys
 FROM jsonb_to_recordset(${JSON.stringify(entitySpecs)}::jsonb)
   AS r(kind text, label text, version int, "checkCount" int, keys jsonb)),
 records AS (
   SELECT kind, GREATEST(0, sum(n))::int AS n
   FROM (
     SELECT kind, "liveCount" AS n FROM "EntityKindCount"
     UNION ALL
     SELECT kind, delta AS n FROM "EntityKindCountDelta"
   ) counts
   GROUP BY kind
 ),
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
     sum(q.copies) FILTER (WHERE f.assessed_checks > 0
       AND f.assessed_checks + f.not_applicable = s."checkCount"
       AND f.open = 0 AND f.diagnostics = 0)::int AS complete
   FROM patterns q JOIN specs s ON s.kind=q.kind
   CROSS JOIN LATERAL (
     SELECT count(*) FILTER (WHERE c.val = ${state.pass} AND c.key=ANY(s.keys)) AS satisfied,
       count(*) FILTER (WHERE (c.val = ${state.gap} OR (c.val = ${state.waived} AND coalesce(q.waits ? c.key, false))) AND c.key=ANY(s.keys)) AS open,
       count(*) FILTER (WHERE c.val = ${state.waived} AND NOT coalesce(q.waits ? c.key, false) AND c.key=ANY(s.keys)) AS excepted,
       count(*) FILTER (WHERE c.val = ${state.waived} AND coalesce(q.waits ? c.key, false) AND c.key=ANY(s.keys)) AS waiting,
       count(*) FILTER (WHERE c.val = ${state.not_applicable} AND c.key=ANY(s.keys)) AS not_applicable,
       count(*) FILTER (WHERE c.val <> ${state.not_applicable} AND c.key=ANY(s.keys)) AS assessed_checks,
       count(*) FILTER (WHERE (c.val = ${state.gap} OR (c.val = ${state.waived} AND coalesce(q.waits ? c.key, false))) AND NOT c.key=ANY(s.keys)) AS diagnostics,
       count(*) FILTER (WHERE c.val = ${state.gap} AND c.key=ANY(s.keys) AND c.key = ANY(${textArrayParam(researchCheckKeys)})) AS research_gaps
     FROM jsonb_each_text(q.checks) AS c(key, val)
   ) f
   GROUP BY q.kind),
 work AS (SELECT n."primaryEntity" AS entity, count(*)::int AS member
 FROM "NeedsYouQuestion" n WHERE n.status = ${sqlEnumConstant(needsYouQuestionStatus, needsYouQuestionStatus.enum.open)} GROUP BY n."primaryEntity")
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
   ) AS blockers
 FROM specs s
 LEFT JOIN records ON records.kind = s.kind
 LEFT JOIN assessed a ON a.kind = s.kind
 LEFT JOIN work ON work.entity = s.kind
 ORDER BY s.kind`,
  );
  const entityScorecard = counts.map((row) => ({
    ...row,
    completenessPct: completenessScore(row.satisfied, row.open),
  }));
  const historicalTrend = await reportRows(
    db,
    shape.cohortTrend.element,
    sql`WITH by_entity AS (
      SELECT "cohortDate", "entityType", sum("openCount")::int AS gaps,
        sum("satisfiedCount")::int AS satisfied, sum("exceptedCount")::int AS exempt
      FROM "QualitySnapshotCohort"
      WHERE "cohortDate" BETWEEN (${day}::date - 29)::text AND (${day}::date - 1)::text
      GROUP BY 1,2
    )
    SELECT "cohortDate",sum(gaps)::int AS "totalOpen",sum(satisfied)::int AS "totalSatisfied",
      sum(exempt)::int AS "totalExcepted",jsonb_object_agg("entityType", gaps) AS "openByEntity"
    FROM by_entity GROUP BY 1 ORDER BY 1`,
  );
  const cohortTrend = [
    ...historicalTrend,
    shape.cohortTrend.element.parse({
      cohortDate: day,
      totalOpen: entityScorecard.reduce((sum, row) => sum + row.open, 0),
      totalSatisfied: entityScorecard.reduce(
        (sum, row) => sum + row.satisfied,
        0,
      ),
      totalExcepted: entityScorecard.reduce(
        (sum, row) => sum + row.excepted,
        0,
      ),
    }),
  ];
  return { entityScorecard, cohortTrend };
}
