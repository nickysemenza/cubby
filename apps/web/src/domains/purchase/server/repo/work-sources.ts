import { itemizationExpectation } from "@cubby/schemas/purchase-evidence-policy";
import { and, or, sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { purchase, vendor } from "~/server/db/schema";
import { liveWaiver } from "~/server/generic/data-quality/repo/sql";
import { recordWorkSource } from "~/server/generic/work-queue/repo/record-source";
import { recordScope } from "~/server/generic/work-queue/repo/work-declarations";

import {
  purchaseItemizationExpectationSql,
  purchaseListsItemsSql,
} from "./purchase-evidence-policy";
import {
  workPurchaseSourceOwners,
  workAcceptedOrderOwnersFor,
} from "./work-owners";

/** A live Purchase that needs its items listed and lists none, or lists them
 * as `unless` allows. Work and repair admission read the same rule. */
export const purchaseMissesItems = (unless?: SQL) =>
  and(
    notDeleted(purchase),
    sql`NOT ${liveWaiver("purchase", "purchase_itemization", purchase)}`,
    sql`${purchase.lifecycleDisposition} IS DISTINCT FROM ${"cancelled"}`,
    sql`${purchaseItemizationExpectationSql("Purchase")} = ${itemizationExpectation.enum.required}`,
    or(sql`NOT ${purchaseListsItemsSql("Purchase")}`, unless),
  );

export const purchaseMissingItemsWorkSource = recordWorkSource({
  id: "purchase-missing-items",
  entity: "purchase",
  family: "research",
  executor: "human",
  inputLabel: "Purchases missing required item details",
  reason: "Review the retained order or add an itemized receipt.",
  read: (scope) => {
    const eligible = and(
      purchaseMissesItems(),
      recordScope(scope, sql`${purchase.shortcode}`),
    );
    const targets = {
      name: "work_missing_items_purchases",
      sql: sql`SELECT ${purchase.id} FROM ${purchase} WHERE ${eligible}`,
    };
    const targetTable = sql.identifier(targets.name);
    const own = workAcceptedOrderOwnersFor(
      sql`SELECT id FROM ${targetTable}`,
      "work_missing_items_owners",
    );
    return {
      from: sql`${targetTable}
        JOIN ${purchase} ON ${purchase.id} = ${targetTable}.id
        JOIN ${vendor} ON ${vendor.id} = ${purchase.vendorId} AND ${notDeleted(vendor)}`,
      eligible: undefined,
      ctes: [targets, own],
      columns: {
        id: sql`${purchase.shortcode}`,
        name: sql`coalesce(${purchase.displayLabel}, ${vendor.name})`,
        date: sql`${purchase.date}`,
        owners: workPurchaseSourceOwners(sql`${purchase.id}`, own.name),
      },
    };
  },
});
