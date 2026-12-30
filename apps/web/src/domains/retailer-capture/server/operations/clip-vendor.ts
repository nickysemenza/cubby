import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { vendorNameResolution } from "~/domains/vendor/server/policy/vendor-identity";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  financialTransactionAllocation,
  sourceOrderObservation,
} from "~/server/db/schema";
import {
  financialAccount,
  financialTransaction,
  ledgerParty,
  purchase,
} from "~/server/generated/entity-table-definitions.gen";
import { vendor } from "~/server/generated/identity-storage-tables.gen";

import type { CaptureMember } from "../repo/grants";
import { memberOwnsPurchase } from "../repo/purchase-scope";

const DATE_WINDOW_DAYS = 5;
/** An order Email dated further than this from the receipt contradicts it. */
const MAIL_DATE_WINDOW_DAYS = 2;
/** Order Emails read for one order number; more is never corroboration. */
const MAX_MAIL_CANDIDATES = 10;
/** More same-amount charges than this in the window is never one match. */
const MAX_CHARGE_CANDIDATES = 20;

/** Whether an order Email's printed date and total agree with the clip. */
function mailAgrees(
  candidate: { orderedAt?: unknown; printedGrandTotal?: unknown } | null,
  input: { orderedAt: string | null; total: number },
): boolean | null {
  const total =
    typeof candidate?.printedGrandTotal === "number" &&
    Number.isFinite(candidate.printedGrandTotal)
      ? candidate.printedGrandTotal
      : null;
  if (
    total !== null &&
    Math.round(total * 100) !== Math.round(input.total * 100)
  )
    return false;
  const day =
    typeof candidate?.orderedAt === "string"
      ? candidate.orderedAt.slice(0, 10)
      : null;
  if (day && input.orderedAt) {
    const apart = Math.abs(
      new Date(`${day}T00:00:00Z`).getTime() -
        new Date(`${input.orderedAt}T00:00:00Z`).getTime(),
    );
    if (!Number.isFinite(apart) || apart > MAIL_DATE_WINDOW_DAYS * 86_400_000)
      return false;
  }
  return total !== null || (day && input.orderedAt) ? true : null;
}

/**
 * What the member's order Emails for one order number say about a clip, read
 * at most `MAX_MAIL_CANDIDATES + 1` of them: null when there are none; false
 * when there are more than can all be checked or any prints a conflicting total or date; true when at least one
 * corroborates the clip and none contradict it; null without usable evidence.
 */
export function mailVerdict(
  rows: readonly { extraction: unknown }[],
  input: { orderedAt: string | null; total: number },
): boolean | null {
  if (!rows.length) return null;
  if (rows.length > MAX_MAIL_CANDIDATES) return false;
  const verdicts = rows.map((row) =>
    mailAgrees(
      (row.extraction as { candidate?: Record<string, unknown> } | null)
        ?.candidate ?? null,
      input,
    ),
  );
  if (verdicts.includes(false)) return false;
  return verdicts.includes(true) ? true : null;
}

/**
 * Whether an independent existing record vouches for an extracted order,
 * belonging to this member at this vendor (or its sibling retailer):
 *
 * - an order Email the member's mail import already observed for the same
 *   order number, none of which prints a different total or a date days
 *   away from the clipped receipt; or
 * - exactly one of the member's live spending charges (`purchase` kind, a
 *   positive outflow, posted or pending) for exactly the total within a few
 *   days of the order date, not committed to any other Purchase or order,
 *   whose merchant names this vendor or which is already allocated to the
 *   member's Purchase of this same order.
 *
 * A refund, transfer or credit of the same amount, another member's charge,
 * a charge already allocated to a different Purchase, an unrelated merchant,
 * a contradicting Email, or two charges that could each be the one is not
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
    printedCards: string[];
  },
): Promise<boolean> {
  const q = repositoryQueries(db);
  const vendorIds = [
    parseEntityId("vendor", input.vendorId),
    ...(await loadSiblingVendorIds(db, input.vendorId)),
  ];
  if (input.orderId) {
    const mail = await q
      .select({ extraction: sourceOrderObservation.extraction })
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
      .orderBy(asc(sourceOrderObservation.id))
      // One more than is read: more Emails for one order than can all be
      // checked is never proof that none contradicts the receipt.
      .limit(MAX_MAIL_CANDIDATES + 1);
    const verdict = mailVerdict(mail, input);
    if (verdict !== null) return verdict;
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
      cards: financialAccount.cardNumbers,
      day: financialTransaction.transactionDate,
      posted: financialTransaction.postedDate,
      merchant: financialTransaction.merchant,
      rawDescription: financialTransaction.rawDescription,
    })
    .from(financialTransaction)
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .leftJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, financialAccount.ledgerPartyId),
        isNull(ledgerParty.deletedAt),
      ),
    )
    .where(
      and(
        isNull(financialTransaction.deletedAt),
        isNull(financialAccount.deletedAt),
        // The member's own accounts plus explicitly shared household accounts
        // corroborate; unassigned accounts and another member's personal
        // account never vouch.
        or(
          eq(financialAccount.ledgerPartyId, member.ledgerPartyId),
          eq(ledgerParty.kind, "household"),
        ),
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
  const [allocations, vendors] = await Promise.all([
    q
      .select({
        transactionId: financialTransactionAllocation.transactionId,
        vendorId: purchase.vendorId,
        orderId: purchase.orderId,
        owned: sql<boolean>`${memberOwnsPurchase(member)}`,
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
        ),
      ),
    q.select().from(vendor).where(isNull(vendor.deletedAt)),
  ]);
  const vendorIdSet = new Set<string>(vendorIds);
  const orderKey = input.orderId ? normalizeOrderKey(input.orderId) : "";
  // A charge already allocated is committed: it vouches only for the
  // member's own Purchase of this very order, never for a new one.
  const thisOrder = (row: (typeof allocations)[number]) =>
    !!row.owned &&
    vendorIdSet.has(row.vendorId) &&
    orderKey !== "" &&
    !!row.orderId &&
    normalizeOrderKey(row.orderId) === orderKey;
  const allocationsOf = new Map<string, (typeof allocations)[number][]>();
  for (const row of allocations) {
    const bucket = allocationsOf.get(row.transactionId);
    if (bucket) bucket.push(row);
    else allocationsOf.set(row.transactionId, [row]);
  }
  const namesVendor = (label: string | null) => {
    if (!label?.trim()) return false;
    const resolution = vendorNameResolution(vendors, label, new Set());
    return resolution.kind === "match" && vendorIdSet.has(resolution.row.id);
  };
  const matches = charges.filter((charge) => {
    const committed = allocationsOf.get(charge.id) ?? [];
    if (committed.length) return committed.every(thisOrder);
    return namesVendor(charge.merchant) || namesVendor(charge.rawDescription);
  });
  const [only] = matches;
  if (!only || matches.length !== 1) return false;
  if (allocationsOf.has(only.id)) return true;
  // Even if settlement leaves the charge unallocated, it must be evidence
  // for the card actually printed on this order.
  const known = cardLastFoursOn(only.cards, only.day ?? only.posted);
  return input.printedCards.every((ending) => known.includes(ending));
}
