import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { storedFieldDecision } from "@cubby/schemas/derived-value";
import { entitySchema } from "@cubby/schemas/entity";
import {
  fieldEmptyReason,
  fieldProvenance,
} from "@cubby/schemas/field-envelope";
import {
  qualityOverviewData,
  type QualityOverview,
} from "@cubby/schemas/observability";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";

import { readCohorts } from "./cohorts";
import { readIdentity } from "./identity";
import { reportRows } from "./query";
import { readRecipeWaterfall } from "./recipe";
const shape = qualityOverviewData.shape;
const provenance = z.enum(
  fieldProvenance.options.map((o) => o.shape.kind.value),
).enum;
const valueOutcome =
  storedFieldDecision.shape.outcome.options[0].shape.kind.value;
const buckets = shape.provenanceMix.element.keyof().enum;
const projections = [
  {
    kind: entitySchema.enum.product,
    table: "ProductReadSnapshot",
    fields: ["price", "food", "ownership", "readFacts"],
  },
  {
    kind: entitySchema.enum.inventory,
    table: "InventoryReadSnapshot",
    fields: ["ownership", "valuation"],
  },
  {
    kind: entitySchema.enum.expense,
    table: "ExpenseReadSnapshot",
    fields: ["beneficiaryResult"],
  },
  {
    kind: entitySchema.enum.project,
    table: "ProjectReadSnapshot",
    fields: ["completionYear", "workDiagnosticFacts", "rollups"],
  },
  {
    kind: entitySchema.enum.shipment,
    table: "ShipmentReadSnapshot",
    fields: ["eventSummary"],
  },
];
function readProvenance(db: Database) {
  const branches = projections.map(
    (p) => sql`SELECT ${p.kind}::text AS kind,d.decision FROM "Entity" e
 LEFT JOIN ${sql.identifier(p.table)} s ON s."entityId"=e.id CROSS JOIN LATERAL unnest(ARRAY[
 ${sql.join(
   p.fields.map((field) => sql`s.${sql.identifier(field + "Decision")}`),
   sql`,`,
 )}]) d(decision)
 WHERE e.kind=${p.kind} AND ${notDeleted("e")}`,
  );
  return reportRows(
    db,
    shape.provenanceMix.element,
    sql`WITH decisions AS (${sql.join(branches, sql` UNION ALL `)}),
 buckets AS (SELECT kind,CASE WHEN decision#>>'{outcome,reason}'=${fieldEmptyReason.enum.mixed} THEN ${buckets.ambiguous}
 WHEN decision#>>'{outcome,kind}' IS DISTINCT FROM ${valueOutcome} THEN ${buckets.missing} ELSE coalesce(decision#>>'{provenance,kind}',${buckets.missing}) END AS bucket FROM decisions)
 SELECT kind AS "entityType",count(*) FILTER(WHERE bucket=${provenance.own})::int AS own,count(*) FILTER(WHERE bucket=${provenance.inherited})::int AS inherited,
 count(*) FILTER(WHERE bucket=${provenance.default})::int AS defaulted,count(*) FILTER(WHERE bucket=${provenance.allocated})::int AS allocated,
 count(*) FILTER(WHERE bucket=${provenance.computed})::int AS computed,count(*) FILTER(WHERE bucket=${buckets.missing})::int AS missing,count(*) FILTER(WHERE bucket=${buckets.ambiguous})::int AS ambiguous FROM buckets GROUP BY kind ORDER BY kind`,
  );
}
function readStanding(db: Database) {
  return reportRows(
    db,
    shape.standingAnswerImpact.element,
    sql`SELECT e.shortcode,
 split_part(f.key,':',2) AS label,count(DISTINCT (d."scopeKind",d."scopeKey"))::int AS "affectedCount" FROM "FactKey" f
 JOIN "ScopeDep" d ON d.key=f.key JOIN "Entity" e ON e.id::text=f."factId" AND ${notDeleted("e")}
 WHERE split_part(f.key,':',1)=${"index"} AND split_part(f.key,':',2) IN (${"financialAccount.statementAlias"},${"vendor.merchant"},${"vendorAccount.standingPurchaser"})
 GROUP BY e.shortcode,2 ORDER BY 3 DESC,e.shortcode,2 LIMIT 15`,
  );
}
function readLeverage(db: Database) {
  return reportRows(
    db,
    shape.leverageRanking.element,
    sql`WITH dependencies AS (
 SELECT i.id AS owner,r.id AS affected FROM "RecipeSectionIngredient" l JOIN "Ingredient" i ON i.id=l."ingredientId" AND ${notDeleted("i")} JOIN "RecipeSection" s ON s.id=l."recipeSectionId" AND ${notDeleted("s")} JOIN "Recipe" r ON r.id=s."recipeId" AND ${notDeleted("r")} WHERE ${notDeleted("l")}
 UNION SELECT p.id,r.id FROM "Product" p JOIN "RecipeSectionIngredient" l ON l."ingredientId"=p."ingredientId" AND ${notDeleted("l")} JOIN "RecipeSection" s ON s.id=l."recipeSectionId" AND ${notDeleted("s")} JOIN "Recipe" r ON r.id=s."recipeId" AND ${notDeleted("r")} WHERE ${notDeleted("p")}
 UNION SELECT p."vendorId",p.id FROM "Purchase" p WHERE ${notDeleted("p")}
 UNION SELECT p."categoryId",p.id FROM "Product" p WHERE ${notDeleted("p")}
 ), gaps AS (SELECT q."entityId",e.shortcode,e.kind,c.key FROM "QualitySnapshot" q JOIN "Entity" e ON e.id=q."entityId" AND ${notDeleted("e")}
 CROSS JOIN LATERAL jsonb_each_text(q.checks) c WHERE c.value=${entityQualityCheckState.enum.gap})
 SELECT g.kind AS "entityType",g.shortcode,coalesce(nullif(doc.title,''),g.shortcode) AS label,g.key AS "gapKind",count(DISTINCT d.affected)::int AS "affectedCount",
 count(DISTINCT d.affected)::text || CASE WHEN g.kind=${entitySchema.enum.vendor} THEN ' purchases from this vendor' WHEN g.kind=${entitySchema.enum.productCategory} THEN ' products using this category' ELSE ' recipes using this ingredient or product' END AS "impactSummary"
 FROM gaps g JOIN dependencies d ON d.owner=g."entityId" LEFT JOIN "SearchDocument" doc ON doc."entityId"=g."entityId" AND ${notDeleted("doc")} GROUP BY g.kind,g.shortcode,doc.title,g.key ORDER BY 5 DESC,g.shortcode,g.key LIMIT 15`,
  );
}
export async function readQualityOverview(
  db: Database,
): Promise<NonNullable<QualityOverview["data"]>> {
  const [
    cohorts,
    identity,
    provenanceMix,
    standingAnswerImpact,
    recipeWaterfall,
    leverageRanking,
  ] = await Promise.all([
    readCohorts(db),
    readIdentity(db),
    readProvenance(db),
    readStanding(db),
    readRecipeWaterfall(db),
    readLeverage(db),
  ]);
  return {
    ...cohorts,
    ...identity,
    provenanceMix,
    standingAnswerImpact,
    recipeWaterfall,
    leverageRanking,
  };
}
