import type {
  AccountReconciliationRequest,
  PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq, sql, type SQL } from "drizzle-orm";

import { purchaseMailPartiesSql } from "~/domains/email/server/repo/email-sql";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import {
  purchase,
  product,
  vendor,
  vendorAccount,
  run as runTable,
} from "~/server/db/schema";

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

/** Nothing on the Purchase says whose it is. */
export const isUnclaimed = sql`(${purchase.purchaserOverrideId} IS NULL AND ${purchase.vendorAccountId} IS NULL)`;

/** Of `(id, deletedAt)` Purchases, those whose linked mails all came to the
 * member's own mailboxes. */
export const mailedOnlyTo = (
  member: CaptureMember | { ledgerPartyId: SQL },
  purchases: SQL,
) => sql`SELECT mail."purchaseId" FROM (${purchaseMailPartiesSql(purchases)}) mail
  GROUP BY 1 HAVING array_agg(mail."ledgerPartyId") = ARRAY[${member.ledgerPartyId}]::uuid[]`;

/**
 * Whether a repair from a receipt may take this Purchase as the member's: also
 * when nothing says whose it is and every mail linked to it came to the
 * member's own mailboxes. Only the start, the reads, the write and the undo
 * of such a repair use this. The write checks whose card paid, others do not.
 */
export const ownedByReceipt = (
  member: CaptureMember | { ledgerPartyId: SQL },
): SQL => sql`(${memberOwnsPurchase(member)}
    OR (${isUnclaimed} AND EXISTS (${mailedOnlyTo(
      member,
      sql`SELECT ${outer(purchase.id)} AS id, ${outer(purchase.deletedAt)} AS "deletedAt"`,
    )})))`;

/** A Run on saved orders. Only such a Run reads their mails and Shop orders. */
export type OrderRepairInput = Exclude<
  PurchaseRepairRunInput,
  { targetKind: "product" | "saved_page" | "investigation" }
>;
export const isOrderRepair = (
  input: PurchaseRepairRunInput,
): input is OrderRepairInput =>
  input.targetKind !== "product" &&
  input.targetKind !== "saved_page" &&
  input.targetKind !== "investigation";

/** `normalizeOrderKey` of the Purchase; compare it only with keys from that. */
export const purchaseOrderKey = normalizedOrderIdSql(purchase.orderId);

export function purchaseWindow(request?: AccountReconciliationRequest) {
  return and(
    request?.from ? sql`${purchase.date} >= ${request.from}::date` : undefined,
    request?.to ? sql`${purchase.date} <= ${request.to}::date` : undefined,
  );
}

/**
 * The one Purchase this Run may change under that shortcode, or null. A
 * Vendor Account Run reaches each Purchase of that account in its window,
 * and only for a write that says so.
 */
export function targetPurchase(
  input: PurchaseRepairRunInput,
  purchaseShortcode: string,
  ofAccount: boolean,
): SQL | null {
  if (input.targetKind === "product" || input.targetKind === "investigation")
    return null;
  if (input.targetKind === "saved_page") {
    const own = input.targets.find(
      (target) => target.purchaseShortcode === purchaseShortcode,
    );
    return own
      ? eq(purchase.id, parseEntityId("purchase", own.purchaseId))
      : null;
  }
  if (input.targetKind === "vendor_account")
    return ofAccount
      ? and(
          eq(purchase.shortcode, purchaseShortcode),
          eq(
            purchase.vendorAccountId,
            parseEntityId("vendorAccount", input.vendorAccountId),
          ),
          eq(purchase.vendorId, parseEntityId("vendor", input.vendorId)),
          purchaseWindow(input.reconciliation),
        )!
      : null;
  return input.purchaseShortcode === purchaseShortcode
    ? eq(purchase.id, parseEntityId("purchase", input.purchaseId))
    : null;
}

// Run inputs describe the requested target. They cannot carry ownership
// forward after an account transfer, record retirement or purchaser change.
export function currentRepairTarget() {
  const input = outer(runTable.input);
  const ledgerPartyId = outer(runTable.ledgerPartyId);
  return sql<boolean>`CASE ${input}->>'targetKind'
   WHEN ${"vendor_account"} THEN EXISTS (
     SELECT FROM ${vendorAccount} JOIN ${vendor} ON ${vendor.id}=${vendorAccount.vendorId}
     WHERE ${vendorAccount.shortcode}=${input}->>'vendorAccountShortcode'
       AND ${vendorAccount.id}::text=${input}->>'vendorAccountId'
       AND ${vendor.id}::text=${input}->>'vendorId'
       AND ${vendorAccount.ledgerPartyId}=${ledgerPartyId}
       AND ${notDeleted("VendorAccount")} AND ${notDeleted("Vendor")})
   WHEN ${"product"} THEN EXISTS (
     SELECT FROM ${product} WHERE ${product.shortcode}=${input}->>'productShortcode'
       AND ${product.id}::text=${input}->>'productId' AND ${notDeleted("Product")})
   WHEN ${"investigation"} THEN ${outer(runTable.trigger)} = ${"manual"}
   WHEN ${"saved_page"} THEN EXISTS (
     SELECT FROM ${vendor} WHERE ${vendor.id}::text=${input}->>'vendorId' AND ${notDeleted("Vendor")})
     AND (${input}->>'vendorAccountId' IS NULL OR EXISTS (
       SELECT FROM ${vendorAccount} WHERE ${vendorAccount.id}::text=${input}->>'vendorAccountId'
         AND ${vendorAccount.vendorId}::text=${input}->>'vendorId'
         AND ${vendorAccount.ledgerPartyId}=${ledgerPartyId} AND ${notDeleted("VendorAccount")}))
   ELSE EXISTS (
     SELECT FROM ${purchase} WHERE ${purchase.shortcode}=${input}->>'purchaseShortcode'
       AND ${purchase.id}::text=${input}->>'purchaseId' AND ${notDeleted("Purchase")}
       AND ${ownedByReceipt({ ledgerPartyId })})
 END`;
}
