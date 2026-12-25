import type { ProductId, PurchaseId } from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, isNull, isNotNull, or, sql } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import {
  purchaseEmailSourcesSql,
  historyHeldEmailSql,
} from "~/domains/email/server/repo/email-sql";
import { isReplaceableBankLumpPurchase } from "~/domains/purchase-money/server/policy/order-enrichment";
import { withSeveralPlaceholders } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { verifiedPosting } from "~/domains/purchase/server/repo/purchase-financial-aggregates";
import { liveSettlementAllocationWhere } from "~/domains/purchase/server/repo/settlement-predicates";
import { parcelItemProblems } from "~/domains/shipment/server/repo/item-integrity";
import { reconcileShipmentTimeline } from "~/domains/shipment/server/repo/timeline";
import type { Database } from "~/server/db";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityLink,
  entityExternalId,
  externalSource,
  expense,
  product,
  financialTransaction,
  financialTransactionAllocation,
  financialAccount,
  purchase,
  shipment,
  shipmentObservation,
  shipmentItem,
  vendor,
  shopOrder,
} from "~/server/db/schema";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { orderCatalogChecks } from "~/server/generic/data-quality/repo/checks/product";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";

import type { CaptureMember } from "./grants";
import { orderListings, sellerListingCode } from "./order-listings";
import {
  captureCatalogPolicySql,
  conflictingPackageSizes,
} from "./product-link-policy";
import { memberOwnsPurchase, ownedByReceipt } from "./purchase-scope";
import { repairReceiptSourcesSql } from "./repair-receipt";

// Ownership of an order does not grant access to another member's bank
// statement. Keep overall reconciliation with the domain financial aggregate.
async function repairSettlements(
  db: Database,
  member: CaptureMember,
  ids: PurchaseId[],
) {
  const q = repositoryQueries(db);
  const rows = ids.length
    ? await q
        .select({
          purchaseId: purchase.id,
          shortcode: financialTransaction.shortcode,
          amountMinor: financialTransactionAllocation.amountMinor,
          kind: financialTransaction.kind,
          status: financialTransaction.status,
          postedDate: financialTransaction.postedDate,
          date: financialTransaction.transactionDate,
          merchant: financialTransaction.merchant,
          accountName: financialAccount.name,
        })
        .from(financialTransactionAllocation)
        .innerJoin(
          purchase,
          eq(purchase.id, financialTransactionAllocation.purchaseId),
        )
        .innerJoin(
          financialTransaction,
          eq(
            financialTransaction.id,
            financialTransactionAllocation.transactionId,
          ),
        )
        .innerJoin(
          financialAccount,
          eq(financialAccount.id, financialTransaction.accountId),
        )
        .where(
          and(
            inArray(purchase.id, ids),
            notDeleted(purchase),
            memberOwnsPurchase(member),
            liveSettlementAllocationWhere,
            notDeleted(financialAccount),
            eq(financialAccount.ledgerPartyId, member.ledgerPartyId),
          ),
        )
        .orderBy(asc(financialTransaction.shortcode))
    : [];
  return (id: PurchaseId) =>
    rows
      .filter((row) => row.purchaseId === id)
      .map((row) => ({
        shortcode: row.shortcode,
        amount: Number(row.amountMinor) / 100,
        kind: row.kind,
        status: row.status,
        postedDate: row.postedDate ? String(row.postedDate) : null,
        date: row.date ? String(row.date) : null,
        accountName: row.accountName,
        merchant: row.merchant ?? null,
      }));
}

