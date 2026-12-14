import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  financialTransactionAllocation,
  sourceOrderObservation,
} from "~/server/db/schema";
import { vendorOrderIdsSql } from "~/server/domains/purchase-money/repo/order-identity";
import { loadSiblingVendorIds } from "~/server/domains/purchase-money/repo/sibling-vendors";
import { vendorNameResolution } from "~/server/domains/vendor/policy/vendor-identity";
import {
  financialAccount,
  financialTransaction,
  purchase,
} from "~/server/generated/entity-table-definitions.gen";
import { vendor } from "~/server/generated/identity-storage-tables.gen";

import type { CaptureMember } from "../repo/grants";
import { memberOwnsPurchase } from "../repo/purchase-scope";

const DATE_WINDOW_DAYS = 5;
/** More same-amount charges than this in the window is never one match. */
const MAX_CHARGE_CANDIDATES = 20;

/**
 * Whether an independent existing record vouches for an extracted order,
 * belonging to this member at this vendor (or its sibling retailer):
 *
 * - an order Email the member's mail import already observed for the same
 *   order number; or
 * - exactly one of the member's live spending charges (`purchase` kind, a
 *   positive outflow, posted or pending) for exactly the total within a few
 *   days of the order date, whose merchant names this vendor or which is
 *   already allocated to the member's Purchase at it.
 *
 * A refund, transfer or credit of the same amount, another member's charge,
 * an unrelated merchant, or two charges that could each be the one is not
 * corroboration: the order waits for review.
 */
export async function ledgerCorroborates(
  db: Database,
  member: CaptureMember,
  input: {
    vendorId: string;
    orderId: string | null;
    orderedAt: string | null;
    total: number;
  },
): Promise<boolean> {
  const q = repositoryQueries(db);
  const vendorIds = [
    parseEntityId("vendor", input.vendorId),
    ...(await loadSiblingVendorIds(db, input.vendorId)),
  ];
  if (input.orderId) {
    const [mail] = await q
      .select({ id: sourceOrderObservation.id })
      .from(sourceOrderObservation)
      .innerJoin(
        email,
        and(eq(email.id, sourceOrderObservation.emailId), notDeleted(email)),
      )
      .where(
        and(
          eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
          inArray(sourceOrderObservation.vendorId, vendorIds),
          // The order number as the mail printed it, compared normalized.
          sql`position('/order/' in ${sourceOrderObservation.orderKey}) > 0`,
          vendorOrderIdsSql(
            sql`substring(${sourceOrderObservation.orderKey} from position('/order/' in ${sourceOrderObservation.orderKey}) + 7)`,
            [input.orderId],
          ),
        ),
      )
      .limit(1);
    if (mail) return true;
  }
  if (!input.orderedAt || !Number.isFinite(input.total) || input.total <= 0)
    return false;
  const day = new Date(`${input.orderedAt}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return false;
  const shift = (days: number) =>
    new Date(day.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  const charges = await q
    .select({
      id: financialTransaction.id,
      merchant: financialTransaction.merchant,
      rawDescription: financialTransaction.rawDescription,
    })
    .from(financialTransaction)
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .where(
      and(
        isNull(financialTransaction.deletedAt),
        isNull(financialAccount.deletedAt),
        eq(financialAccount.ledgerPartyId, member.ledgerPartyId),
        // A spending outflow is a positive `purchase` amount; a refund,
        // transfer or credit of the same magnitude never vouches for it.
        eq(financialTransaction.kind, "purchase"),
        eq(financialTransaction.amount, BigInt(Math.round(input.total * 100))),
        inArray(financialTransaction.status, ["posted", "pending"]),
        sql`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate}) BETWEEN ${shift(-DATE_WINDOW_DAYS)}::date AND ${shift(DATE_WINDOW_DAYS)}::date`,
      ),
    )
    .limit(MAX_CHARGE_CANDIDATES + 1);
  if (!charges.length || charges.length > MAX_CHARGE_CANDIDATES) return false;
  const [allocated, vendors] = await Promise.all([
    q
      .selectDistinct({
        transactionId: financialTransactionAllocation.transactionId,
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        purchase,
        eq(purchase.id, financialTransactionAllocation.purchaseId),
      )
      .where(
        and(
          inArray(
            financialTransactionAllocation.transactionId,
            charges.map((charge) => charge.id),
          ),
          notDeleted(financialTransactionAllocation),
          isNull(purchase.deletedAt),
          inArray(purchase.vendorId, vendorIds),
          memberOwnsPurchase(member),
        ),
      ),
    q.select().from(vendor).where(isNull(vendor.deletedAt)),
  ]);
  const allocatedHere = new Set(allocated.map((row) => row.transactionId));
  const vendorIdSet = new Set<string>(vendorIds);
  const namesVendor = (label: string | null) => {
    if (!label?.trim()) return false;
    const resolution = vendorNameResolution(vendors, label, new Set());
    return resolution.kind === "match" && vendorIdSet.has(resolution.row.id);
  };
  const matches = charges.filter(
    (charge) =>
      allocatedHere.has(charge.id) ||
      namesVendor(charge.merchant) ||
      namesVendor(charge.rawDescription),
  );
  return matches.length === 1;
}
