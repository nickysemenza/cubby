import {
  investigationAnchor,
  type investigationClues,
  type PurchaseInvestigation,
} from "@cubby/schemas/browser-repair";
import {
  type LedgerPartyId,
  type PurchaseId,
  type PurchaseShortcode,
  type VendorId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { minorToMoney, moneyToMinor } from "@cubby/schemas/values/money";
import { and, asc, between, eq, exists, inArray, or, sql } from "drizzle-orm";
import type { z } from "zod";

import { resolveShipmentPurchaseFromSources } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { purchaseProductShortcodeWhere } from "~/domains/purchase/server/repo/purchase-products";
import { purchasePurchaserSql } from "~/domains/purchase/server/repo/purchase-purchaser";
import { liveSettlementAllocationWhere } from "~/domains/purchase/server/repo/settlement-predicates";
import { shopAmount } from "~/domains/shop/server/policy/amount";
import {
  shopOrderItemTitles,
  shopPrintedOrderNumber,
  verifyShopOrderEvidence,
} from "~/domains/shop/server/policy/order";
import { shopOrderShipments } from "~/domains/shop/server/repo/shop-order-read";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { distinctWebsiteDomain } from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  product,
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
  const ownership = ownedByReceipt(member);
  const scope =
    target.entity === "purchase"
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
      total: purchase.statedTotal,
      owned: sql<boolean>`${ownership} IS TRUE`,
      purchaserPartyId: sql<LedgerPartyId | null>`(SELECT lp.id FROM ${ledgerParty} lp
        WHERE lp.shortcode = ${purchasePurchaserSql} AND lp.kind = ${ledgerPartyKind.enum.member}
          AND lp."userId" IS NOT NULL AND ${notDeleted("lp")})`,
    })
    .from(purchase)
    .where(and(scope, notDeleted(purchase)));
}

const unavailable = () =>
  createAppError(
    "RUN_CONTROL_REFUSED",
    "This investigation target is unavailable to the initiating member.",
  );

async function readInvestigationSource(
  db: Database,
  member: CaptureMember,
  target: PurchaseInvestigation["target"],
  add: (anchor: unknown) => void,
) {
  const q = repositoryQueries(db);
  const clues: z.output<typeof investigationClues> = {
    items: [],
    readOnly: false,
  };
  let purchaseIds: PurchaseId[] = [];
  let vendorId: VendorId | null = null;
  let shopSenderDomain: string | null = null;
  let shopReceiptParty: LedgerPartyId | undefined;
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
          createdAt: shipment.createdAt,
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
      clues.date = householdLocalDate(row.createdAt);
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
      Object.assign(clues, {
        readOnly: row.ledgerPartyId !== member.ledgerPartyId,
        merchant: row.sellerName,
        date: row.placedAt && householdLocalDate(row.placedAt),
        amount: row.total === null ? null : shopAmount(row.total, row.currency),
        currency: row.currency,
        items: shopOrderItemTitles(row.rawPayload),
      });
      const verified = await verifyShopOrderEvidence(row);
      if (verified) shopReceiptParty = row.ledgerPartyId;
      // Shared lookup can use the verified sender site before a Vendor exists.
      if (row.sellerDomain) {
        const domain = distinctWebsiteDomain(`https://${row.sellerDomain}`);
        clues.senderDomain = domain;
        if (verified && !vendorId) shopSenderDomain = domain;
      }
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
          amount: financialTransaction.amount,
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
      Object.assign(clues, {
        merchant: row.merchant,
        date: row.date,
        amount: minorToMoney(row.amount),
        currency: "USD",
      });
      add({ kind: "merchant", value: row.merchant, date: row.date });
      break;
    }
    case "expense": {
      const [row] = await q
        .select({ id: expense.purchaseId, name: expense.name })
        .from(expense)
        .where(and(eq(expense.shortcode, target.id), notDeleted(expense)));
      if (!row?.id) throw unavailable();
      purchaseIds = [row.id];
      if (row.name) clues.items = [row.name];
      break;
    }
    case "product": {
      const [row] = await q
        .select({ name: product.name })
        .from(product)
        .where(and(eq(product.shortcode, target.id), notDeleted(product)));
      if (row?.name) clues.items = [row.name];
      break;
    }
    case "purchase":
      break;
  }

  return {
    clues,
    purchaseIds,
    vendorId,
    shopSenderDomain,
    shopReceiptParty,
    sourceRevision,
  };
}