// A Run reaches private sources through active order bindings only. Retain
// source references without copying mail bodies, raw Shop payloads or addresses.
async function repairSources(
  db: Database,
  member: CaptureMember,
  ids: PurchaseId[],
) {
  const q = repositoryQueries(db);
  const scope = and(
    inArray(purchase.id, ids),
    ownedByReceipt(member),
    notDeleted(purchase),
  );
  const requested = sql`SELECT ${purchase.id} AS id FROM ${purchase} WHERE ${purchase.id}=ANY(${uuidArrayParam(ids)}) AND ${ownedByReceipt(member)} AND ${notDeleted(purchase)}`;
  if (!ids.length)
    return () => ({
      linkedTransactions: [],
      emails: [],
      shopOrders: [],
      shipments: [],
    });
  const [settlements, mail, shop, parcels] = await Promise.all([
    repairSettlements(db, member, ids),
    q.execute<{
      purchaseId: string;
      shortcode: string;
      subject: string | null;
      receiptAvailable: boolean;
    }>(sql`
WITH receipts AS MATERIALIZED (${repairReceiptSourcesSql(requested, member)})
SELECT source."purchaseId","Email".shortcode,left("Email".subject,240) AS subject,
 receipt."emailId" IS NOT NULL AS "receiptAvailable"
FROM (${purchaseEmailSourcesSql(requested)} UNION SELECT "purchaseId","emailId" FROM receipts) source
JOIN "Email" ON "Email".id=source."emailId" AND ${notDeleted("Email")}
LEFT JOIN receipts receipt ON receipt."purchaseId"=source."purchaseId" AND receipt."emailId"=source."emailId"
WHERE "Email"."ledgerPartyId"=${member.ledgerPartyId} AND NOT ${historyHeldEmailSql()}
ORDER BY "Email"."receivedAt" DESC,"Email".shortcode`),
    q
      .select({
        purchaseId: purchase.id,
        shortcode: shopOrder.shortcode,
        source: shopOrder.source,
        name: shopOrder.displayName,
      })
      .from(shopOrder)
      .innerJoin(purchase, eq(purchase.id, shopOrder.linkedPurchaseId))
      .where(
        and(
          scope,
          notDeleted(shopOrder),
          eq(shopOrder.ledgerPartyId, member.ledgerPartyId),
        ),
      )
      .orderBy(asc(shopOrder.shortcode)),
    q
      .select({
        purchaseId: purchase.id,
        shipmentId: shipment.id,
        shortcode: shipment.shortcode,
        purpose: shipment.purpose,
        trackingNumber: shipment.trackingNumber,
        extra: shipment.extraTrackingNumbers,
        carrier: vendor.name,
        observation: shipmentObservation,
      })
      .from(shipment)
      .innerJoin(purchase, eq(purchase.id, shipment.purchaseId))
      .leftJoin(
        vendor,
        and(eq(vendor.id, shipment.carrierId), notDeleted(vendor)),
      )
      .leftJoin(
        shipmentObservation,
        eq(shipmentObservation.shipmentId, shipment.id),
      )
      .where(and(scope, notDeleted(shipment)))
      .orderBy(asc(shipment.shortcode), asc(shipmentObservation.id)),
  ]);
  const shipments = new Map<string, typeof parcels>();
  for (const row of parcels) {
    const group = shipments.get(row.shortcode) ?? [];
    group.push(row);
    shipments.set(row.shortcode, group);
  }
  // Pass only parcels selected by the ownership query above. The integrity
  // check counts sibling units on that purchase before we split evidence pages.
  const problems = await parcelItemProblems(
    db,
    [...shipments.values()].map((group) => group[0]!.shipmentId),
  );
  return (id: PurchaseId) => ({
    linkedTransactions: settlements(id),
    emails: mail.rows
      .filter((row) => row.purchaseId === id)
      .map(({ shortcode, subject, receiptAvailable }) => ({
        shortcode,
        subject,
        receiptAvailable,
      })),
    shopOrders: shop
      .filter((row) => row.purchaseId === id)
      .map(({ shortcode, source, name }) => ({ shortcode, source, name })),
    shipments: [...shipments.values()]
      .filter((group) => group[0]?.purchaseId === id)
      .map((group) => {
        const first = group[0]!;
        const timeline = reconcileShipmentTimeline(
          group.flatMap(({ observation: o }) =>
            o
              ? [
                  {
                    id: o.id,
                    event: o.event,
                    superseded: o.supersededById !== null,
                  },
                ]
              : [],
          ),
        );
        return {
          shortcode: first.shortcode,
          purpose: first.purpose,
          ...(problems.has(first.shipmentId) && {
            itemConflict: true as const,
          }),
          carrier: first.carrier,
          trackingNumber: first.trackingNumber,
          otherTrackingNumbers: first.extra.map((item) => item.trackingNumber),
          events: timeline.map(({ event }) => ({
            kind: event.kind,
            basis: event.timeBasis,
            time: event.time,
          })),
        };
      }),
  });
}

