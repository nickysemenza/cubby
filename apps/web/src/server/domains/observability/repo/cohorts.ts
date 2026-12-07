import {
  dataChecksByEntity,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entityInspectorMetadata } from "@cubby/schemas/entity-manifest";
import { qualityOverviewData } from "@cubby/schemas/observability";
import { researchChecks } from "@cubby/schemas/work-queue-policy";
import { sql } from "drizzle-orm";

import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { workItemWork } from "~/server/kernel/work-state";

import { reportRows } from "./query";
const shape = qualityOverviewData.shape;
const state = entityQualityCheckState.enum;
const researchCheckKeys = [...researchChecks];
export function qualityRules() {
  return scoredEntities.flatMap((kind) =>
    dataChecksByEntity[kind].options.map((key) => ({
      kind,
      key,
      version: storedEntryFor(kind).rulesVersion,
    })),
  );
}
export async function readCohorts(db: Database) {
  const day = householdLocalDate();
  const entitySpecs = scoredEntities.map((kind) => {
    const keys = dataChecksByEntity[kind].options;
    return {
      kind,
      label: entityInspectorMetadata[kind].singular,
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
   count(*) FILTER (WHERE c.val = ${state.gap})::int AS open,
   count(*) FILTER (WHERE c.val = ${state.waived})::int AS excepted,
   count(*) FILTER (WHERE c.val IS NOT NULL)::int AS assessed_checks,
   count(*) FILTER (WHERE c.val = ${state.gap} AND c.key = ANY(${textArrayParam(researchCheckKeys)}))::int AS research_gaps
 FROM "QualitySnapshot" q
 JOIN specs s ON s.kind = q.kind AND s.version = q."rulesVersion"
 JOIN "Entity" e ON e.id = q."entityId" AND e.kind = q.kind AND ${notDeleted("e")}
 CROSS JOIN LATERAL jsonb_each_text(q.checks) AS c(key, val)
 WHERE c.key = ANY(s.keys)
 GROUP BY q.kind),
 work AS (SELECT w.entity,
   count(*) FILTER (WHERE ${workItemWork.agentWork.sql(sql`w`)})::int AS automated,
   count(*) FILTER (WHERE ${workItemWork.held.sql(sql`w`)})::int AS member,
   count(*) FILTER (WHERE ${workItemWork.evidenceWait.sql(sql`w`)})::int AS waiting
 FROM "WorkItem" w GROUP BY w.entity)
 SELECT s.kind AS "entityType", s.label, coalesce(records.n, 0)::int AS "totalRecords",
   coalesce(a.open, 0)::int AS open, coalesce(a.satisfied, 0)::int AS satisfied,
   coalesce(a.excepted, 0)::int AS excepted,
   greatest(0, coalesce(records.n, 0) * s."checkCount" - coalesce(a.assessed_checks, 0))::int AS unassessed,
   round(100.0 * coalesce(a.satisfied, 0) / nullif(coalesce(a.open, 0) + coalesce(a.satisfied, 0), 0), 1)::float8 AS "completenessPct",
   jsonb_build_object(
     'autoEnrichable', coalesce(work.automated, 0) + coalesce(a.research_gaps, 0),
     'needsYou', coalesce(work.member, 0),
     'waitingEvidence', coalesce(work.waiting, 0),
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
