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
import { requestedRows } from "~/server/db/helpers/requested";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";

import { readCohorts } from "./cohorts";
import { readIdentity } from "./identity";
import { reportRows } from "./query";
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
    fields: ["completionYear", "rollups"],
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
function readLeverage(db: Database) {
  const specs = requestedRows(
    [
      entitySchema.enum.ingredient,
      entitySchema.enum.product,
      entitySchema.enum.vendor,
      entitySchema.enum.productCategory,
    ].map((kind) => ({
      kind,
      version: storedEntryFor(kind).rulesVersion,
    })),
    { kind: "text", version: "int" },
    "specs",
  );
  return reportRows(
    db,
    shape.leverageRanking.element,
    sql`WITH specs AS (SELECT ${specs.col("kind")} AS kind, ${specs.col("version")} AS version FROM ${specs.from}),
 ingredient_recipes AS MATERIALIZED (
 SELECT l."ingredientId" AS id,count(DISTINCT s."recipeId")::int AS cnt
 FROM "RecipeSectionIngredient" l
 JOIN "RecipeSection" s ON s.id=l."recipeSectionId" AND ${notDeleted("s")}
 JOIN "Recipe" r ON r.id=s."recipeId" AND ${notDeleted("r")}
 WHERE ${notDeleted("l")} AND l."ingredientId" IS NOT NULL
 GROUP BY l."ingredientId"
 ),
 owner_counts AS MATERIALIZED (
 SELECT ${entitySchema.enum.ingredient}::text AS kind,ir.id AS owner,ir.cnt FROM ingredient_recipes ir
 UNION ALL
 SELECT ${entitySchema.enum.product}::text,p.id,ir.cnt FROM "Product" p JOIN ingredient_recipes ir ON ir.id=p."ingredientId" WHERE ${notDeleted("p")}
 UNION ALL
 SELECT ${entitySchema.enum.vendor}::text,p."vendorId",count(*)::int FROM "Purchase" p WHERE ${notDeleted("p")} AND p."vendorId" IS NOT NULL GROUP BY p."vendorId"
 UNION ALL
 SELECT ${entitySchema.enum.productCategory}::text,p."categoryId",count(*)::int FROM "Product" p WHERE ${notDeleted("p")} AND p."categoryId" IS NOT NULL GROUP BY p."categoryId"
 ),
 top_gaps AS (
 SELECT q."entityId",e.shortcode,e.kind,c.key,oc.cnt
 FROM owner_counts oc
 JOIN specs s ON s.kind=oc.kind
 JOIN "QualitySnapshot" q ON q."entityId"=oc.owner AND q.kind=oc.kind AND q."rulesVersion"=s.version
 JOIN "Entity" e ON e.id=q."entityId" AND ${notDeleted("e")}
 CROSS JOIN LATERAL jsonb_each_text(q.checks) c
 WHERE c.value=${entityQualityCheckState.enum.gap}
 ORDER BY oc.cnt DESC,e.shortcode,c.key
 LIMIT 15
 )
 SELECT g.kind AS "entityType",g.shortcode,coalesce(nullif(coalesce(i.name,p.name,v.name,pc.name),''),g.shortcode) AS label,g.key AS "gapKind",g.cnt AS "affectedCount",
 g.cnt::text || CASE WHEN g.kind=${entitySchema.enum.vendor} THEN ' purchases from this vendor' WHEN g.kind=${entitySchema.enum.productCategory} THEN ' products using this category' ELSE ' recipes using this ingredient or product' END AS "impactSummary"
 FROM top_gaps g
 LEFT JOIN "Ingredient" i ON g.kind=${entitySchema.enum.ingredient} AND i.id=g."entityId"
 LEFT JOIN "Product" p ON g.kind=${entitySchema.enum.product} AND p.id=g."entityId"
 LEFT JOIN "Vendor" v ON g.kind=${entitySchema.enum.vendor} AND v.id=g."entityId"
 LEFT JOIN "ProductCategory" pc ON g.kind=${entitySchema.enum.productCategory} AND pc.id=g."entityId"
 ORDER BY g.cnt DESC,g.shortcode,g.key`,
  );
}
export async function readQualityOverview(
  db: Database,
): Promise<NonNullable<QualityOverview["data"]>> {
  // Run Neon queries sequentially so MCP's 1-connection bounded-stale pool
  // never queues parallel scans into acquire timeouts (CUBBY-34K).
  const cohorts = await readCohorts(db);
  const identity = await readIdentity(db);
  const provenanceMix = await readProvenance(db);
  const standingAnswerImpact: z.output<
    typeof qualityOverviewData
  >["standingAnswerImpact"] = [];
  const leverageRanking = await readLeverage(db);
  return {
    ...cohorts,
    ...identity,
    provenanceMix,
    standingAnswerImpact,
    leverageRanking,
  };
}
