import { emailProvider } from "@cubby/schemas/email-fields";
import { entitySchema } from "@cubby/schemas/entity";
import { EXTERNAL_ID_KINDS } from "@cubby/schemas/external-id";
import { qualityOverviewData } from "@cubby/schemas/observability";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";

import { reportRows } from "./query";
const shape = qualityOverviewData.shape;
const disagreement = shape.identityDisagreements.element.shape.kind.enum;
const evidence = shape.typedEvidence.element.shape.kind.enum;
const primaryKinds = Object.entries(EXTERNAL_ID_KINDS)
  .filter(([, v]) => v.primarySlot)
  .map(([k]) => k);
const claims = sql`SELECT c.*,e.shortcode,e."deletedAt" IS NOT NULL AS tombstone,v.name AS issuer,s.issuer AS canonical,s."vendorId",
 bool_or(c."isPrimary") FILTER(WHERE ${notDeleted("c")}) OVER(PARTITION BY c."entityId",c.kind,c.source) AS has_primary
 FROM "EntityExternalId" c JOIN "Entity" e ON e.id=c."entityId" AND e.kind=c."entityKind"
 JOIN "ExternalSource" s ON s.slug=c.source LEFT JOIN "Vendor" v ON v.id=s."vendorId" AND ${notDeleted("v")}`;
export async function readIdentity(db: Database) {
  const externalIdMatrix = await reportRows(
    db,
    shape.externalIdMatrix.element,
    sql`WITH c AS (${claims}), eligible AS (
 SELECT kind, GREATEST(0, sum(n))::int AS n FROM (
   SELECT kind, "liveCount" AS n FROM "EntityKindCount"
   UNION ALL
   SELECT kind, delta AS n FROM "EntityKindCountDelta"
 ) counts GROUP BY kind)
 SELECT "entityKind" AS "entityType",c.kind,source,issuer AS "issuerVendorName",count(DISTINCT "entityId") FILTER(WHERE NOT tombstone AND ${notDeleted("c")})::int AS "coveredEntities",
 coalesce(n,0) AS "eligibleEntities",round(100.0*count(DISTINCT "entityId") FILTER(WHERE NOT tombstone AND ${notDeleted("c")})/nullif(n,0),1)::float8 AS "coveragePct",
 count(*) FILTER(WHERE ${notDeleted("c")})::int AS "liveClaims",count(*) FILTER(WHERE "deletedAt" IS NOT NULL)::int AS "historicalClaims",
 count(DISTINCT "entityId") FILTER(WHERE NOT tombstone AND ${notDeleted("c")} AND NOT coalesce(has_primary,false) AND c.kind=ANY(${textArrayParam(primaryKinds)}))::int AS "missingPrimaryCount",
 count(*) FILTER(WHERE tombstone AND ${notDeleted("c")})::int AS "softDeletedParentClaims" FROM c LEFT JOIN eligible ON eligible.kind=c."entityKind"
 GROUP BY c."entityKind",c.kind,source,issuer,n ORDER BY 1,2,3`,
  );
  const identityDisagreements = await reportRows(
    db,
    shape.identityDisagreements.element,
    sql`WITH c AS MATERIALIZED (${claims}), aliases AS (
 SELECT "vendorId",kind,"externalId" FROM c WHERE ${notDeleted("c")} AND NOT tombstone AND "vendorId" IS NOT NULL GROUP BY 1,2,3 HAVING count(DISTINCT "entityId")>1
 ), disagreed AS (
 SELECT ${disagreement.missing_primary}::text AS kind,c."entityKind",shortcode,${"Live identifier slot has no primary claim"}::text AS summary FROM c WHERE NOT tombstone AND ${notDeleted("c")} AND NOT coalesce(has_primary,false) AND c.kind=ANY(${textArrayParam(primaryKinds)})
 UNION SELECT ${disagreement.soft_deleted_parent},c."entityKind",shortcode,${"Live identifier belongs to a deleted record"} FROM c WHERE tombstone AND ${notDeleted("c")}
 UNION SELECT ${disagreement.issuer_drift},c."entityKind",shortcode,${"Product identifier uses a vendor source without the issuer flag"} FROM c WHERE "entityKind"=${entitySchema.enum.product} AND "vendorId" IS NOT NULL AND NOT canonical AND NOT tombstone AND ${notDeleted("c")}
 UNION SELECT ${disagreement.competing_alias},c."entityKind",shortcode,${"Multiple records claim the same vendor identifier through different sources"} FROM c JOIN aliases USING("vendorId",kind,"externalId") WHERE NOT tombstone AND ${notDeleted("c")})
 SELECT kind,"entityKind" AS "entityType",summary,count(*)::int AS count,min(shortcode) AS "sampleShortcode" FROM disagreed GROUP BY 1,2,3 ORDER BY 4 DESC,1,2`,
  );
  const typedEvidence = await reportRows(
    db,
    shape.typedEvidence.element,
    sql`SELECT ${evidence.gmail}::text AS kind,${entitySchema.enum.email}::text AS "entityType",count(*) FILTER(WHERE provider=${emailProvider.enum.gmail} AND "messageId" IS NOT NULL)::int AS "coveredEntities",count(*)::int AS "eligibleEntities" FROM "Email" WHERE ${notDeleted("Email")}
 UNION ALL SELECT ${evidence.shop_order},${entitySchema.enum.purchase},count(*) FILTER(WHERE EXISTS(SELECT FROM "ShopOrder" s WHERE s."linkedPurchaseId"=p.id AND ${notDeleted("s")}))::int,count(*)::int FROM "Purchase" p WHERE ${notDeleted("p")}
 UNION ALL SELECT ${evidence.usda_fdc},${entitySchema.enum.product},count(fdc_id)::int,count(*)::int FROM "Product" WHERE ${notDeleted("Product")}
 -- includes-deleted: anchor event lifecycle uses retiredAt
 UNION ALL SELECT ${evidence.bank_statement},${entitySchema.enum.financialTransaction},count(*) FILTER(WHERE EXISTS(
   SELECT FROM "SourceTransactionRecord" o WHERE o.id=o."eventId" AND o."retiredAt" IS NULL AND o."acceptedTransactionId"=t.id))::int,count(*)::int FROM "FinancialTransaction" t WHERE ${notDeleted("t")}
 UNION ALL SELECT ${evidence.shipment_tracking},${entitySchema.enum.shipment},count(*) FILTER(WHERE nullif("trackingNumber",'') IS NOT NULL OR jsonb_array_length(coalesce("extraTrackingNumbers",'[]'))>0)::int,count(*)::int FROM "Shipment" WHERE ${notDeleted("Shipment")}`,
  );
  return { externalIdMatrix, identityDisagreements, typedEvidence };
}