// Itemized and explicit links are independent. Keep the latter even on
// installment purchases, where no expense line identifies the Product.
export async function repairPurchaseEvidence(
  db: Database,
  member: CaptureMember,
  purchaseIds: PurchaseId[],
) {
  const q = repositoryQueries(db);
  const scope = and(
    inArray(purchase.id, purchaseIds),
    ownedByReceipt(member),
    notDeleted(purchase),
  );
  const [expenses, links, contents, sources, listings] = await Promise.all([
    q
      .select({
        purchaseId: expense.purchaseId,
        shortcode: expense.shortcode,
        title: expense.name,
        listing: expense.url,
        website: vendor.website,
        issuer: externalSource.slug,
        amountMinor: expense.cost,
        future: expense.future,
        quantity: expense.productQuantity,
        kind: expense.lineKind,
        lineBasis: expense.lineBasis,
        economicRole: expense.economicRole,
        projectId: expense.projectId,
        catalogPolicy: captureCatalogPolicySql(),
        productId: expense.productId,
      })
      .from(expense)
      .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
      .leftJoin(
        vendor,
        and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)),
      )
      .leftJoin(
        externalSource,
        and(
          eq(externalSource.vendorId, vendor.id),
          eq(externalSource.issuer, true),
        ),
      )
      .where(and(scope, notDeleted(expense)))
      .orderBy(asc(expense.createdAt), asc(expense.id)),
    q
      .select({
        purchaseId: purchase.id,
        productId: product.id,
        acquired: entityLink.acquisitionConfirmed,
      })
      .from(entityLink)
      .innerJoin(purchase, eq(purchase.id, entityLink.fromEntityId))
      .innerJoin(
        product,
        and(eq(product.id, entityLink.toEntityId), notDeleted(product)),
      )
      .where(and(scope, liveLinks("purchaseProduct"))),
    q
      .select({
        purchaseId: purchase.id,
        parcel: shipment.shortcode,
        productId: shipmentItem.productId,
        expenseShortcode: expense.shortcode,
        quantity: shipmentItem.quantity,
      })
      .from(shipmentItem)
      .innerJoin(shipment, eq(shipment.id, shipmentItem.shipmentId))
      .innerJoin(purchase, eq(purchase.id, shipment.purchaseId))
      .leftJoin(
        expense,
        and(
          eq(expense.id, shipmentItem.expenseId),
          eq(expense.purchaseId, purchase.id),
          eq(expense.productId, shipmentItem.productId),
          notDeleted(expense),
        ),
      )
      .where(
        and(
          scope,
          notDeleted(shipment),
          or(isNull(shipmentItem.expenseId), isNotNull(expense.id)),
        ),
      )
      .orderBy(asc(shipmentItem.id)),
    repairSources(db, member, purchaseIds),
    orderListings(db, member, inArray(purchase.id, purchaseIds)),
  ]);
  const several = await withSeveralPlaceholders(db, purchaseIds);
  const ids = [
    ...new Set(
      [...expenses, ...links, ...contents].flatMap((row) =>
        row.productId ? [row.productId] : [],
      ),
    ),
  ];
  const [products, identifiers] = ids.length
    ? await Promise.all([
        q
          .select({
            id: product.id,
            shortcode: product.shortcode,
            name: product.name,
            model: product.model,
            checks: orderCatalogChecks(),
            brand: productBrandNameSql(product.brandId),
            hasImage: productHasDisplayableImageSql(sql`${product.id}`),
          })
          .from(product)
          .where(and(inArray(product.id, ids), notDeleted(product)))
          .orderBy(asc(product.shortcode)),
        q
          .select({
            id: entityExternalId.entityId,
            identifierId: entityExternalId.id,
            source: entityExternalId.source,
            kind: entityExternalId.kind,
            externalId: entityExternalId.externalId,
          })
          .from(entityExternalId)
          .where(
            and(
              inArray(entityExternalId.entityId, ids),
              eq(entityExternalId.entityKind, "product"),
              notDeleted(entityExternalId),
            ),
          )
          .orderBy(asc(entityExternalId.id)),
      ])
    : [[], []];
  const identifiersByProduct = groupBy(identifiers, (row) => String(row.id));
  const byId = new Map(products.map((row) => [row.id, row]));
  return {
    unlinkedItems: expenses.flatMap((row) => {
      if (row.catalogPolicy === null || row.productId || !row.title) return [];
      const code = sellerListingCode(row.website, row.listing);
      return [
        {
          name: row.title,
          optional: !row.catalogPolicy,
          ...(row.issuer && code
            ? { externalIds: [{ source: row.issuer, externalId: code }] }
            : {}),
        },
      ];
    }),
    forPurchase(id: PurchaseId) {
      const lines = expenses.filter((row) => row.purchaseId === id);
      const direct = new Map(
        links
          .filter((row) => row.purchaseId === id)
          .map((row) => [row.productId, row.acquired]),
      );
      const associated = new Set(lines.map((row) => row.productId));
      const parcelItems = new Map<
        string,
        {
          productShortcode: string;
          expenseShortcode: string | null;
          quantity: number | null;
        }[]
      >();
      for (const item of contents) {
        if (item.purchaseId !== id) continue;
        const linked = byId.get(item.productId);
        if (!linked) continue;
        associated.add(item.productId);
        const group = parcelItems.get(item.parcel) ?? [];
        group.push({
          productShortcode: linked.shortcode,
          expenseShortcode: item.expenseShortcode,
          quantity: item.quantity,
        });
        parcelItems.set(item.parcel, group);
      }
      const evidence = sources(id);
      const packageConflicts = new Set<ProductId>();
      const forGaps = lines.map((row) => {
        const linked = row.productId ? byId.get(row.productId) : undefined;
        // Purchased unit count is independent of the package size in each title.
        const packageConflict = Boolean(
          linked &&
          row.catalogPolicy === true &&
          conflictingPackageSizes(row.title, linked.name),
        );
        if (linked && packageConflict) packageConflicts.add(linked.id);
        return {
          kind: row.kind,
          packageConflict,
          productExpected: row.catalogPolicy === true,
          amountMinor: row.amountMinor,
          future: Boolean(row.future),
          productShortcode: linked?.shortcode ?? null,
          productHasImage: Boolean(linked?.hasImage),
        };
      });
      return {
        forGaps,
        // Nothing booked, or only the lines its bank charges left behind.
        itemsMissing:
          !lines.length ||
          several.has(id) ||
          isReplaceableBankLumpPurchase(
            lines.map((row) => ({
              ...row,
              id: row.shortcode,
              cost: row.amountMinor,
              lineKind: row.kind,
            })),
            new Set(),
          ),
        evidence: {
          ...evidence,
          shipments: evidence.shipments.map((parcel) => ({
            ...parcel,
            items: parcelItems.get(parcel.shortcode) ?? [],
          })),
        },
        expenses: lines.map((row, index) => ({
          shortcode: row.shortcode,
          title: row.title ?? "",
          amount:
            row.amountMinor !== null ? Number(row.amountMinor) / 100 : null,
          quantity: row.quantity !== null ? Number(row.quantity) : null,
          kind: row.kind,
          lineBasis: row.lineBasis,
          productExpected: row.catalogPolicy === true,
          productShortcode: forGaps[index]!.productShortcode,
          productName: row.productId
            ? (byId.get(row.productId)?.name ?? null)
            : null,
          productHasImage: forGaps[index]!.productHasImage,
        })),
        products: products.flatMap(({ id: productId, checks, ...product }) =>
          direct.has(productId) || associated.has(productId)
            ? [
                {
                  ...product,
                  hasImage: Boolean(product.hasImage),
                  explicitLink: direct.has(productId),
                  acquisitionConfirmed: direct.get(productId) ?? false,
                  identifiers: (identifiersByProduct[productId] ?? []).map(
                    ({ source, kind, externalId, identifierId }) => {
                      const listing = listings.get(id + ":" + identifierId);
                      return {
                        source,
                        kind,
                        externalId,
                        ...(listing && { listing }),
                      };
                    },
                  ),
                  gaps: [
                    ...Object.entries(checks).flatMap(([key, state]) =>
                      state === "gap" ? [key] : [],
                    ),
                    ...(packageConflicts.has(productId)
                      ? ["product_package_conflict"]
                      : []),
                  ],
                },
              ]
            : [],
        ),
      };
    },
  };
}

