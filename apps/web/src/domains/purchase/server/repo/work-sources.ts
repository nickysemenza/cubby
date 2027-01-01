import { itemizationExpectation } from "@cubby/schemas/purchase-evidence-policy";
import { and, or, sql, type SQL } from "drizzle-orm";

import { unattendedSwitchHint } from "~/domains/retailer-capture/server/repo/itemization-switch";
import { waitingForChrome } from "~/domains/retailer-capture/server/repo/repair-retry";
import { stoppedAccounts } from "~/domains/retailer-capture/server/repo/store-stops";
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

const LIST_ITEMS = "Review the retained order or add an itemized receipt.";
/** Cubby would read this order itself, had its store not asked to sign in. */
const needsSignIn = sql`EXISTS (
  SELECT 1 FROM work_stopped_accounts stopped
  WHERE ${unattendedSwitchHint(sql`stopped."ledgerPartyId"`)} AND (stopped.id = ${purchase.vendorAccountId}
    OR (${purchase.vendorAccountId} IS NULL AND stopped."vendorId" = ${purchase.vendorId}
      AND stopped."ledgerPartyId" = ${purchase.purchaserOverrideId})))`;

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
  outcomeCheck: "purchase_itemization",
  entity: "purchase",
  family: "research",
  executor: "human",
  inputLabel: "Purchases missing required item details",
  reason: LIST_ITEMS,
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
        JOIN ${vendor} ON ${vendor.id} = ${purchase.vendorId} AND ${notDeleted(vendor)}
        LEFT JOIN work_waiting_chrome waiting ON waiting.id = ${purchase.id}`,
      eligible: undefined,
      ctes: [
        targets,
        own,
        {
          name: "work_stopped_accounts",
          sql: sql`SELECT * FROM ${stoppedAccounts()} stopped`,
        },
        {
          name: "work_waiting_chrome",
          sql: sql`SELECT * FROM ${waitingForChrome} waiting`,
        },
      ],
      columns: {
        reason: sql`CASE WHEN ${needsSignIn}
          THEN 'Needs sign-in. This store asked Cubby to sign in, so Cubby stopped reading its orders. Sign in there in Chrome, then choose Reconcile now on one of its purchases. '
          ELSE coalesce(waiting.reason, '') END || ${LIST_ITEMS}`,
        id: sql`${purchase.shortcode}`,
        name: sql`coalesce(${purchase.displayLabel}, ${vendor.name})`,
        date: sql`${purchase.date}`,
        owners: workPurchaseSourceOwners(sql`${purchase.id}`, own.name),
      },
    };
  },
});
