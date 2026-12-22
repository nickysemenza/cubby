import type {
  BrowserCommandObservation,
  AccountReconciliationRequest,
  BrowserRepairProposalPayload,
  PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  type VendorId,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { browserOrderKey } from "@cubby/schemas/values/browser-order";
import {
  and,
  desc,
  isNotNull,
  eq,
  isNull,
  inArray,
  sql,
  asc,
} from "drizzle-orm";

import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import { loadPurchaseFinancialAggregates } from "~/domains/purchase/server/repo/purchase-financial-aggregates";
import { quotesParcelNumber } from "~/domains/shipment/server/policy/parcel-quote";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, shipment, expense } from "~/server/db/schema";

import {
  BOOKING_DAYS,
  bookingMatches,
  observedParcelOrders,
  reviewOrderProposal,
} from "../policy/order-finding";
import type { CaptureMember } from "./grants";
import {
  memberOwnsPurchase,
  purchaseWindow,
  purchaseOrderKey,
} from "./purchase-scope";

type Orders = ReturnType<typeof observedParcelOrders>;

// Review hints only. Never use these rows to authorize a Purchase read or write.
export async function unassignedOrders(
  db: Database,
  target: PurchaseRepairRunInput,
  orders: Orders,
) {
  if (target.targetKind !== "vendor_account") return [];
  if (!orders.length) return [];
  // The caller joins these rows to the page by the key the page gave.
  const pageKeys = new Map(
    orders.map(({ key }) => [normalizeOrderKey(key), key]),
  );
  const rows = await repositoryQueries(db)
    .select({ orderId: purchaseOrderKey, shortcode: purchase.shortcode })
    .from(purchase)
    .where(
      and(
        eq(purchase.vendorId, parseEntityId("vendor", target.vendorId)),
        isNull(purchase.vendorAccountId),
        isNull(purchase.purchaserOverrideId),
        eq(purchase.lifecycleDisposition, "active"),
        notDeleted(purchase),
        vendorOrderIdsSql(purchase.orderId, [...pageKeys.keys()]),
      ),
    )
    .orderBy(asc(purchase.shortcode));
  return rows.map((row) => ({
    orderId: pageKeys.get(row.orderId) ?? row.orderId,
    purchaseShortcode: parseShortcodeFor("purchase", row.shortcode),
  }));
}

