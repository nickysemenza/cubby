import type { PurchaseId } from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import {
  purchaseEmailSourcesSql,
  historyHeldEmailSql,
} from "~/domains/email/server/repo/email-sql";
import { liveSettlementAllocationWhere } from "~/domains/purchase/server/repo/settlement-predicates";
import { reconcileShipmentTimeline } from "~/domains/shipment/server/repo/timeline";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialTransaction,
  financialTransactionAllocation,
  financialAccount,
  purchase,
  shipment,
  shipmentObservation,
  vendor,
  shopOrder,
} from "~/server/db/schema";

import type { CaptureMember } from "./grants";
import { memberOwnsPurchase } from "./purchase-scope";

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
        date: row.date ? String(row.date) : null,
        accountName: row.accountName,
        merchant: row.merchant ?? null,
      }));
}

// A Run reaches private sources through active order bindings only. Retain
// source references without copying mail bodies, raw Shop payloads or addresses.
export async function repairPurchaseEvidence(
  db: Database,
  member: CaptureMember,
  ids: PurchaseId[],
) {
  const q = repositoryQueries(db);
  const scope = and(
    inArray(purchase.id, ids),
    memberOwnsPurchase(member),
    notDeleted(purchase),
  );
  const requested = sql`SELECT ${purchase.id} AS id FROM ${purchase} WHERE ${purchase.id}=ANY(${uuidArrayParam(ids)}) AND ${memberOwnsPurchase(member)} AND ${notDeleted(purchase)}`;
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
    }>(sql`
SELECT source."purchaseId","Email".shortcode,left("Email".subject,240) AS subject
FROM (${purchaseEmailSourcesSql(requested)}) source
JOIN "Email" ON "Email".id=source."emailId" AND ${notDeleted("Email")}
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
      .orderBy(asc(shipment.shortcode)),
  ]);
  const shipments = new Map<string, typeof parcels>();
  for (const row of parcels) {
    const group = shipments.get(row.shortcode) ?? [];
    group.push(row);
    shipments.set(row.shortcode, group);
  }
  return (id: PurchaseId) => ({
    linkedTransactions: settlements(id),
    emails: mail.rows
      .filter((row) => row.purchaseId === id)
      .map(({ shortcode, subject }) => ({ shortcode, subject })),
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
