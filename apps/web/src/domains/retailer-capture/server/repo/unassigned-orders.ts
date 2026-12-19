import type {
  BrowserCommandObservation,
  PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, isNull, inArray, sql, asc } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase } from "~/server/db/schema";

import { observedParcelOrders } from "../policy/order-finding";

// Review hints only. Never use these rows to authorize a Purchase read or write.
export async function unassignedOrders(
  db: Database,
  target: PurchaseRepairRunInput,
  pages: readonly BrowserCommandObservation[],
) {
  if (target.targetKind !== "vendor_account" || !target.reconciliation)
    return [];
  const keys = observedParcelOrders(pages, target.reconciliation).map(
    (order) => order.key,
  );
  if (!keys.length) return [];
  const key = sql<string>`upper(regexp_replace(trim(${purchase.orderId}), '^#[[:space:]]*', ''))`;
  const rows = await repositoryQueries(db)
    .select({ orderId: key, shortcode: purchase.shortcode })
    .from(purchase)
    .where(
      and(
        eq(purchase.vendorId, parseEntityId("vendor", target.vendorId)),
        isNull(purchase.vendorAccountId),
        isNull(purchase.purchaserOverrideId),
        eq(purchase.lifecycleDisposition, "active"),
        notDeleted(purchase),
        inArray(key, keys),
      ),
    )
    .orderBy(asc(purchase.shortcode));
  return rows.map((row) => ({
    orderId: row.orderId,
    purchaseShortcode: parseShortcodeFor("purchase", row.shortcode),
  }));
}
