import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, desc, eq, gte, inArray, lte, ne, or, sql } from "drizzle-orm";

import { otherMemberPurchaseSql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import { vendorOrderIdsSql } from "~/domains/purchase-money/server/repo/order-identity";
import {
  loadShipmentDeliveryStates,
  orderShipmentIds,
} from "~/domains/shipment/server/repo/delivery-state";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import {
  email as emailTable,
  purchase as purchaseTable,
  shipment as shipmentTable,
  shopOrder as shopOrderTable,
} from "~/server/db/schema";

/**
 * What else the household already holds around one claimed Email, so the
 * coordinator links a lifecycle notice without searching: the sender's and
 * thread's other Emails within two weeks, ShopOrders printing its order
 * number, Shipments carrying its tracking numbers, and the open Shipments its
 * order reaches through a Purchase, a ShopOrder or a sibling Email printing the
 * same order number (`orderShipmentIds`). Order-reached Shipments let a
 * trackingless shipping, delay or delivery notice update its parcel before any
 * receipt is itemized.
 */

const SIBLING_WINDOW_MS = 14 * 24 * 3_600_000;
const SIBLINGS_MAX = 8;
const MATCHES_MAX = 5;

export type MailClaimContext = {
  siblings: {
    id: string;
    subject: string | null;
    receivedAt: string | null;
    status: string;
    sameThread: boolean;
  }[];
  shopOrders: {
    id: string;
    displayName: string;
    status: string | null;
    deliveryStatus: string | null;
    purchaseId: string | null;
    anotherBuyer: boolean;
  }[];
  shipments: {
    id: string;
    trackingNumber: string | null;
    purpose: string;
    purchaseId: string | null;
    anotherBuyer: boolean;
    /** `tracking`: prints this Email's number; `order`: open on its order. */
    via: "tracking" | "order";
    status?: string | null;
  }[];
};

export async function readMailClaimContext(
  db: Database,
  input: {
    emailId: string;
    ledgerPartyId: string;
    threadId: string | null;
    sender: string | null;
    receivedAt: Date | null;
    orderKeys: readonly string[];
    trackingNumbers: readonly string[];
    /** The sender's Vendor, so another Vendor's order never matches. */
    vendorId?: string | null;
    /** Purchase shortcodes already keyed to this Email's order. */
    purchaseIds?: readonly string[];
  },
): Promise<MailClaimContext> {
  const database = getDb(db);
  const ledgerPartyId = parseEntityId("ledgerParty", input.ledgerPartyId);
  const at = input.receivedAt?.getTime();
  const near =
    at === undefined
      ? undefined
      : and(
          gte(emailTable.receivedAt, new Date(at - SIBLING_WINDOW_MS)),
          lte(emailTable.receivedAt, new Date(at + SIBLING_WINDOW_MS)),
        );
  const related = or(
    input.threadId ? eq(emailTable.threadId, input.threadId) : undefined,
    input.sender ? eq(emailTable.sender, input.sender) : undefined,
  );
  const [siblings, shopOrders, tracked, onOrder] = await Promise.all([
    related
      ? database
          .select({
            id: emailTable.shortcode,
            subject: emailTable.subject,
            receivedAt: emailTable.receivedAt,
            status: emailTable.status,
            threadId: emailTable.threadId,
          })
          .from(emailTable)
          .where(
            and(
              eq(emailTable.ledgerPartyId, ledgerPartyId),
              ne(emailTable.id, parseEntityId("email", input.emailId)),
              related,
              near,
              notDeleted(emailTable),
            ),
          )
          .orderBy(desc(emailTable.receivedAt))
          .limit(SIBLINGS_MAX)
      : [],
    input.orderKeys.length
      ? database
          .select({
            id: shopOrderTable.shortcode,
            displayName: shopOrderTable.displayName,
            status: shopOrderTable.status,
            deliveryStatus: shopOrderTable.deliveryStatus,
            purchaseId: purchaseTable.shortcode,
            anotherBuyer: otherMemberPurchaseSql(
              purchaseTable.id,
              input.ledgerPartyId,
            ),
          })
          .from(shopOrderTable)
          .leftJoin(
            purchaseTable,
            and(
              eq(purchaseTable.id, shopOrderTable.linkedPurchaseId),
              notDeleted(purchaseTable),
            ),
          )
          .where(
            and(
              eq(shopOrderTable.ledgerPartyId, ledgerPartyId),
              input.vendorId
                ? sql`(${shopOrderTable.vendorId} IS NULL OR ${shopOrderTable.vendorId} = ${input.vendorId}::uuid)`
                : undefined,
              or(
                vendorOrderIdsSql(shopOrderTable.displayName, input.orderKeys),
                vendorOrderIdsSql(shopOrderTable.shopOrderId, input.orderKeys),
              ),
              notDeleted(shopOrderTable),
            ),
          )
          .limit(MATCHES_MAX)
      : [],
    input.trackingNumbers.length
      ? database
          .select({
            id: shipmentTable.shortcode,
            trackingNumber: shipmentTable.trackingNumber,
            purpose: shipmentTable.purpose,
            purchaseId: purchaseTable.shortcode,
            anotherBuyer: otherMemberPurchaseSql(
              purchaseTable.id,
              input.ledgerPartyId,
            ),
          })
          .from(shipmentTable)
          .leftJoin(
            purchaseTable,
            and(
              eq(purchaseTable.id, shipmentTable.purchaseId),
              notDeleted(purchaseTable),
            ),
          )
          .where(
            and(
              sql`shipment_tracking_key(${shipmentTable.trackingNumber}) = ANY(
                ARRAY(SELECT shipment_tracking_key(n) FROM unnest(${textArrayParam([...input.trackingNumbers])}) AS refs(n)))`,
              notDeleted(shipmentTable),
            ),
          )
          .limit(MATCHES_MAX)
      : [],
    readOrderShipments(db, { ...input, ledgerPartyId }),
  ]);
  const shipments = [
    ...tracked.map((row) => ({ ...row, via: "tracking" as const })),
    ...onOrder.filter((row) => !tracked.some((known) => known.id === row.id)),
  ];
  return {
    siblings: siblings.map((row) => ({
      id: row.id,
      subject: row.subject,
      receivedAt: row.receivedAt?.toISOString() ?? null,
      status: row.status,
      sameThread: !!input.threadId && row.threadId === input.threadId,
    })),
    shopOrders,
    shipments,
  };
}

/** Open Shipments this Email's order reaches without a printed tracking number. */
async function readOrderShipments(
  db: Database,
  input: {
    emailId: string;
    ledgerPartyId: string;
    orderKeys: readonly string[];
    vendorId?: string | null;
    purchaseIds?: readonly string[];
  },
): Promise<MailClaimContext["shipments"]> {
  if (!input.orderKeys.length && !input.purchaseIds?.length) return [];
  const database = getDb(db);
  const purchaseIds = input.purchaseIds?.length
    ? (
        await database
          .select({ id: purchaseTable.id })
          .from(purchaseTable)
          .where(
            and(
              inArray(purchaseTable.shortcode, [...input.purchaseIds]),
              notDeleted(purchaseTable),
            ),
          )
      ).map((row) => row.id)
    : [];
  const reached = await orderShipmentIds(db, {
    ledgerPartyId: input.ledgerPartyId,
    purchaseIds,
    orderKeys: input.orderKeys,
    vendorId: input.vendorId ?? null,
    excludeEmailId: input.emailId,
  });
  const states = await loadShipmentDeliveryStates(db, reached.shipmentIds);
  const open = [...states.values()]
    .filter((state) => state.lifecycle === "active")
    .slice(0, MATCHES_MAX);
  if (!open.length) return [];
  const rows = await database
    .select({
      id: shipmentTable.id,
      shortcode: shipmentTable.shortcode,
      trackingNumber: shipmentTable.trackingNumber,
      purpose: shipmentTable.purpose,
      purchaseId: purchaseTable.shortcode,
      anotherBuyer: otherMemberPurchaseSql(
        purchaseTable.id,
        input.ledgerPartyId,
      ),
    })
    .from(shipmentTable)
    .leftJoin(
      purchaseTable,
      and(
        eq(purchaseTable.id, shipmentTable.purchaseId),
        notDeleted(purchaseTable),
      ),
    )
    .where(
      inArray(
        shipmentTable.id,
        open.map((state) => parseEntityId("shipment", state.id)),
      ),
    );
  return rows.map((row) => ({
    id: row.shortcode,
    trackingNumber: row.trackingNumber,
    purpose: row.purpose,
    purchaseId: row.purchaseId,
    anotherBuyer: row.anotherBuyer,
    via: "order" as const,
    status: states.get(row.id)?.status ?? null,
  }));
}
