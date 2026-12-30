import {
  parseEntityId,
  parseShortcodeFor,
  type EmailId,
  type LedgerPartyId,
  type PurchaseId,
  type ShipmentId,
  type ShopOrderId,
  type ShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { shipmentTrackingComparisonKey } from "@cubby/schemas/shipment-fields";
import { and, desc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { boundEmailLinkSql } from "~/domains/email/server/repo/email-sql";
import { currentOrderKeys } from "~/domains/mail/server/repo/retained-mail";
import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import { shipmentTrackingComparisonKeySql } from "~/domains/shipment/server/repo/shipment-identity-sql";
import {
  distinctSenderDomain,
  senderAddress,
  senderDomain,
  SHARED_PLATFORM_DOMAINS,
} from "~/lib/vendor/domains";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { columnArrayParam, textArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
import {
  email as emailTable,
  emailTrackingRef,
  purchase,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shopOrder,
  vendorAccount,
} from "~/server/db/schema";

export interface EmailPill {
  id: ShortcodeFor<"email">;
  name: string;
}

export interface ShopOrderPill {
  id: ShortcodeFor<"shopOrder">;
  name: string;
}

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
const SHOPIFY_CONFIRMATION_BEFORE_MS = 5 * MS_PER_MINUTE;
const SHOPIFY_CONFIRMATION_AFTER_MS = 30 * MS_PER_MINUTE;
const EMAIL_LEAD_TIMESTAMP_TOLERANCE_MS = 60_000;
const SUBJECT_BEFORE_MS = 2 * MS_PER_DAY;
const SUBJECT_AFTER_MS = 5 * MS_PER_DAY;
const MIN_SUBJECT_PREFIX_LENGTH = 10;
const SUBJECT_PREFIX_SLICE = 16;

const GENERIC_SHOP_TITLE = /^(items ordered|arrives |delivery |package )/iu;
const ORDER_SUBJECT_SIGNAL =
  /\b(order|receipt|confirm|confirmed|shipped|delivered|tracking|invoice|purchase)\b/iu;
const MARKETING_SUBJECT_SIGNAL =
  /\b(welcome|discount|subscribe|subscription|perks|offers|sale|off your|claim your|promo|newsletter)\b/iu;
const GENERIC_SELLER_TOKENS = new Set([
  "the",
  "shop",
  "store",
  "co",
  "inc",
  "llc",
  "com",
]);

const fulfillmentEventsSchema = z.object({
  fulfillment: z
    .object({
      events: z
        .array(
          z.object({
            tracking_number: z.string().nullish(),
          }),
        )
        .nullish(),
    })
    .nullish(),
});

const trackingKeysSchema = z.array(
  z.object({
    number: z.string().nullish(),
  }),
);

const orderKeysSchema = z.array(z.string());

export function extractShopTrackingNumbers(rawPayload: unknown): string[] {
  const parsed = fulfillmentEventsSchema.safeParse(rawPayload);
  if (!parsed.success) return [];
  const out = new Set<string>();
  for (const event of parsed.data.fulfillment?.events ?? []) {
    if (!event.tracking_number) continue;
    const normalized = shipmentTrackingComparisonKey(event.tracking_number);
    if (normalized.length >= 8) out.add(normalized);
  }
  return [...out];
}

function extractEmailTrackingNumbers(trackingKeys: unknown): string[] {
  const parsed = trackingKeysSchema.safeParse(trackingKeys);
  if (!parsed.success) return [];
  const out = new Set<string>();
  for (const key of parsed.data) {
    if (!key.number) continue;
    const normalized = shipmentTrackingComparisonKey(key.number);
    if (normalized.length >= 8) out.add(normalized);
  }
  return [...out];
}

/**
 * A stored `EmailTrackingRef` number equal to one of `keys` by comparison key.
 * It already lacks punctuation, but one indexed before USPS prefixes were
 * dropped still carries its own. The `420` range keeps those on the index.
 */
const emailTrackingRefMatchesSql = (
  number: SQL,
  keys: readonly string[],
): SQL =>
  sql`(${number} = ANY(${textArrayParam([...keys])})
    OR (${number} >= '420' AND ${number} < '421'
      AND ${shipmentTrackingComparisonKeySql(number)} = ANY(${textArrayParam([...keys])})))`;

function sellerTokens(sellerName: string | null | undefined): string[] {
  if (!sellerName) return [];
  return sellerName
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length >= 4 && !GENERIC_SELLER_TOKENS.has(token));
}

/**
 * The shop's own domain sent it, or the sender's domain names the shop. Only
 * on a platform many shops send through does the display name speak for it.
 */
function senderMatchesShopSeller(
  sender: string | null,
  sellerName: string | null,
  sellerDomain: string | null,
): boolean {
  const address = senderAddress(sender);
  if (!sender || !address) return false;
  const domain = distinctSenderDomain(address);
  if (domain && sellerDomain && domain === distinctSenderDomain(sellerDomain))
    return true;
  const named = SHARED_PLATFORM_DOMAINS.has(senderDomain(address) ?? "")
    ? sender.toLowerCase()
    : address.slice(address.lastIndexOf("@"));
  return sellerTokens(sellerName).some((token) => named.includes(token));
}

function distinctiveTitlePrefix(displayName: string): string | null {
  const trimmed = displayName
    .trim()
    .replace(/[.…]+$/u, "")
    .trim();
  if (
    trimmed.length < MIN_SUBJECT_PREFIX_LENGTH ||
    GENERIC_SHOP_TITLE.test(trimmed)
  )
    return null;
  return trimmed.slice(0, SUBJECT_PREFIX_SLICE).toLowerCase();
}

export interface ShopOrderMatchCandidate {
  source: string;
  displayName: string;
  sellerName: string | null;
  sellerDomain: string | null;
  placedAt: Date | null;
}

export interface EmailMatchCandidate {
  sender: string | null;
  subject: string | null;
  receivedAt: Date | null;
  classification: string | null;
  orderKeys: unknown;
}

/**
 * High-precision match between a ShopOrder and a Gmail Email owned by the same
 * household member, excluding unrelated/marketing noise.
 */
export function emailMatchesShopOrderContent(
  order: ShopOrderMatchCandidate,
  email: EmailMatchCandidate,
): boolean {
  if (
    !order.placedAt ||
    !email.receivedAt ||
    email.classification === "unrelated"
  )
    return false;
  if (
    !senderMatchesShopSeller(email.sender, order.sellerName, order.sellerDomain)
  )
    return false;

  const deltaMs = email.receivedAt.getTime() - order.placedAt.getTime();
  const subject = email.subject ?? "";
  const isOrderLike = () => {
    if (email.classification === "related") return true;
    const hasOrderKeys =
      (orderKeysSchema.safeParse(email.orderKeys).data?.length ?? 0) > 0;
    return (
      (hasOrderKeys || ORDER_SUBJECT_SIGNAL.test(subject)) &&
      !MARKETING_SUBJECT_SIGNAL.test(subject)
    );
  };

  if (
    order.source === "shopify" &&
    deltaMs >= -SHOPIFY_CONFIRMATION_BEFORE_MS &&
    deltaMs <= SHOPIFY_CONFIRMATION_AFTER_MS &&
    isOrderLike()
  )
    return true;

  if (order.source === "email") {
    if (Math.abs(deltaMs) <= EMAIL_LEAD_TIMESTAMP_TOLERANCE_MS && isOrderLike())
      return true;
    if (deltaMs >= -SUBJECT_BEFORE_MS && deltaMs <= SUBJECT_AFTER_MS) {
      const prefix = distinctiveTitlePrefix(order.displayName);
      if (prefix && subject.toLowerCase().includes(prefix)) return true;
    }
  }

  return false;
}

/** A member's receivedAt range that can hold a content-matched Email. */
export interface ShopOrderEmailWindow {
  ledgerPartyId: LedgerPartyId;
  from: Date;
  to: Date;
}

/**
 * The widest receivedAt range {@link emailMatchesShopOrderContent} accepts for
 * each order (Shopify confirmations within minutes, Shop email leads within
 * days, nothing for other sources), merged per member. A page's orders can
 * span months; reading only these ranges keeps every possible match without
 * scanning the member's whole mailbox between the oldest and newest order.
 * Each range is padded by a millisecond because Postgres keeps microseconds
 * that JavaScript dates drop.
 */
export function shopOrderContentMatchWindows(
  orders: readonly (Pick<ShopOrderMatchCandidate, "source" | "placedAt"> & {
    ledgerPartyId: LedgerPartyId;
  })[],
): ShopOrderEmailWindow[] {
  const byParty = new Map<LedgerPartyId, [number, number][]>();
  for (const order of orders) {
    if (!order.placedAt) continue;
    const placed = order.placedAt.getTime();
    const range: [number, number] | null =
      order.source === "shopify"
        ? [
            placed - SHOPIFY_CONFIRMATION_BEFORE_MS,
            placed + SHOPIFY_CONFIRMATION_AFTER_MS,
          ]
        : order.source === "email"
          ? [placed - SUBJECT_BEFORE_MS, placed + SUBJECT_AFTER_MS]
          : null;
    if (!range) continue;
    const list = byParty.get(order.ledgerPartyId) ?? [];
    list.push([range[0] - 1, range[1] + 1]);
    byParty.set(order.ledgerPartyId, list);
  }
  const windows: ShopOrderEmailWindow[] = [];
  for (const [ledgerPartyId, ranges] of byParty) {
    ranges.sort((a, b) => a[0] - b[0]);
    let current: [number, number] | undefined;
    for (const range of ranges) {
      if (current && range[0] <= current[1]) {
        current[1] = Math.max(current[1], range[1]);
        continue;
      }
      if (current)
        windows.push({
          ledgerPartyId,
          from: new Date(current[0]),
          to: new Date(current[1]),
        });
      current = [range[0], range[1]];
    }
    if (current)
      windows.push({
        ledgerPartyId,
        from: new Date(current[0]),
        to: new Date(current[1]),
      });
  }
  return windows;
}

export const emailPillLabel = (
  subject: string | null,
  shortcode: string,
): string => {
  const trimmed = subject?.trim();
  return trimmed ? trimmed : shortcode;
};

/** Batched Gmail Email pills per Purchase via indexed `EmailPurchaseLink`. */
export async function loadEmailsByPurchaseIds(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
): Promise<Map<PurchaseId, EmailPill[]>> {
  const uniqueIds = [...new Set(purchaseIds)];
  const out = new Map<PurchaseId, EmailPill[]>();
  if (uniqueIds.length === 0) return out;

  const q = unwrapDb(db);
  const rows = await q.execute<{
    purchaseId: string;
    shortcode: string;
    subject: string | null;
  }>(sql`
    SELECT DISTINCT ON (epl."purchaseId", e.id)
      epl."purchaseId",
      e.shortcode,
      e.subject
    FROM "EmailPurchaseLink" epl
    JOIN "Email" e ON e.id = epl."emailId" AND ${notDeleted("e")}
    JOIN "Purchase" p ON p.id = epl."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE epl."purchaseId" = ANY(${columnArrayParam(uniqueIds)}::uuid[])
      AND ${boundEmailLinkSql()}
      AND ${purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`e."ledgerPartyId"`,
      })}
    ORDER BY epl."purchaseId", e.id, e."receivedAt" DESC
  `);

  for (const row of rows.rows) {
    const pid = parseEntityId("purchase", row.purchaseId);
    const list = out.get(pid) ?? [];
    list.push({
      id: parseShortcodeFor("email", row.shortcode),
      name: emailPillLabel(row.subject, row.shortcode),
    });
    out.set(pid, list);
  }
  return out;
}

/** Batched Gmail Email pills per Shipment via ShipmentSourceCapture.emailId. */
export async function loadEmailsByShipmentIds(
  db: Database | DrizzleTransaction,
  shipmentIds: readonly ShipmentId[],
): Promise<Map<ShipmentId, EmailPill[]>> {
  const uniqueIds = [...new Set(shipmentIds)];
  const out = new Map<ShipmentId, EmailPill[]>();
  if (uniqueIds.length === 0) return out;

  const rows = await unwrapDb(db)
    .selectDistinct({
      shipmentId: shipmentObservation.shipmentId,
      shortcode: emailTable.shortcode,
      subject: emailTable.subject,
      receivedAt: emailTable.receivedAt,
    })
    .from(shipmentObservation)
    .innerJoin(
      shipmentObservationCapture,
      eq(shipmentObservationCapture.observationId, shipmentObservation.id),
    )
    .innerJoin(
      shipmentSourceCapture,
      eq(shipmentSourceCapture.id, shipmentObservationCapture.captureId),
    )
    .innerJoin(emailTable, eq(emailTable.id, shipmentSourceCapture.emailId))
    .where(
      and(
        inArray(shipmentObservation.shipmentId, uniqueIds),
        notDeleted(emailTable),
      ),
    )
    .orderBy(desc(emailTable.receivedAt));

  const seen = new Map<ShipmentId, Set<string>>();
  for (const row of rows) {
    let ids = seen.get(row.shipmentId);
    if (!ids) {
      ids = new Set();
      seen.set(row.shipmentId, ids);
    }
    if (ids.has(row.shortcode)) continue;
    ids.add(row.shortcode);
    const list = out.get(row.shipmentId) ?? [];
    list.push({
      id: parseShortcodeFor("email", row.shortcode),
      name: emailPillLabel(row.subject, row.shortcode),
    });
    out.set(row.shipmentId, list);
  }
  return out;
}

/**
 * Batched Gmail Email pills per ShopOrder combining:
 * 1. Emails associated with the ShopOrder's linked Purchase
 * 2. Emails sharing a Shipment with the ShopOrder
 * 3. Direct tracking-number matches against Email.trackingKeys
 * 4. Direct seller + placement-timestamp / item-title subject matches
 */
export async function loadEmailsByShopOrderIds(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<ShopOrderId, EmailPill[]>> {
  const orderIds = ids.map((id) => parseEntityId("shopOrder", id));
  const out = new Map<ShopOrderId, EmailPill[]>();
  if (orderIds.length === 0) return out;

  const q = unwrapDb(db);
  const orders = await q
    .select({
      id: shopOrder.id,
      ledgerPartyId: shopOrder.ledgerPartyId,
      linkedPurchaseId: shopOrder.linkedPurchaseId,
      source: shopOrder.source,
      displayName: shopOrder.displayName,
      sellerName: shopOrder.sellerName,
      sellerDomain: shopOrder.sellerDomain,
      placedAt: shopOrder.placedAt,
      // Only `fulfillment` feeds the tracking numbers; a non-object payload
      // stays unparseable, as the whole payload would be.
      rawPayload: sql<unknown>`CASE WHEN jsonb_typeof(${shopOrder.rawPayload}) = 'object' THEN jsonb_build_object('fulfillment', ${shopOrder.rawPayload}->'fulfillment') ELSE 'null'::jsonb END`,
    })
    .from(shopOrder)
    .where(inArray(shopOrder.id, orderIds));

  const purchaseIds: PurchaseId[] = [];
  const partyIds = new Set<LedgerPartyId>();
  const trackingByOrder = new Map<ShopOrderId, string[]>();
  const allTracking = new Set<string>();

  for (const order of orders) {
    partyIds.add(order.ledgerPartyId);
    if (order.linkedPurchaseId) purchaseIds.push(order.linkedPurchaseId);
    const tracking = extractShopTrackingNumbers(order.rawPayload);
    if (tracking.length > 0) {
      trackingByOrder.set(order.id, tracking);
      for (const t of tracking) allTracking.add(t);
    }
  }

  const partyList = [...partyIds];
  const trackingList = [...allTracking];
  const contentWindows = shopOrderContentMatchWindows(orders);
  // Dates bind as ISO text, as Drizzle binds them for this column.
  const windowRows = requestedRows(
    contentWindows.map((window) => ({
      party: window.ledgerPartyId,
      from: window.from.toISOString(),
      to: window.to.toISOString(),
    })),
    { party: "uuid", from: "timestamp", to: "timestamp" },
    "contentWindow",
  );

  const [byPurchase, byShipmentRows, byTrackingRows, windowEmails] =
    await Promise.all([
      loadEmailsByPurchaseIds(db, purchaseIds),
      q.execute<{
        shopOrderId: string;
        shortcode: string;
        subject: string | null;
      }>(sql`
        SELECT DISTINCT ON (ssc1."shopOrderId", e.id)
          ssc1."shopOrderId",
          e.shortcode,
          e.subject
        FROM "ShipmentSourceCapture" ssc1
        JOIN "ShipmentObservationCapture" soc1 ON soc1."captureId" = ssc1.id
        JOIN "ShipmentObservation" ob1 ON ob1.id = soc1."observationId"
        JOIN "ShipmentObservation" ob2 ON ob2."shipmentId" = ob1."shipmentId"
        JOIN "ShipmentObservationCapture" soc2 ON soc2."observationId" = ob2.id
        JOIN "ShipmentSourceCapture" ssc2 ON ssc2.id = soc2."captureId"
        JOIN "Email" e ON e.id = ssc2."emailId" AND ${notDeleted("e")}
        WHERE ssc1."shopOrderId" = ANY(${columnArrayParam(orderIds)})
        ORDER BY ssc1."shopOrderId", e.id, e."receivedAt" DESC
      `),
      trackingList.length > 0
        ? q.execute<{
            ledgerPartyId: string;
            shortcode: string;
            subject: string | null;
            trackingNumber: string;
          }>(sql`
            SELECT DISTINCT
              e."ledgerPartyId",
              e.shortcode,
              e.subject,
              tr."normalizedNumber" AS "trackingNumber"
            FROM "EmailTrackingRef" tr
            JOIN "Email" e ON e.id = tr."emailId" AND ${notDeleted("e")}
            WHERE ${emailTrackingRefMatchesSql(sql`tr."normalizedNumber"`, trackingList)}
              AND e."ledgerPartyId" = ANY(${columnArrayParam(partyList)})
          `)
        : Promise.resolve({ rows: [] }),
      contentWindows.length > 0
        ? q
            .select({
              id: emailTable.id,
              ledgerPartyId: emailTable.ledgerPartyId,
              shortcode: emailTable.shortcode,
              sender: emailTable.sender,
              subject: emailTable.subject,
              receivedAt: emailTable.receivedAt,
              classification: emailTable.classification,
              orderKeys: currentOrderKeys,
            })
            .from(emailTable)
            .where(
              and(
                notDeleted(emailTable),
                sql`EXISTS (SELECT 1 FROM ${windowRows.from} WHERE ${emailTable.ledgerPartyId} = ${windowRows.col("party")} AND ${emailTable.receivedAt} BETWEEN ${windowRows.col("from")} AND ${windowRows.col("to")})`,
              ),
            )
            .orderBy(desc(emailTable.receivedAt))
        : Promise.resolve([]),
    ]);

  const shipmentByOrder = new Map<ShopOrderId, EmailPill[]>();
  for (const row of byShipmentRows.rows) {
    const sid = parseEntityId("shopOrder", row.shopOrderId);
    const list = shipmentByOrder.get(sid) ?? [];
    list.push({
      id: parseShortcodeFor("email", row.shortcode),
      name: emailPillLabel(row.subject, row.shortcode),
    });
    shipmentByOrder.set(sid, list);
  }

  const trackingIndex = new Map<string, EmailPill[]>();
  for (const row of byTrackingRows.rows) {
    const key = `${row.ledgerPartyId}:${shipmentTrackingComparisonKey(row.trackingNumber)}`;
    const list = trackingIndex.get(key) ?? [];
    list.push({
      id: parseShortcodeFor("email", row.shortcode),
      name: emailPillLabel(row.subject, row.shortcode),
    });
    trackingIndex.set(key, list);
  }

  const emailsByParty = new Map<LedgerPartyId, typeof windowEmails>();
  for (const row of windowEmails) {
    const list = emailsByParty.get(row.ledgerPartyId) ?? [];
    list.push(row);
    emailsByParty.set(row.ledgerPartyId, list);
  }

  for (const order of orders) {
    const pills: EmailPill[] = [];
    const seen = new Set<string>();
    const append = (pill: EmailPill) => {
      if (seen.has(pill.id)) return;
      seen.add(pill.id);
      pills.push(pill);
    };

    if (order.linkedPurchaseId) {
      for (const pill of byPurchase.get(order.linkedPurchaseId) ?? [])
        append(pill);
    }
    for (const pill of shipmentByOrder.get(order.id) ?? []) append(pill);
    for (const num of trackingByOrder.get(order.id) ?? []) {
      for (const pill of trackingIndex.get(`${order.ledgerPartyId}:${num}`) ??
        [])
        append(pill);
    }
    if (order.placedAt) {
      for (const candidate of emailsByParty.get(order.ledgerPartyId) ?? []) {
        if (emailMatchesShopOrderContent(order, candidate)) {
          append({
            id: parseShortcodeFor("email", candidate.shortcode),
            name: emailPillLabel(candidate.subject, candidate.shortcode),
          });
        }
      }
    }
    out.set(order.id, pills);
  }

  return out;
}

/** Inverse batched loader: ShopOrder pills for a page of Gmail Emails. */
export async function loadShopOrdersByEmailIds(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<EmailId, ShopOrderPill[]>> {
  const emailIds = ids.map((id) => parseEntityId("email", id));
  const out = new Map<EmailId, ShopOrderPill[]>();
  if (emailIds.length === 0) return out;

  const q = unwrapDb(db);
  const emails = await q
    .select({
      id: emailTable.id,
      ledgerPartyId: emailTable.ledgerPartyId,
      sender: emailTable.sender,
      subject: emailTable.subject,
      receivedAt: emailTable.receivedAt,
      classification: emailTable.classification,
      orderKeys: currentOrderKeys,
      trackingKeys: emailTable.trackingKeys,
    })
    .from(emailTable)
    .where(inArray(emailTable.id, emailIds));

  const partyIds = new Set<LedgerPartyId>();
  const trackingByEmail = new Map<EmailId, string[]>();
  const allTracking = new Set<string>();
  let minReceivedMs = Number.POSITIVE_INFINITY;
  let maxReceivedMs = Number.NEGATIVE_INFINITY;

  for (const row of emails) {
    partyIds.add(row.ledgerPartyId);
    const tracking = extractEmailTrackingNumbers(row.trackingKeys);
    if (tracking.length > 0) {
      trackingByEmail.set(row.id, tracking);
      for (const t of tracking) allTracking.add(t);
    }
    if (row.receivedAt) {
      const ms = row.receivedAt.getTime();
      if (ms < minReceivedMs) minReceivedMs = ms;
      if (ms > maxReceivedMs) maxReceivedMs = ms;
    }
  }

  const partyList = [...partyIds];
  const trackingList = [...allTracking];

  const [byPurchaseRows, byShipmentRows, candidateShopOrders] =
    await Promise.all([
      q.execute<{
        emailId: string;
        shortcode: string;
        displayName: string;
      }>(sql`
        SELECT DISTINCT ON (epl."emailId", so.id)
          epl."emailId",
          so.shortcode,
          so."displayName"
        FROM "EmailPurchaseLink" epl
        JOIN "Email" e ON e.id = epl."emailId" AND ${notDeleted("e")}
        JOIN "Purchase" p ON p.id = epl."purchaseId" AND ${notDeleted("p")}
        LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
        JOIN "ShopOrder" so ON so."linkedPurchaseId" = epl."purchaseId"
          AND so."ledgerPartyId" = e."ledgerPartyId"
          AND ${notDeleted("so")}
        WHERE epl."emailId" = ANY(${columnArrayParam(emailIds)}::uuid[])
          AND ${boundEmailLinkSql()}
          AND ${purchaseOwnerMatchesPartySql({
            purchaserOverrideId: sql`p."purchaserOverrideId"`,
            accountPartyId: sql`account."ledgerPartyId"`,
            partyId: sql`e."ledgerPartyId"`,
          })}
        ORDER BY epl."emailId", so.id, so."placedAt" DESC NULLS LAST
      `),
      q.execute<{
        emailId: string;
        shortcode: string;
        displayName: string;
      }>(sql`
        SELECT DISTINCT ON (ssc1."emailId", so.id)
          ssc1."emailId",
          so.shortcode,
          so."displayName"
        FROM "ShipmentSourceCapture" ssc1
        JOIN "ShipmentObservationCapture" soc1 ON soc1."captureId" = ssc1.id
        JOIN "ShipmentObservation" ob1 ON ob1.id = soc1."observationId"
        JOIN "ShipmentObservation" ob2 ON ob2."shipmentId" = ob1."shipmentId"
        JOIN "ShipmentObservationCapture" soc2 ON soc2."observationId" = ob2.id
        JOIN "ShipmentSourceCapture" ssc2 ON ssc2.id = soc2."captureId"
        JOIN "ShopOrder" so ON so.id = ssc2."shopOrderId" AND ${notDeleted("so")}
        WHERE ssc1."emailId" = ANY(${columnArrayParam(emailIds)})
        ORDER BY ssc1."emailId", so.id, so."placedAt" DESC NULLS LAST
      `),
      partyList.length > 0 &&
      (Number.isFinite(minReceivedMs) || trackingList.length > 0)
        ? q
            .select({
              id: shopOrder.id,
              ledgerPartyId: shopOrder.ledgerPartyId,
              shortcode: shopOrder.shortcode,
              source: shopOrder.source,
              displayName: shopOrder.displayName,
              sellerName: shopOrder.sellerName,
              sellerDomain: shopOrder.sellerDomain,
              placedAt: shopOrder.placedAt,
              rawPayload: shopOrder.rawPayload,
            })
            .from(shopOrder)
            .where(
              and(
                notDeleted(shopOrder),
                inArray(shopOrder.ledgerPartyId, partyList),
                sql`(
                  ${
                    Number.isFinite(minReceivedMs)
                      ? sql`${shopOrder.placedAt} BETWEEN ${new Date(minReceivedMs - SUBJECT_AFTER_MS)} AND ${new Date(maxReceivedMs + SUBJECT_BEFORE_MS)}`
                      : sql`false`
                  }
                  OR ${
                    trackingList.length
                      ? sql`EXISTS (
                        SELECT 1
                        FROM jsonb_array_elements(CASE
                          WHEN jsonb_typeof(${shopOrder.rawPayload}->'fulfillment'->'events') = 'array'
                          THEN ${shopOrder.rawPayload}->'fulfillment'->'events'
                          ELSE '[]'::jsonb END) event
                        WHERE ${shipmentTrackingComparisonKeySql(sql`event->>'tracking_number'`)}
                          = ANY(${textArrayParam(trackingList)})
                      )`
                      : sql`false`
                  }
                )`,
              ),
            )
            .orderBy(desc(shopOrder.placedAt))
        : Promise.resolve([]),
    ]);

  const purchaseByEmail = new Map<EmailId, ShopOrderPill[]>();
  for (const row of byPurchaseRows.rows) {
    const eid = parseEntityId("email", row.emailId);
    const list = purchaseByEmail.get(eid) ?? [];
    list.push({
      id: parseShortcodeFor("shopOrder", row.shortcode),
      name: row.displayName,
    });
    purchaseByEmail.set(eid, list);
  }

  const shipmentByEmail = new Map<EmailId, ShopOrderPill[]>();
  for (const row of byShipmentRows.rows) {
    const eid = parseEntityId("email", row.emailId);
    const list = shipmentByEmail.get(eid) ?? [];
    list.push({
      id: parseShortcodeFor("shopOrder", row.shortcode),
      name: row.displayName,
    });
    shipmentByEmail.set(eid, list);
  }

  const shopByTracking = new Map<string, ShopOrderPill[]>();
  const shopByParty = new Map<LedgerPartyId, typeof candidateShopOrders>();
  for (const order of candidateShopOrders) {
    const list = shopByParty.get(order.ledgerPartyId) ?? [];
    list.push(order);
    shopByParty.set(order.ledgerPartyId, list);
    for (const num of extractShopTrackingNumbers(order.rawPayload)) {
      const key = `${order.ledgerPartyId}:${num}`;
      const existing = shopByTracking.get(key) ?? [];
      existing.push({
        id: parseShortcodeFor("shopOrder", order.shortcode),
        name: order.displayName,
      });
      shopByTracking.set(key, existing);
    }
  }

  for (const emailRow of emails) {
    const pills: ShopOrderPill[] = [];
    const seen = new Set<string>();
    const append = (pill: ShopOrderPill) => {
      if (seen.has(pill.id)) return;
      seen.add(pill.id);
      pills.push(pill);
    };

    for (const pill of purchaseByEmail.get(emailRow.id) ?? []) append(pill);
    for (const pill of shipmentByEmail.get(emailRow.id) ?? []) append(pill);
    for (const num of trackingByEmail.get(emailRow.id) ?? []) {
      for (const pill of shopByTracking.get(
        `${emailRow.ledgerPartyId}:${num}`,
      ) ?? [])
        append(pill);
    }
    for (const order of shopByParty.get(emailRow.ledgerPartyId) ?? []) {
      if (emailMatchesShopOrderContent(order, emailRow)) {
        append({
          id: parseShortcodeFor("shopOrder", order.shortcode),
          name: order.displayName,
        });
      }
    }
    out.set(emailRow.id, pills);
  }

  return out;
}

/**
 * Resolves a unique live Purchase for an unlinked Shop email lead by matching
 * it to the member's Gmail Emails (via tracking number or seller + title/time)
 * and following those Emails' accepted/linked Purchase associations or exact
 * order keys.
 */
export async function findPurchaseForShopOrderViaEmails(
  db: Database | DrizzleTransaction,
  input: {
    ledgerPartyId: LedgerPartyId;
    vendorId: VendorId | null;
    source: string;
    displayName: string;
    sellerName: string | null;
    sellerDomain: string | null;
    placedAt: Date | null;
    rawPayload: unknown;
  },
): Promise<PurchaseId | null> {
  const q = unwrapDb(db);
  const trackingNums = extractShopTrackingNumbers(input.rawPayload);

  const [trackingEmails, windowEmails] = await Promise.all([
    trackingNums.length > 0
      ? q
          .selectDistinct({ id: emailTable.id, orderKeys: currentOrderKeys })
          .from(emailTrackingRef)
          .innerJoin(emailTable, eq(emailTable.id, emailTrackingRef.emailId))
          .where(
            and(
              notDeleted(emailTable),
              eq(emailTable.ledgerPartyId, input.ledgerPartyId),
              emailTrackingRefMatchesSql(
                sql`${emailTrackingRef.normalizedNumber}`,
                trackingNums,
              ),
            ),
          )
      : Promise.resolve([]),
    input.placedAt
      ? q
          .select({
            id: emailTable.id,
            sender: emailTable.sender,
            subject: emailTable.subject,
            receivedAt: emailTable.receivedAt,
            classification: emailTable.classification,
            orderKeys: currentOrderKeys,
          })
          .from(emailTable)
          .where(
            and(
              notDeleted(emailTable),
              eq(emailTable.ledgerPartyId, input.ledgerPartyId),
              gte(
                emailTable.receivedAt,
                new Date(input.placedAt.getTime() - SUBJECT_BEFORE_MS),
              ),
              lte(
                emailTable.receivedAt,
                new Date(input.placedAt.getTime() + SUBJECT_AFTER_MS),
              ),
            ),
          )
      : Promise.resolve([]),
  ]);

  const matchedEmailIds = new Set<EmailId>();
  const matchedOrderKeys = new Set<string>();
  const collectOrderKeys = (raw: unknown) => {
    for (const key of orderKeysSchema.safeParse(raw).data ?? []) {
      const normalized = normalizeOrderKey(key);
      if (normalized) matchedOrderKeys.add(normalized);
    }
  };

  for (const row of trackingEmails) {
    matchedEmailIds.add(row.id);
    collectOrderKeys(row.orderKeys);
  }
  for (const row of windowEmails) {
    if (emailMatchesShopOrderContent(input, row)) {
      matchedEmailIds.add(row.id);
      collectOrderKeys(row.orderKeys);
    }
  }

  if (matchedEmailIds.size === 0) return null;

  const candidatePurchaseIds = new Set<PurchaseId>();

  // 1. Follow relational Email -> Purchase associations (accepted + linked)
  const assocRows = await q.execute<{ purchaseId: string }>(sql`
    SELECT DISTINCT p.id AS "purchaseId"
    FROM "EmailPurchaseLink" epl
    JOIN "Email" e ON e.id = epl."emailId" AND ${notDeleted("e")}
    JOIN "Purchase" p ON p.id = epl."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE epl."emailId" = ANY(${columnArrayParam([...matchedEmailIds])}::uuid[])
      AND ${boundEmailLinkSql()}
      AND ${purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`e."ledgerPartyId"`,
      })}
      ${input.vendorId ? sql`AND p."vendorId" = ${input.vendorId}::uuid` : sql``}
  `);
  for (const row of assocRows.rows) {
    candidatePurchaseIds.add(parseEntityId("purchase", row.purchaseId));
  }

  // 2. Fall back to exact normalized orderId match from the matched Emails' orderKeys
  if (candidatePurchaseIds.size === 0 && matchedOrderKeys.size > 0) {
    const byOrderKey = await q
      .select({ id: purchase.id, orderId: purchase.orderId })
      .from(purchase)
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          notDeleted(vendorAccount),
        ),
      )
      .where(
        and(
          notDeleted(purchase),
          input.vendorId ? eq(purchase.vendorId, input.vendorId) : undefined,
          purchaseOwnerMatchesPartySql({
            purchaserOverrideId: purchase.purchaserOverrideId,
            accountPartyId: vendorAccount.ledgerPartyId,
            partyId: sql`${input.ledgerPartyId}::uuid`,
          }),
          vendorOrderIdsSql(purchase.orderId, [...matchedOrderKeys]),
        ),
      )
      .limit(2);
    for (const row of byOrderKey) {
      candidatePurchaseIds.add(row.id);
    }
  }

  return candidatePurchaseIds.size === 1
    ? ([...candidatePurchaseIds][0] ?? null)
    : null;
}
