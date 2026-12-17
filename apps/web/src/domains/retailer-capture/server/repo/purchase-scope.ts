import type { AccountReconciliationRequest } from "@cubby/schemas/browser-repair";
import { and, sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { purchase } from "~/server/generated/entity-table-definitions.gen";

import type { CaptureMember } from "./grants";

/**
 * Whether a Purchase is this member's: its pinned purchaser is the member,
 * or nothing is pinned and its VendorAccount is one of the member's live
 * accounts. An unpinned Purchase with no account, or at another member's
 * account, is never the member's. Every Browser Companion read or write that
 * names a Purchase (context lookup, product history, the order-list check and
 * clip attachments) authorizes through this one predicate.
 */
export function memberOwnsPurchase(
  member: CaptureMember | { ledgerPartyId: SQL },
): SQL {
  return sql`(${purchase.purchaserOverrideId} = ${member.ledgerPartyId}
    OR (${purchase.purchaserOverrideId} IS NULL AND EXISTS (
      SELECT 1 FROM "VendorAccount" owner
      WHERE owner.id = ${purchase.vendorAccountId}
        AND owner."ledgerPartyId" = ${member.ledgerPartyId}
        AND ${notDeleted("owner")})))`;
}

export function purchaseWindow(request?: AccountReconciliationRequest) {
  return and(
    request?.from ? sql`${purchase.date} >= ${request.from}::date` : undefined,
    request?.to ? sql`${purchase.date} <= ${request.to}::date` : undefined,
  );
}