// Private repair Runs can learn only a positive settlement verdict. Never
// filter out a hidden, broken or pending tender before comparing the sum.
export async function verifiedRepairSettlements(
  db: Database,
  member: CaptureMember,
  purchaseIds: readonly PurchaseId[],
) {
  if (!purchaseIds.length) return new Set<PurchaseId>();
  const rows = await repositoryQueries(db)
    .select({ id: purchase.id })
    .from(purchase)
    .innerJoin(
      financialTransactionAllocation,
      eq(financialTransactionAllocation.purchaseId, purchase.id),
    )
    .innerJoin(
      financialTransaction,
      eq(financialTransaction.id, financialTransactionAllocation.transactionId),
    )
    .leftJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .where(
      and(
        inArray(purchase.id, [...purchaseIds]),
        memberOwnsPurchase(member),
        notDeleted(purchase),
        liveSettlementAllocationWhere,
      ),
    )
    .groupBy(purchase.id)
    .having(sql`bool_and((${verifiedPosting}) IS TRUE AND ${financialAccount.id} IS NOT NULL AND ${notDeleted(financialAccount)})
      AND sum(${financialTransactionAllocation.amountMinor}) = (
        SELECT sum(${expense.cost}) FROM ${expense}
        WHERE ${expense.purchaseId} = ${purchase.id}
          AND ${actualExpense(expense.future)} AND ${notDeleted(expense)}
        HAVING count(*) = count(${expense.cost})
      )`);
  return new Set(rows.map((row) => row.id));
}
