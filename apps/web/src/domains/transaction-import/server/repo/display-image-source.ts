import { imageDisplaySourceClass } from "@cubby/schemas/display-images";
import { entitySchema, type Entity } from "@cubby/schemas/entity";
import { sql, type SQL } from "drizzle-orm";

import { suggestedMerchantVendorCandidatesSql } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import { sourceTransactionSettlementsForRecords } from "~/server/db/computed/source-transaction-settlement-sql";
import { statementMerchantKeySql } from "~/server/db/helpers/merchant-key";
import { notDeleted } from "~/server/db/helpers/predicates";

/**
 * A Source record borrows image candidates and their dependencies through
 * every transaction its accepted evidence settles. Keep the settled set a root
 * predicate: joining it around the transaction branch exceeds
 * join_collapse_limit, and the planner then hashes every product image instead
 * of following indexes from the page's few settled transactions.
 */
const acceptedTransactionRoot =
  () => sql`refs."entityKind" = ${entitySchema.enum.sourceTransactionRecord}
          AND s.id = ANY(ARRAY(
            SELECT accepted."transaction" FROM source_display_settlements accepted
            WHERE accepted."record" = refs."entityId"
          ))`;

/** Reuse one page-scoped transaction reach across every source image branch. */
const sourceDisplaySettlementsSql =
  (): SQL => sql`, source_display_settlements AS MATERIALIZED (
        ${sourceTransactionSettlementsForRecords(sql`
          SELECT refs."entityId" FROM refs
          WHERE refs."entityKind"=${entitySchema.enum.sourceTransactionRecord}
        `)}
      )`;

const recordMerchantKey = statementMerchantKeySql(sql`record.merchant`);

/** One history scan for all source-record merchants requested by this image batch. */
const sourceMerchantImagesSql = (): SQL => {
  const merchantKeys = sql`
    SELECT DISTINCT ${recordMerchantKey}
    FROM "SourceTransactionRecord" record
    WHERE record.id = ANY(ARRAY(
        SELECT refs."entityId" FROM refs
        WHERE refs."entityKind" = ${entitySchema.enum.sourceTransactionRecord}
      ))
      AND ${notDeleted("record")}
      AND record.merchant IS NOT NULL
      AND ${recordMerchantKey} <> ''`;
  return sql`, source_merchant_vendors AS MATERIALIZED (
    ${suggestedMerchantVendorCandidatesSql(merchantKeys)}
  )`;
};

/** Accepted evidence wins, with an unambiguous inferred merchant logo as a fallback mark. */
export const sourceTransactionDisplayImages = {
  entity: entitySchema.enum.sourceTransactionRecord,
  borrowFrom: entitySchema.enum.financialTransaction,
  borrowRoot: acceptedTransactionRoot,
  dependencies: (): SQL =>
    sql`${sourceDisplaySettlementsSql()}${sourceMerchantImagesSql()}`,
  fallback: (
    priority: number,
    groups: SQL,
    directStorageBranch: (entity: Entity) => SQL | null,
  ): SQL => sql`
      SELECT candidate.key, candidate.shortcode,
             ${priority}::integer AS priority,
             ${groups},
             1::integer AS "subjectMatchRank",
             0::integer AS "purposeRank",
             candidate."sortOrder", candidate."createdAt", candidate."imageId",
             ${entitySchema.enum.vendor}::text AS "ownerKind",
             seller.id AS "ownerId",
             seller.name::text AS "ownerLabel",
             NULL::text AS "viaKind",
             NULL::uuid AS "viaId",
             ARRAY[seller.id]::uuid[] AS "hopIds",
             ${imageDisplaySourceClass.enum["brand-mark"]}::text AS "sourceClass",
             'sourceTransactionRecord.inferred-merchant'::text AS "ruleId",
             false AS "galleryEligible",
             NULL::text AS "observedAt",
             seller.name::text AS caption
      FROM "SourceTransactionRecord" record
      JOIN source_merchant_vendors merchant
        ON merchant."merchantKey" = ${recordMerchantKey}
      JOIN "Vendor" seller ON seller.shortcode = merchant."vendorShortcode" AND ${notDeleted("seller")}
      JOIN LATERAL (
        SELECT ${entitySchema.enum.vendor}::text AS "entityKind", seller.id AS "entityId"
      ) vendor_ref ON true
      JOIN LATERAL (
        SELECT candidate.*
        FROM (SELECT vendor_ref.*) refs
        JOIN LATERAL (${directStorageBranch(entitySchema.enum.vendor)}) candidate ON true
      ) candidate ON true
      WHERE refs."entityKind" = ${entitySchema.enum.sourceTransactionRecord}
        AND record.id = refs."entityId" AND ${notDeleted("record")}`,
};
