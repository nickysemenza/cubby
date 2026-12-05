import {
  dataChecksByEntity,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entityInspectorMetadata } from "@cubby/schemas/entity-manifest";
import { gapWorkClass } from "@cubby/schemas/kernel/stage";
import { qualityOverviewData } from "@cubby/schemas/observability";
import { sql } from "drizzle-orm";

import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";

import { reportRows } from "./query";
const shape = qualityOverviewData.shape;
const state = entityQualityCheckState.enum;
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
  const checks = qualityRules();
  await repositoryQueries(db)
    .execute(sql`WITH rules AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(checks)}::jsonb) AS r(kind text,key text,version int))
 INSERT INTO "QualitySnapshotCohort" ("cohortDate","entityType","checkKey","ruleVersion","satisfiedCount","openCount","exceptedCount","unassessedCount")
 SELECT ${day},r.kind,r.key,r.version::text,count(e.id) FILTER(WHERE q.checks->>r.key=${state.pass}),
 count(e.id) FILTER(WHERE q.checks->>r.key=${state.gap}),count(e.id) FILTER(WHERE q.checks->>r.key=${state.waived}),
 count(e.id) FILTER(WHERE q.checks->>r.key IS NULL)
 FROM rules r LEFT JOIN "Entity" e ON e.kind=r.kind AND ${notDeleted("e")}
 LEFT JOIN "QualitySnapshot" q ON q."entityId"=e.id AND q.kind=r.kind AND q."rulesVersion"=r.version
 GROUP BY r.kind,r.key,r.version ORDER BY r.kind,r.key
 ON CONFLICT ("cohortDate","entityType","checkKey") DO UPDATE SET
 "ruleVersion"=excluded."ruleVersion","satisfiedCount"=excluded."satisfiedCount","openCount"=excluded."openCount",
 "exceptedCount"=excluded."exceptedCount","unassessedCount"=excluded."unassessedCount","updatedAt"=now()`);
  const [entityScorecard, cohortTrend] = await Promise.all([
    reportRows(
      db,
      shape.entityScorecard.element,
      sql`WITH daily AS (
 SELECT "entityType",sum("openCount")::int AS open,sum("satisfiedCount")::int AS satisfied,sum("exceptedCount")::int AS excepted,
 sum("unassessedCount")::int AS unassessed
 FROM "QualitySnapshotCohort" WHERE "cohortDate"=${day} GROUP BY 1),
 records AS (SELECT kind, count(*)::int AS n FROM "Entity" WHERE ${notDeleted("Entity")} GROUP BY kind),
 work AS (SELECT entity,count(*) FILTER(WHERE "workClass"=${gapWorkClass.enum.agent_work}) AS automated,
 count(*) FILTER(WHERE "workClass"=${gapWorkClass.enum.member_hold}) AS member,
 count(*) FILTER(WHERE "workClass"=${gapWorkClass.enum.evidence_wait}) AS waiting FROM "WorkItem" WHERE "isPublishedQuality" GROUP BY entity)
 SELECT "entityType",(CAST(${JSON.stringify(Object.fromEntries(scoredEntities.map((kind) => [kind, entityInspectorMetadata[kind].singular])))} AS jsonb)->>"entityType") AS label,coalesce(records.n,0) AS "totalRecords",open,satisfied,excepted,unassessed,
 round(100.0*satisfied/nullif(open+satisfied,0),1)::float8 AS "completenessPct",
 jsonb_build_object('autoEnrichable',coalesce(automated,0),'needsYou',coalesce(member,0),'waitingEvidence',coalesce(waiting,0),'terminalExempt',excepted) AS blockers
 FROM daily LEFT JOIN records ON records.kind=daily."entityType" LEFT JOIN work ON work.entity=daily."entityType" ORDER BY "entityType"`,
    ),
    reportRows(
      db,
      shape.cohortTrend.element,
      sql`SELECT "cohortDate",sum("openCount")::int AS "totalOpen",sum("satisfiedCount")::int AS "totalSatisfied",
 sum("exceptedCount")::int AS "totalExcepted" FROM "QualitySnapshotCohort" WHERE "cohortDate" BETWEEN (${day}::date-29)::text AND ${day} GROUP BY 1 ORDER BY 1`,
    ),
  ]);
  return { entityScorecard, cohortTrend };
}