// A booking can predate its receipt. Keep these leads separate from
// account membership, progress, order identity and authorized repair targets.
export async function unassignedBookings(
  db: Database,
  member: CaptureMember,
  vendorId: VendorId,
  window: AccountReconciliationRequest | undefined,
  orders: Orders,
  focus?: readonly string[],
) {
  // Match the default retailer preview window independently per order.
  // A focused investigation has no account-wide reconciliation window.
  const keys = new Set(focus?.map(browserOrderKey));
  const selected = focus
    ? orders.filter((order) => keys.has(order.key))
    : orders;
  const candidates =
    focus && selected.flatMap(({ booking }) => (booking ? [booking] : []));
  if (candidates && !candidates.length) return [];
  const rows = await repositoryQueries(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      date: purchase.date,
      // A single recorded expense can flag a duplicate even when the buyer
      // has no visible tender. It says nothing about who paid.
      expenseMinor: sql<string | null>`case when count(${expense.id}) = 1
        and coalesce(${purchase.sourceCurrency}, 'USD') = 'USD'
        then max(${expense.cost}) filter (where ${expense.lineKind} = ${expenseLineKindSchema.enum.principal}
          and ${expense.future} is false) end`,
    })
    .from(purchase)
    .leftJoin(
      expense,
      and(eq(expense.purchaseId, purchase.id), notDeleted(expense)),
    )
    .where(
      and(
        eq(purchase.vendorId, vendorId),
        memberOwnsPurchase(member),
        isNull(purchase.vendorAccountId),
        isNull(purchase.orderId),
        isNotNull(purchase.date),
        eq(purchase.lifecycleDisposition, "active"),
        window && purchaseWindow(window),
        candidates &&
          sql`EXISTS (
          SELECT FROM unnest(${textArrayParam(candidates.map((c) => c.date))}::date[]) AS receipt(day)
          WHERE abs(${purchase.date} - receipt.day) <= ${BOOKING_DAYS}
        )`,
        notDeleted(purchase),
      ),
    )
    .groupBy(purchase.id)
    .orderBy(desc(purchase.date), asc(purchase.shortcode));
  if (!rows.length) return [];
  const ids = rows.map((row) => row.id);
  const [amounts, parcels] = await Promise.all([
    loadPurchaseFinancialAggregates(db, ids, {
      tenderOwner: member.ledgerPartyId,
    }),
    repositoryQueries(db)
      .select({
        purchaseId: shipment.purchaseId,
        number: shipment.trackingNumber,
        extra: shipment.extraTrackingNumbers,
      })
      .from(shipment)
      .where(
        and(
          inArray(shipment.purchaseId, ids),
          eq(shipment.purpose, "incoming"),
          notDeleted(shipment),
        ),
      ),
  ]);
  const matches = new Map<string, Set<string>>();
  if (selected.length && parcels.length) {
    for (const parcel of parcels) {
      if (!parcel.purchaseId) continue;
      const numbers = [
        parcel.number,
        ...parcel.extra.map((item) => item.trackingNumber),
      ];
      for (const order of selected) {
        if (!numbers.some((n) => n && quotesParcelNumber(order.text, n, n)))
          continue;
        const keys = matches.get(parcel.purchaseId) ?? new Set<string>();
        keys.add(order.key);
        matches.set(parcel.purchaseId, keys);
      }
    }
  }
  return rows.flatMap((row) => {
    const amount = amounts.get(row.id);
    const posted =
      amount && !amount.brokenAllocation && amount.postedTransactionCount
        ? amount.verifiedPostedTotal
        : undefined;
    const expenseUsd = Number(row.expenseMinor) / 100;
    const lead =
      posted && posted > 0
        ? { postedUsd: posted }
        : expenseUsd > 0
          ? { expenseUsd }
          : null;
    const date = row.date;
    if (!date || !lead) return [];
    if (
      candidates &&
      !candidates.some((booking) =>
        bookingMatches(booking, date, lead.postedUsd ?? lead.expenseUsd),
      )
    )
      return [];
    return [
      {
        purchaseShortcode: parseShortcodeFor("purchase", row.shortcode),
        purchaseDate: String(row.date),
        ...lead,
        ...(matches.has(row.id) && {
          parcelOrderIds: [...matches.get(row.id)!].sort(),
        }),
      },
    ];
  });
}

export async function checkImportOffers(
  db: Database,
  member: CaptureMember,
  target: PurchaseRepairRunInput,
  proposal: BrowserRepairProposalPayload,
  pages: readonly BrowserCommandObservation[],
) {
  if (!proposal.findings.some((f) => f.missingOrder)) return proposal;
  if (target.targetKind !== "vendor_account")
    return reviewOrderProposal(proposal, pages);
  const observed = observedParcelOrders(pages, target.reconciliation);
  const [orders, leads] = await Promise.all([
    unassignedOrders(db, target, observed),
    unassignedBookings(
      db,
      member,
      parseEntityId("vendor", target.vendorId),
      target.reconciliation,
      observed,
    ),
  ]);
  const nearby = observed.flatMap(({ key, booking }) =>
    leads
      .filter((lead) =>
        bookingMatches(
          booking,
          lead.purchaseDate,
          lead.postedUsd ?? lead.expenseUsd,
        ),
      )
      .map((lead) => ({
        orderId: key,
        purchaseShortcode: lead.purchaseShortcode,
        nearbyBooking: true,
      })),
  );
  return reviewOrderProposal(
    proposal,
    pages,
    [...orders, ...nearby],
    leads.flatMap((l) => l.parcelOrderIds ?? []),
  );
}