function readHouseholdReceiptScope(
  target: PurchaseInvestigation["target"],
  source: Awaited<ReturnType<typeof readInvestigationSource>>,
  actorPartyId: LedgerPartyId,
  only: Awaited<ReturnType<typeof readPurchaseCandidates>>[number] | undefined,
  purchaseCount: number,
) {
  const receiptParty =
    target.entity === "shopOrder"
      ? source.shopReceiptParty
      : target.entity === "financialTransaction"
        ? null
        : only?.purchaserPartyId;
  return source.clues.readOnly &&
    receiptParty &&
    receiptParty !== actorPartyId &&
    (purchaseCount === 0 || only?.purchaserPartyId === receiptParty)
    ? {
        purchaserPartyId: receiptParty,
        purchase: only ? parseShortcodeFor("purchase", only.shortcode) : null,
      }
    : undefined;
}

export async function readInvestigationTarget(
  db: Database,
  member: CaptureMember,
  target: PurchaseInvestigation["target"],
  /** Null pins an unlinked start. Undefined permits a newly discovered link. */
  expectedPurchase?: PurchaseShortcode | null,
) {
  const q = repositoryQueries(db);
  const anchors: z.output<typeof investigationAnchor>[] = [];
  const add = (anchor: unknown) => {
    const value = investigationAnchor.safeParse(anchor).data;
    if (
      value &&
      !anchors.some((other) => JSON.stringify(other) === JSON.stringify(value))
    )
      anchors.push(value);
  };
  const source = await readInvestigationSource(db, member, target, add);
  const { clues, shopSenderDomain, sourceRevision } = source;
  let { purchaseIds, vendorId } = source;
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
  // Browser ownership remains private. Household evidence can authorize only a sealed receipt repair.
  const purchases = candidates.filter(({ owned }) => owned);
  if (target.entity === "expense" && !candidates.length) throw unavailable();
  if (candidates.some(({ owned }) => !owned)) clues.readOnly = true;
  // Multiple live allocations are ambiguous even when they name the same Purchase.
  const only = purchaseIds.length === 1 ? candidates[0] : undefined;
  const householdReceipt = readHouseholdReceiptScope(
    target,
    source,
    member.ledgerPartyId,
    only,
    purchaseIds.length,
  );
  const linkedPurchase =
    !clues.readOnly && only?.owned
      ? parseShortcodeFor("purchase", only.shortcode)
      : undefined;
  if (
    expectedPurchase !== undefined &&
    expectedPurchase !== (linkedPurchase ?? null)
  )
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "The linked Purchase changed. Start a fresh investigation.",
    );
  for (const row of candidates) add({ kind: "order", value: row.orderId });
  if (candidates.length) {
    const shipments = await q
      .select({ tracking: shipment.trackingNumber })
      .from(shipment)
      .where(
        and(
          inArray(
            shipment.purchaseId,
            candidates.map(({ id }) => id),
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
        .select({
          website: vendor.website,
          name: vendor.name,
          aliases: vendor.aliases,
        })
        .from(vendor)
        .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
    : [];
  if (!anchors.length && only)
    add({ kind: "merchant", value: seller?.name, date: only.date });
  if (seller) clues.merchant ??= seller.name;
  clues.senderDomain ??= distinctWebsiteDomain(seller?.website ?? null);
  if (seller) clues.aliases = seller.aliases.slice(0, 12);
  if (only) clues.date ??= only.date;
  clues.amount ??= only?.total == null ? null : minorToMoney(only.total);
  if (clues.amount !== null) clues.currency ??= "USD";
  if (only && !clues.items.length)
    clues.items = await purchaseItemTitles(db, only.id);
  clues.items = clues.items.slice(0, 12).map((name) => name.slice(0, 240));

  return {
    vendorId,
    senderDomain:
      distinctWebsiteDomain(seller?.website ?? null) ?? shopSenderDomain,
    sourceRevision,
    householdReceipt,
    purchaseCount: new Set(purchaseIds).size,
    purchase: linkedPurchase,
    purchases: purchases.map(({ shortcode }) =>
      parseShortcodeFor("purchase", shortcode),
    ),
    anchors,
    clues,
    purchaseLeads: candidates.map(
      ({ shortcode, orderId, date, total, owned }) => ({
        id: parseShortcodeFor("purchase", shortcode),
        order: orderId,
        vendor: seller?.name,
        date,
        amount: total === null ? null : minorToMoney(total),
        readOnly: clues.readOnly || !owned,
      }),
    ),
  };
}

async function purchaseItemTitles(db: Database, id: PurchaseId) {
  const rows = await repositoryQueries(db)
    .select({ name: expense.name })
    .from(expense)
    .where(and(eq(expense.purchaseId, id), notDeleted(expense)))
    .orderBy(asc(expense.name), asc(expense.id))
    .limit(12);
  return rows.flatMap(({ name }) => (name ? [name.slice(0, 240)] : []));
}

export async function readInvestigationPurchaseLeads(
  db: Database,
  member: CaptureMember,
  { clues, vendorId }: Awaited<ReturnType<typeof readInvestigationTarget>>,
) {
  const { merchant, date, amount, currency, items } = clues;
  const q = repositoryQueries(db);
  const merchantKey = merchant?.trim().toLowerCase();
  const seller = vendorId
    ? eq(purchase.vendorId, vendorId)
    : merchantKey
      ? sql`(${merchantKey} = lower(${vendor.name}) OR ${merchantKey} IN (SELECT lower(name) FROM unnest(${vendor.aliases}) name))`
      : undefined;
  const total =
    amount != null && currency === "USD"
      ? eq(purchase.statedTotal, moneyToMinor(amount))
      : undefined;
  const near = date
    ? between(purchase.date, shiftPlainDate(date, -7), shiftPlainDate(date, 7))
    : undefined;
  const item = items.length
    ? exists(
        q
          .select({ id: expense.id })
          .from(expense)
          .where(
            and(
              eq(expense.purchaseId, purchase.id),
              notDeleted(expense),
              inArray(
                sql`lower(${expense.name})`,
                items.map((name) => name.toLowerCase()),
              ),
            ),
          ),
      )
    : undefined;
  const bySeller =
    seller && (near || total || item)
      ? and(seller, or(near, total, item))
      : undefined;
  const byItem =
    item && (near || total) ? and(item, or(near, total)) : undefined;
  if (!bySeller && !byItem) return [];
  const rows = await q
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      order: purchase.orderId,
      vendor: vendor.name,
      date: purchase.date,
      total: purchase.statedTotal,
      owned: sql<boolean>`${ownedByReceipt(member)} IS TRUE`,
    })
    .from(purchase)
    .leftJoin(vendor, and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)))
    .where(and(notDeleted(purchase), or(bySeller, byItem)))
    .orderBy(
      ...[total, near].flatMap((match) =>
        match ? [sql`${match} DESC NULLS LAST`] : [],
      ),
      asc(purchase.shortcode),
    )
    .limit(12);
  return Promise.all(
    rows.map(async ({ id, shortcode, total, owned, ...row }) => ({
      ...row,
      id: parseShortcodeFor("purchase", shortcode),
      amount: total === null ? null : minorToMoney(total),
      items: await purchaseItemTitles(db, id),
      readOnly: clues.readOnly || !owned,
    })),
  );
}
