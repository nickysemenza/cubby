import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, desc, eq, gte, lte, ne, or, sql } from "drizzle-orm";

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
import { vendorOrderIdsSql } from "~/server/domains/purchase-money/repo/order-identity";

/**
 * What else the household already holds around one claimed Email, so the
 * coordinator links a lifecycle notice without searching: the sender's and
 * thread's other Emails within two weeks, ShopOrders printing its order
 * number, and Shipments carrying its tracking numbers.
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
  }[];
  shipments: {
    id: string;
    trackingNumber: string | null;
    purpose: string;
    purchaseId: string | null;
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
  const [siblings, shopOrders, shipments] = await Promise.all([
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
  ]);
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
