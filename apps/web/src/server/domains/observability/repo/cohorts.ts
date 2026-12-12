import {
  dataCheckAssessed,
  dataChecksByEntity,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { qualityOverviewData } from "@cubby/schemas/observability";
import { researchChecks } from "@cubby/schemas/work-queue-policy";
import { sql } from "drizzle-orm";

import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { needsYouQuestionStatus } from "~/server/db/tables/needs-you";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { waitingQualityReasons } from "~/server/generic/data-quality/repo/exception-reasons";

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
  const entityScorecard = await reportRows(
    db,
    shape.entityScorecard.element,
    sql`WITH specs AS (
 SELECT r.kind, r.label, r.version, r."checkCount",
   ARRAY(SELECT jsonb_array_elements_text(r.keys)) AS keys
 FROM jsonb_to_recordset(${JSON.stringify(entitySpecs)}::jsonb)
   AS r(kind text, label text, version int, "checkCount" int, keys jsonb)),
 records AS (SELECT kind, count(*)::int AS n FROM "Entity" WHERE ${notDeleted("Entity")} GROUP BY kind),
 assessed AS (
 SELECT q.kind,
   count(*) FILTER (WHERE c.val = ${state.pass})::int AS satisfied,
   count(*) FILTER (WHERE c.val = ${state.gap} OR wait.id IS NOT NULL)::int AS open,
   count(*) FILTER (WHERE c.val = ${state.waived} AND wait.id IS NULL)::int AS excepted,
   count(wait.id)::int AS waiting,
   count(*) FILTER (WHERE c.val <> ${state.not_applicable})::int AS assessed_checks,
   count(*) FILTER (WHERE c.val = ${state.gap} AND c.key = ANY(${textArrayParam(researchCheckKeys)}))::int AS research_gaps
 FROM "QualitySnapshot" q
 JOIN specs s ON s.kind = q.kind AND s.version = q."rulesVersion"
 JOIN "Entity" e ON e.id = q."entityId" AND e.kind = q.kind AND ${notDeleted("e")}
 CROSS JOIN LATERAL jsonb_each_text(q.checks) AS c(key, val)
 LEFT JOIN "DataException" wait ON c.val = ${state.waived}
   AND wait."entityId" = q."entityId" AND wait."check" = c.key
   AND wait.reason = ANY(${textArrayParam([...waitingQualityReasons])})
 WHERE c.key = ANY(s.keys)
 GROUP BY q.kind),
 work AS (SELECT n."primaryEntity" AS entity, count(*)::int AS member
 FROM "NeedsYouQuestion" n WHERE n.status = ${sqlEnumConstant(needsYouQuestionStatus, needsYouQuestionStatus.enum.open)} GROUP BY n."primaryEntity")
 SELECT s.kind AS "entityType", s.label, coalesce(records.n, 0)::int AS "totalRecords",
   coalesce(a.open, 0)::int AS open, coalesce(a.satisfied, 0)::int AS satisfied,
   coalesce(a.excepted, 0)::int AS excepted,
   greatest(0, coalesce(records.n, 0) * s."checkCount" - coalesce(a.assessed_checks, 0))::int AS unassessed,
   CASE WHEN a.open > 0 THEN least(99.9, round(100.0 * a.satisfied / (a.open + a.satisfied), 1)) WHEN a.satisfied > 0 THEN 100 END::float8 AS "completenessPct",
   jsonb_build_object(
     'researchGaps', coalesce(a.research_gaps, 0),
     'needsYou', coalesce(work.member, 0),
     'waitingEvidence', coalesce(a.waiting, 0),
     'terminalExempt', coalesce(a.excepted, 0)
   ) AS blockers
 FROM specs s
 LEFT JOIN records ON records.kind = s.kind
 LEFT JOIN assessed a ON a.kind = s.kind
 LEFT JOIN work ON work.entity = s.kind
 ORDER BY s.kind`,
  );
  const historicalTrend = await reportRows(
    db,
    shape.cohortTrend.element,
    sql`SELECT "cohortDate", sum("openCount")::int AS "totalOpen", sum("satisfiedCount")::int AS "totalSatisfied",
 sum("exceptedCount")::int AS "totalExcepted" FROM "QualitySnapshotCohort"
 WHERE "cohortDate" BETWEEN (${day}::date - 29)::text AND (${day}::date - 1)::text
 GROUP BY 1 ORDER BY 1`,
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
