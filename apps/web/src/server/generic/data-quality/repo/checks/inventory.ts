import { and, eq, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import { inventoryEntry, location } from "~/server/db/retained-tables";
import { product } from "~/server/db/schema";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { filled, not, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

import {
  hasAcquiringExpense,
  hasPurchaseProductLink,
} from "./product-acquisition";

/** Bump when the rules or their declared scoring metadata change. */
const INVENTORY_QUALITY_RULES_VERSION = 3;

export const inventoryChecks = defineStoredEntityChecks({
  entity: "inventory",
  table: inventoryEntry,
  rulesVersion: INVENTORY_QUALITY_RULES_VERSION,
  load: loadInventoryQualityRecords,
  facts: {
    locationName: "location",
    verifiedAt: "verification date",
    hasProductAcquisition: "has purchase of the product",
  },
  checks: {
    inventory_display_image: { pass: { hasDisplayImage: true } },
    inventory_unknown_location: { pass: { locationName: not("Unknown") } },
    // Installed fixtures and non-stock-tracked goods are excluded from audits;
    // only stock-tracked movable stock needs a verification date.
    inventory_verified: {
      when: { placement: "stock", stockTracked: true },
      pass: { verifiedAt: filled },
    },
    inventory_source: {
      when: { acquisitionOrigin: not("gift", "previously_owned") },
      pass: {
        any: [
          { sourceExpenseId: present },
          { sourcePurchaseId: present },
          { hasProductAcquisition: true },
        ],
      },
    },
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
        ${hasAcquiringExpense(outer(inventoryEntry.productId))}
        OR ${hasPurchaseProductLink(outer(inventoryEntry.productId))}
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
