import { and, eq, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { expenseAcquisitionSql } from "~/server/db/computed/expense-aggregate-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { inventoryEntry, location } from "~/server/db/retained-tables";
import { product } from "~/server/db/schema";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

/** Bump when the rules or their declared scoring metadata change. */
const INVENTORY_QUALITY_RULES_VERSION = 3;

type InventoryQualityRecord = Awaited<
  ReturnType<typeof loadInventoryQualityRecords>
>[number];

export const inventoryChecks = defineStoredEntityChecks({
  entity: "inventory",
  table: inventoryEntry,
  rulesVersion: INVENTORY_QUALITY_RULES_VERSION,
  load: loadInventoryQualityRecords,
  checks: {
    inventory_display_image: qualityCheck.hasImage,
    inventory_unknown_location: qualityCheck.observed<InventoryQualityRecord>(
      (record) => record.locationName !== "Unknown",
    ),
    // Installed fixtures and non-stock-tracked goods are excluded from audits;
    // only stock-tracked movable stock needs a verification date.
    inventory_verified: qualityCheck.when(
      (record: InventoryQualityRecord) =>
        record.placement === "stock" && record.stockTracked,
      qualityCheck.required("verifiedAt"),
    ),
    inventory_source: qualityCheck.when(
      (record: InventoryQualityRecord) =>
        record.acquisitionOrigin !== "gift" &&
        record.acquisitionOrigin !== "previously_owned",
      qualityCheck.observed<InventoryQualityRecord>(
        (record) =>
          record.sourceExpenseId !== null ||
          record.sourcePurchaseId !== null ||
          record.hasProductAcquisition,
      ),
    ),
  },
});

async function loadInventoryQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  return unwrapDb(db)
    .select({
      id: inventoryEntry.id,
      shortcode: inventoryEntry.shortcode,
      placement: inventoryEntry.placement,
      verifiedAt: inventoryEntry.verifiedAt,
      sourceExpenseId: inventoryEntry.sourceExpenseId,
      sourcePurchaseId: inventoryEntry.sourcePurchaseId,
      locationName: location.name,
      acquisitionOrigin: product.acquisitionOrigin,
      stockTracked: sql<boolean>`COALESCE(${effectiveFieldSql<boolean | null>("product", "stockTracked", "Product")}, false)`,
      hasProductAcquisition: sql<boolean>`(
        EXISTS (
          SELECT 1 FROM "Expense" dq_inv_acq
          WHERE dq_inv_acq."productId" = ${inventoryEntry.productId}
            AND ${notDeleted("dq_inv_acq")}
            AND ${sql.raw(actualExpenseSql("dq_inv_acq"))}
            AND ${sql.raw(expenseAcquisitionSql("dq_inv_acq"))}
        )
        OR EXISTS (
          SELECT 1 FROM "EntityLink" dq_inv_pp
          JOIN "Purchase" dq_inv_pur
            ON dq_inv_pur."id" = dq_inv_pp."fromEntityId"
            AND ${notDeleted("dq_inv_pur")}
          WHERE dq_inv_pp."toEntityId" = ${inventoryEntry.productId}
            AND ${notDeleted("dq_inv_pp")}
            AND dq_inv_pp."kind" = 'purchaseProduct'
            AND dq_inv_pp."acquisitionConfirmed" = true
        )
      )`,
      hasDisplayImage: sql<boolean>`${await entityDisplayImagePresenceSql("inventory", sql`${inventoryEntry.id}`)}`,
    })
    .from(inventoryEntry)
    .leftJoin(
      location,
      and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
    )
    .leftJoin(
      product,
      and(eq(product.id, inventoryEntry.productId), notDeleted(product)),
    )
    .where(
      and(
        notDeleted(inventoryEntry),
        sql`${inventoryEntry.id} = ANY(${uuidArrayParam(ids)})`,
      ),
    );
}
