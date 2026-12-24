import type { EmailPurchaseDecisionValue } from "@cubby/schemas/email-fields";
import { mailEvent } from "@cubby/schemas/mailbox-research";
import { sql, type SQL } from "drizzle-orm";

import { emailLinkDecisionsForPurchasesSql } from "~/domains/email/server/repo/email-decision-sql";
import { acceptedOrdersBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { notDeleted } from "~/server/db/helpers/predicates";

/**
 * A Purchase waiting for its order details: no live Expense, no accepted
 * import source, and a linked confirmation, shipping or delivery Email. A notice
 * creates it empty; the order's confirmation later itemizes the same Purchase.
 * It holds no money, so spending, settlement and data quality treat it as an
 * expected state rather than a gap.
 */
export const awaitingOrderDetailsSql = (purchaseId: SQL): SQL<boolean> =>
  sql<boolean>`(NOT EXISTS (
    SELECT 1 FROM "Expense" aod_expense
    WHERE aod_expense."purchaseId" = ${purchaseId} AND ${notDeleted("aod_expense")}
  ) AND NOT EXISTS (
    SELECT 1 FROM ${acceptedOrdersBoundToSql((id) => sql`${id} = ${purchaseId}`)} aod_order
  ) AND EXISTS (
    SELECT 1 FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT ${purchaseId} AS id`)} aod_link
    JOIN "OrderMailEvent" aod_event ON aod_event.id = aod_link."eventId"
    WHERE aod_link."purchaseId" = ${purchaseId} AND aod_link.active
      AND aod_link.decision = ${"linked" satisfies EmailPurchaseDecisionValue}
      AND aod_event.event IN (${mailEvent.enum.confirmation}, ${mailEvent.enum.shipped}, ${mailEvent.enum.delivered})
  ))`;
