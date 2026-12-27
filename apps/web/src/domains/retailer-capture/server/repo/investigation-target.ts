import {
  investigationAnchor,
  type PurchaseInvestigation,
} from "@cubby/schemas/browser-repair";
import {
  type PurchaseId,
  type PurchaseShortcode,
  type VendorId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";

import { resolveShipmentPurchaseFromSources } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { purchaseProductShortcodeWhere } from "~/domains/purchase/server/repo/purchase-products";
import { liveSettlementAllocationWhere } from "~/domains/purchase/server/repo/settlement-predicates";
import {
  shopPrintedOrderNumber,
  verifyShopOrderEvidence,
} from "~/domains/shop/server/policy/order";
import { shopOrderShipments } from "~/domains/shop/server/repo/shop-order-read";
import { distinctWebsiteDomain } from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  shipment,
  shopOrder,
  vendor,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import type { CaptureMember } from "./grants";
import { ownedByReceipt } from "./purchase-scope";

async function readPurchaseCandidates(
  db: Database,
  member: CaptureMember,
  target: PurchaseInvestigation["target"],
  purchaseIds: PurchaseId[],
) {
  const householdLead = target.entity === "purchase";
  const ownership = ownedByReceipt(member);
  const scope = householdLead
    ? eq(purchase.shortcode, target.id)
    : target.entity === "product"
      ? and(
          eq(purchase.shortcode, target.purchaseId),
          purchaseProductShortcodeWhere(target.id),
        )
      : purchaseIds.length
        ? inArray(purchase.id, purchaseIds)
        : undefined;
  if (!scope) return [];
  return repositoryQueries(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      orderId: purchase.orderId,
      vendorId: purchase.vendorId,
      date: purchase.date,
      owned: householdLead
        ? sql<boolean>`${ownership} IS TRUE`
        : sql<boolean>`true`,
    })
    .from(purchase)
    .where(
      and(scope, notDeleted(purchase), householdLead ? undefined : ownership),
    );
}

export async function readInvestigationTarget(
  db: Database,
  member: CaptureMember,
  target: PurchaseInvestigation["target"],
  /** Null pins an unlinked start. Undefined permits a newly discovered link. */
  expectedPurchase?: PurchaseShortcode | null,
) {
  const q = repositoryQueries(db);
  const unavailable = () =>
    createAppError(
      "RUN_CONTROL_REFUSED",
      "This investigation target is unavailable to the initiating member.",
    );
  const anchors: z.output<typeof investigationAnchor>[] = [];
  const add = (anchor: unknown) => {
    const value = investigationAnchor.safeParse(anchor).data;
    if (
      value &&
      !anchors.some((other) => JSON.stringify(other) === JSON.stringify(value))
    )
      anchors.push(value);
  };
  let purchaseIds: PurchaseId[] = [];
  let vendorId: VendorId | null = null;
  let shopSenderDomain: string | null = null;
  let sourceRevision: { id: string; updatedAt: Date } | undefined;

  switch (target.entity) {
    case "shipment": {
      const [row] = await q
        .select({
          id: shipment.id,
          updatedAt: shipment.updatedAt,
          purchaseId: shipment.purchaseId,
          order: shipment.orderId,
          vendorId: shipment.resolvedSellerVendorId,
          tracking: shipment.trackingNumber,
          extra: shipment.extraTrackingNumbers,
        })
        .from(shipment)
        .where(and(eq(shipment.shortcode, target.id), notDeleted(shipment)));
      if (!row) throw unavailable();
      sourceRevision = { id: row.id, updatedAt: row.updatedAt };
      const proven = row.purchaseId
        ? null
        : await resolveShipmentPurchaseFromSources(db, row.id);
      const purchaseId = row.purchaseId ?? proven?.purchaseId;
      if (purchaseId) purchaseIds = [purchaseId];
      vendorId = row.vendorId;
      add({ kind: "order", value: proven?.orderId ?? row.order });
      for (const value of [
        row.tracking,
        ...row.extra.map((entry) => entry.trackingNumber),
      ])
        add({ kind: "tracking", value });
      break;
    }
    case "shopOrder": {
      const [row] = await q
        .select()
        .from(shopOrder)
        .where(and(eq(shopOrder.shortcode, target.id), notDeleted(shopOrder)));
      if (!row) throw unavailable();
      sourceRevision = { id: row.id, updatedAt: row.updatedAt };
      if (row.linkedPurchaseId) purchaseIds = [row.linkedPurchaseId];
      vendorId = row.vendorId;
      const verified =
        !row.linkedPurchaseId && row.ledgerPartyId === member.ledgerPartyId
          ? await verifyShopOrderEvidence(row)
          : null;
      // Shared lookup can use the verified sender site before a Vendor exists.
      if (verified && !vendorId && row.sellerDomain)
        shopSenderDomain = distinctWebsiteDomain(`https://${row.sellerDomain}`);
      add({
        kind: "order",
        value:
          verified?.orderNumber ??
          shopPrintedOrderNumber({ label: row.displayName }),
      });
      for (const parcel of await shopOrderShipments(db, [row.id]))
        add({ kind: "tracking", value: parcel.trackingNumber });
      break;
    }
    case "financialTransaction": {
      const [row] = await q
        .select({
          id: financialTransaction.id,
          updatedAt: financialTransaction.updatedAt,
          merchant: financialTransaction.merchant,
          date: sql<
            string | null
          >`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})::text`,
          vendorId: financialTransaction.merchantVendorId,
        })
        .from(financialTransaction)
        .innerJoin(
          financialAccount,
          eq(financialAccount.id, financialTransaction.accountId),
        )
        .where(
          and(
            eq(financialTransaction.shortcode, target.id),
            notDeleted(financialTransaction),
            eq(financialAccount.ledgerPartyId, member.ledgerPartyId),
            notDeleted(financialAccount),
          ),
        );
      if (!row) throw unavailable();
      sourceRevision = { id: row.id, updatedAt: row.updatedAt };
      const allocations = await q
        .select({ id: financialTransactionAllocation.purchaseId })
        .from(financialTransactionAllocation)
        .innerJoin(
          financialTransaction,
          eq(
            financialTransaction.id,
            financialTransactionAllocation.transactionId,
          ),
        )
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, row.id),
            liveSettlementAllocationWhere,
          ),
        );
      purchaseIds = allocations.map(({ id }) => id);
      vendorId = row.vendorId;
      add({ kind: "merchant", value: row.merchant, date: row.date });
      break;
    }
    case "expense": {
      const [row] = await q
        .select({ id: expense.purchaseId })
        .from(expense)
        .where(and(eq(expense.shortcode, target.id), notDeleted(expense)));
      if (!row?.id) throw unavailable();
      purchaseIds = [row.id];
      break;
    }
    case "purchase":
    case "product":
      break;
  }

  const candidates = await readPurchaseCandidates(
    db,
    member,
    target,
    purchaseIds,
  );
  if (target.entity === "purchase" || target.entity === "product") {
    const [row] = candidates;
    if (!row) throw unavailable();
    purchaseIds = [row.id];
    vendorId = row.vendorId;
    add({ kind: "order", value: row.orderId });
  }
  // A household source may provide a lead. It does not confer another member's Purchase authority.
  const purchases = candidates.filter(({ owned }) => owned);
  if (target.entity === "expense" && !purchases.length) throw unavailable();
  // Multiple live allocations are ambiguous even when they name the same Purchase.
  const only = purchaseIds.length === 1 ? purchases[0] : undefined;
  const linkedPurchase = only && parseShortcodeFor("purchase", only.shortcode);
  if (
    expectedPurchase !== undefined &&
    expectedPurchase !== (linkedPurchase ?? null)
  )
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "The linked Purchase changed. Start a fresh investigation.",
    );
  for (const row of purchases) add({ kind: "order", value: row.orderId });
  if (purchases.length) {
    const shipments = await q
      .select({ tracking: shipment.trackingNumber })
      .from(shipment)
      .where(
        and(
          inArray(
            shipment.purchaseId,
            purchases.map(({ id }) => id),
          ),
          notDeleted(shipment),
        ),
      )
      .limit(24);
    for (const { tracking } of shipments)
      add({ kind: "tracking", value: tracking });
  }
  vendorId = only?.vendorId ?? vendorId;
  const [seller] = vendorId
    ? await q
        .select({ website: vendor.website, name: vendor.name })
        .from(vendor)
        .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
    : [];
  if (!anchors.length && only)
    add({ kind: "merchant", value: seller?.name, date: only.date });
  return {
    vendorId,
    senderDomain:
      distinctWebsiteDomain(seller?.website ?? null) ?? shopSenderDomain,
    sourceRevision,
    purchaseCount: new Set(purchaseIds).size,
    purchase: linkedPurchase,
    purchases: purchases.map(({ shortcode }) =>
      parseShortcodeFor("purchase", shortcode),
    ),
    anchors,
  };
}
