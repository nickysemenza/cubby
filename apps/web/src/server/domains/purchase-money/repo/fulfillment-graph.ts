import { emailPurchaseLinkState } from "@cubby/schemas/email-fields";
import {
  parseEntityId,
  type EmailId,
  type LedgerPartyId,
  type PurchaseId,
  type ShipmentId,
  type ShopOrderId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  isTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  email,
  orderMail,
  orderMailEvent,
  purchase,
  shipment,
  shopOrder,
  vendorAccount,
} from "~/server/db/schema";
import {
  emailAutomaticBindingsSql,
  emailLinkDecisionsForEmailSql,
} from "~/server/domains/email/repo/email-decision-sql";
import { normalizeOrderKey } from "~/server/domains/purchase-money/policy/order-identity";
import { acceptedOrdersForEmailSql } from "~/server/domains/purchase-money/repo/accepted-order-read";
import {
  purchaseOwnerMatchesPartySql,
  type PurchaseOwnerMatchMode,
} from "~/server/domains/purchase-money/repo/fulfillment-owner-sql";
import { matchingOrderIdSql } from "~/server/domains/purchase-money/repo/order-identity-sql";
import { recordChange } from "~/server/generic/changes/repo/change";
import { changed } from "~/server/kernel/api";

export { purchaseOwnerMatchesPartySql, type PurchaseOwnerMatchMode };

/** Pure TS companion to {@link purchaseOwnerMatchesPartySql}. */
export function purchaseOwnerMatchesParty(input: {
  purchaserOverrideId: string | null | undefined;
  accountPartyId: string | null | undefined;
  partyId: string;
  mode?: PurchaseOwnerMatchMode;
}): boolean {
  const effectiveOwner =
    input.purchaserOverrideId ?? input.accountPartyId ?? null;
  if (input.mode === "requireKnownOwner") {
    return effectiveOwner === input.partyId;
  }
  return effectiveOwner === null || effectiveOwner === input.partyId;
}

const normalizeTrackingNumber = (raw: string): string =>
  raw.replace(/[^A-Za-z0-9]/gu, "").toUpperCase();

const emailOrderKeysSchema = z.array(z.string());

const shopPayloadOrderIdSchema = z.object({
  merchant_order_id: z.union([z.string(), z.number().int()]).nullish(),
  order_number: z.union([z.string(), z.number().int()]).nullish(),
});

export const extractShopPayloadOrderId = (
  rawPayload: unknown,
): string | null => {
  const parsed = shopPayloadOrderIdSchema.safeParse(rawPayload);
  if (!parsed.success) return null;
  const raw = parsed.data.merchant_order_id ?? parsed.data.order_number;
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  return text.length > 0 ? text : null;
};

export interface ShopOrderBridgeCandidate {
  shipmentId: ShipmentId;
  purchaseId: PurchaseId;
  purchaseVendorId: VendorId | null;
  trackingNumber: string | null;
}

/**
 * Pure selection rule for {@link findPurchaseForShopOrderViaShipment}:
 * partitions Shipment -> Purchase candidates into direct matches
 * ((a) same non-null vendorId, or (b) either vendorId is null) vs
 * vendor-mismatched candidates needing (c) shared-Email confirmation, and
 * resolves a unique PurchaseId or `null` on ambiguity.
 */
export function selectShopOrderBridgePurchase(input: {
  shopOrderVendorId: VendorId | null;
  candidates: readonly ShopOrderBridgeCandidate[];
  confirmedShipmentPurchasePairs?: ReadonlySet<string>;
}): {
  matchedPurchaseId: PurchaseId | null;
  unconfirmedVendorMismatches: Array<{
    shipmentId: ShipmentId;
    purchaseId: PurchaseId;
    normalizedTracking: string | null;
  }>;
} {
  const matchedPurchaseIds = new Set<PurchaseId>();
  const unconfirmedVendorMismatches: Array<{
    shipmentId: ShipmentId;
    purchaseId: PurchaseId;
    normalizedTracking: string | null;
  }> = [];

  for (const row of input.candidates) {
    const sameVendor =
      row.purchaseVendorId !== null &&
      input.shopOrderVendorId !== null &&
      row.purchaseVendorId === input.shopOrderVendorId;
    const eitherVendorNull =
      row.purchaseVendorId === null || input.shopOrderVendorId === null;

    if (sameVendor || eitherVendorNull) {
      matchedPurchaseIds.add(row.purchaseId);
      continue;
    }

    if (
      input.confirmedShipmentPurchasePairs?.has(
        `${row.shipmentId}:${row.purchaseId}`,
      )
    ) {
      matchedPurchaseIds.add(row.purchaseId);
      continue;
    }

    const normalized = row.trackingNumber
      ? normalizeTrackingNumber(row.trackingNumber)
      : "";
    unconfirmedVendorMismatches.push({
      shipmentId: row.shipmentId,
      purchaseId: row.purchaseId,
      normalizedTracking: normalized.length >= 8 ? normalized : null,
    });
  }

  return {
    matchedPurchaseId:
      matchedPurchaseIds.size === 1
        ? ([...matchedPurchaseIds][0] ?? null)
        : null,
    unconfirmedVendorMismatches,
  };
}

/**
 * Direct Email -> Purchase association predicate for a correlated `"Email"` row
 * without traversing Shipments (avoids circularity in Shipment-bridge checks).
 */
const directEmailPurchaseAssociationsSql = (): SQL => sql`
  SELECT p.id AS "purchaseId"
  FROM ${acceptedOrdersForEmailSql(sql`"Email".id`, sql`"Email"."ledgerPartyId"`)} accepted
  JOIN "Purchase" p ON p.id = accepted."boundPurchaseId" AND ${notDeleted("p")}
  LEFT JOIN "VendorAccount" account
    ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
  WHERE ${purchaseOwnerMatchesPartySql({
    purchaserOverrideId: sql`p."purchaserOverrideId"`,
    accountPartyId: sql`account."ledgerPartyId"`,
    partyId: sql`"Email"."ledgerPartyId"`,
    mode: "allowUnowned",
  })}
  UNION
  SELECT p.id AS "purchaseId"
  FROM ${emailLinkDecisionsForEmailSql(sql`"Email".id`)} decision
  JOIN "Purchase" p ON p.id = decision."purchaseId" AND ${notDeleted("p")}
  LEFT JOIN "VendorAccount" account
    ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
  WHERE decision."emailId" = "Email".id
    AND decision.active
    AND decision.decision = ${emailPurchaseLinkState.enum.linked}
    AND ${purchaseOwnerMatchesPartySql({
      purchaserOverrideId: sql`p."purchaserOverrideId"`,
      accountPartyId: sql`account."ledgerPartyId"`,
      partyId: sql`"Email"."ledgerPartyId"`,
      mode: "allowUnowned",
    })}
  UNION
  SELECT p.id AS "purchaseId"
  FROM ${emailAutomaticBindingsSql(sql`binding."scopeKey" = "Email".id::text`)} bound
  JOIN "Purchase" p ON p.id = bound."purchaseId" AND ${notDeleted("p")}
  LEFT JOIN "VendorAccount" account
    ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
  WHERE ${purchaseOwnerMatchesPartySql({
    purchaserOverrideId: sql`p."purchaserOverrideId"`,
    accountPartyId: sql`account."ledgerPartyId"`,
    partyId: sql`"Email"."ledgerPartyId"`,
    mode: "allowUnowned",
  })}
`;

export interface ShopOrderShipmentBridgeInput {
  id: ShopOrderId;
  ledgerPartyId: LedgerPartyId;
  vendorId: VendorId | null;
}

/**
 * Resolves a unique live `Purchase` for a `ShopOrder` via shared live `Shipment`
 * rows (`ShopOrder <- ShipmentSourceCapture -> ShipmentObservation -> Shipment -> Purchase`).
 *
 * A candidate Purchase matches when party ownership does not conflict AND ANY of:
 * (a) `purchase.vendorId === shopOrderRow.vendorId` (both non-null), OR
 * (b) either `purchase.vendorId` or `shopOrderRow.vendorId` is `null`, OR
 * (c) a shared live `Email` owned by the same party confirms both (associated
 *     with the Purchase via accepted source / active link decision / automatic
 *     binding AND attached to the Shipment's captures or tracking number).
 *
 * Returns `null` when multiple distinct Purchases match ambiguously.
 */
export async function findPurchaseForShopOrderViaShipment(
  db: RepositoryQueryInput,
  shopOrderRow: ShopOrderShipmentBridgeInput,
): Promise<PurchaseId | null> {
  const q = repositoryQueries(db);
  const candidates = await q.execute<{
    shipmentId: string;
    purchaseId: string;
    purchaseVendorId: string | null;
    trackingNumber: string | null;
  }>(sql`
    WITH order_shipments AS (
      SELECT ob."shipmentId"
      FROM "ShipmentSourceCapture" ssc
      JOIN "ShipmentObservationCapture" soc ON soc."captureId" = ssc.id
      JOIN "ShipmentObservation" ob ON ob.id = soc."observationId"
      WHERE ssc."shopOrderId" = ${shopOrderRow.id}::uuid
      UNION
      SELECT ob."shipmentId"
      FROM "ShipmentSourceCapture" ssc
      JOIN "ShipmentObservation" ob ON ob."sourceCaptureId" = ssc.id
      WHERE ssc."shopOrderId" = ${shopOrderRow.id}::uuid
    )
    SELECT DISTINCT
      s.id AS "shipmentId",
      p.id AS "purchaseId",
      p."vendorId" AS "purchaseVendorId",
      s."trackingNumber" AS "trackingNumber"
    FROM order_shipments os
    JOIN "Shipment" s ON s.id = os."shipmentId" AND ${notDeleted("s")}
    JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" account
      ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE s."purchaseId" IS NOT NULL
      AND ${purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`${shopOrderRow.ledgerPartyId}::uuid`,
        mode: "allowUnowned",
      })}
  `);

  if (candidates.rows.length === 0) return null;

  const parsedCandidates: ShopOrderBridgeCandidate[] = candidates.rows.map(
    (row) => ({
      shipmentId: parseEntityId("shipment", row.shipmentId),
      purchaseId: parseEntityId("purchase", row.purchaseId),
      purchaseVendorId: row.purchaseVendorId
        ? parseEntityId("vendor", row.purchaseVendorId)
        : null,
      trackingNumber: row.trackingNumber,
    }),
  );

  const initial = selectShopOrderBridgePurchase({
    shopOrderVendorId: shopOrderRow.vendorId,
    candidates: parsedCandidates,
  });

  if (initial.unconfirmedVendorMismatches.length === 0) {
    return initial.matchedPurchaseId;
  }

  const vendorMismatchCandidates = initial.unconfirmedVendorMismatches;
  const shipmentIds = [
    ...new Set(vendorMismatchCandidates.map((c) => c.shipmentId)),
  ];
  const purchaseIds = [
    ...new Set(vendorMismatchCandidates.map((c) => c.purchaseId)),
  ];
  const trackingNums = [
    ...new Set(
      vendorMismatchCandidates.flatMap((c) =>
        c.normalizedTracking ? [c.normalizedTracking] : [],
      ),
    ),
  ];

  // Confirm vendor-mismatched candidates via a shared live Email linked to
  // the Purchase AND attached to the Shipment (or carrying its tracking number).
  const confirmedByCapture = await q.execute<{
    shipmentId: string;
    purchaseId: string;
  }>(sql`
    WITH ship_emails AS (
      SELECT DISTINCT ob."shipmentId", ssc."emailId"
      FROM "ShipmentObservation" ob
      JOIN "ShipmentObservationCapture" soc ON soc."observationId" = ob.id
      JOIN "ShipmentSourceCapture" ssc ON ssc.id = soc."captureId"
      WHERE ob."shipmentId" = ANY(${uuidArrayParam(shipmentIds)})
        AND ssc."emailId" IS NOT NULL
      UNION
      SELECT DISTINCT ob."shipmentId", ssc."emailId"
      FROM "ShipmentObservation" ob
      JOIN "ShipmentSourceCapture" ssc ON ssc.id = ob."sourceCaptureId"
      WHERE ob."shipmentId" = ANY(${uuidArrayParam(shipmentIds)})
        AND ssc."emailId" IS NOT NULL
    )
    SELECT DISTINCT
      se."shipmentId",
      assoc."purchaseId"
    FROM ship_emails se
    JOIN "Email" ON "Email".id = se."emailId" AND ${notDeleted("Email")}
    CROSS JOIN LATERAL (${directEmailPurchaseAssociationsSql()}) assoc
    WHERE "Email"."ledgerPartyId" = ${shopOrderRow.ledgerPartyId}::uuid
      AND assoc."purchaseId" = ANY(${uuidArrayParam(purchaseIds)})
  `);

  const confirmedPairs = new Set(
    confirmedByCapture.rows.map((r) => `${r.shipmentId}:${r.purchaseId}`),
  );

  if (trackingNums.length > 0) {
    const confirmedByTracking = await q.execute<{
      trackingNumber: string;
      purchaseId: string;
    }>(sql`
      SELECT DISTINCT
        upper(regexp_replace(coalesce(tk->>'number', ''), '[^A-Za-z0-9]', '', 'g')) AS "trackingNumber",
        assoc."purchaseId"
      FROM "Email"
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof("Email"."trackingKeys") = 'array' THEN "Email"."trackingKeys" ELSE '[]'::jsonb END
      ) tk
      CROSS JOIN LATERAL (${directEmailPurchaseAssociationsSql()}) assoc
      WHERE ${notDeleted("Email")}
        AND "Email"."ledgerPartyId" = ${shopOrderRow.ledgerPartyId}::uuid
        AND upper(regexp_replace(coalesce(tk->>'number', ''), '[^A-Za-z0-9]', '', 'g')) = ANY(${textArrayParam(trackingNums)})
        AND assoc."purchaseId" = ANY(${uuidArrayParam(purchaseIds)})
    `);
    for (const hit of confirmedByTracking.rows) {
      for (const candidate of vendorMismatchCandidates) {
        if (
          candidate.normalizedTracking === hit.trackingNumber &&
          candidate.purchaseId === hit.purchaseId
        ) {
          confirmedPairs.add(`${candidate.shipmentId}:${candidate.purchaseId}`);
        }
      }
    }
  }

  return selectShopOrderBridgePurchase({
    shopOrderVendorId: shopOrderRow.vendorId,
    candidates: parsedCandidates,
    confirmedShipmentPurchasePairs: confirmedPairs,
  }).matchedPurchaseId;
}

interface ShipmentOrderPurchaseLookup {
  orderId: string;
  vendorId: VendorId | null;
  ownerIds: readonly LedgerPartyId[];
}

/**
 * Resolves a strictly unique live `Purchase` for an explicit `orderId`
 * (optionally narrowed by `vendorId`) when owner evidence does not conflict.
 *
 * Counts ALL live Purchases matching `(vendorId?, orderId)` before checking
 * party ownership so another member's equal order is ambiguity, never a
 * filtered-out rival.
 */
async function findUniquePurchaseForShipmentOrder(
  db: RepositoryQueryInput,
  input: ShipmentOrderPurchaseLookup,
): Promise<PurchaseId | null> {
  if (!normalizeOrderKey(input.orderId)) return null;
  const q = repositoryQueries(db);
  const matches = await q
    .select({
      id: purchase.id,
      purchaserOverrideId: purchase.purchaserOverrideId,
      accountPartyId: vendorAccount.ledgerPartyId,
    })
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
        matchingOrderIdSql(purchase.orderId, sql`${input.orderId}::text`),
        input.vendorId ? eq(purchase.vendorId, input.vendorId) : undefined,
      ),
    )
    .limit(2);

  if (matches.length !== 1) return null;
  const match = matches[0]!;
  for (const ownerId of input.ownerIds) {
    if (
      !purchaseOwnerMatchesParty({
        purchaserOverrideId: match.purchaserOverrideId,
        accountPartyId: match.accountPartyId,
        partyId: ownerId,
        mode: "allowUnowned",
      })
    ) {
      return null;
    }
  }
  return match.id;
}

export interface ResolvedShipmentPurchase {
  purchaseId: PurchaseId;
  orderId: string | null;
}

/**
 * Inspects an unlinked, unreviewed live `Shipment` and all of its attached
 * `ShipmentSourceCapture`s (`Email` and `ShopOrder`) to resolve a unique live
 * `Purchase` from:
 * 1. An attached live `ShopOrder.linkedPurchaseId` (unique and owner-compatible), OR
 * 2. A unique normalized merchant `orderId` (from `Shipment.orderId`, attached
 *    `Email.orderKeys` / `OrderMailEvent.orderId`, or `ShopOrder.rawPayload`)
 *    plus consistent `vendorId` (exact `(vendorId, orderId)` match, or
 *    unambiguous live `Purchase.orderId` when no vendor is attributed yet).
 */
export async function resolveShipmentPurchaseFromSources(
  db: RepositoryQueryInput,
  shipmentId: ShipmentId,
  options?: { extraOrderIds?: readonly string[] },
): Promise<ResolvedShipmentPurchase | null> {
  const q = repositoryQueries(db);
  const [shipmentRow] = await q
    .select({
      id: shipment.id,
      orderId: shipment.orderId,
      purchaseId: shipment.purchaseId,
      purchaseAssociationReviewed: shipment.purchaseAssociationReviewed,
    })
    .from(shipment)
    .where(and(eq(shipment.id, shipmentId), notDeleted(shipment)))
    .limit(1);

  if (
    !shipmentRow ||
    shipmentRow.purchaseId !== null ||
    shipmentRow.purchaseAssociationReviewed
  ) {
    return null;
  }

  const captures = await q.execute<{
    emailId: string | null;
    shopOrderId: string | null;
  }>(sql`
    SELECT DISTINCT ssc."emailId", ssc."shopOrderId"
    FROM "ShipmentObservation" ob
    JOIN "ShipmentObservationCapture" soc ON soc."observationId" = ob.id
    JOIN "ShipmentSourceCapture" ssc ON ssc.id = soc."captureId"
    WHERE ob."shipmentId" = ${shipmentId}::uuid
    UNION
    SELECT DISTINCT ssc."emailId", ssc."shopOrderId"
    FROM "ShipmentObservation" ob
    JOIN "ShipmentSourceCapture" ssc ON ssc.id = ob."sourceCaptureId"
    WHERE ob."shipmentId" = ${shipmentId}::uuid
  `);

  const emailIds = [
    ...new Set(
      captures.rows.flatMap((row) =>
        row.emailId ? [parseEntityId("email", row.emailId)] : [],
      ),
    ),
  ];
  const shopOrderIds = [
    ...new Set(
      captures.rows.flatMap((row) =>
        row.shopOrderId ? [parseEntityId("shopOrder", row.shopOrderId)] : [],
      ),
    ),
  ];

  const [emailRows, shopRows] = await Promise.all([
    emailIds.length
      ? q
          .select({
            id: email.id,
            ledgerPartyId: email.ledgerPartyId,
            orderKeys: email.orderKeys,
            orderMailId: email.orderMailId,
            vendorId: orderMail.vendorId,
          })
          .from(email)
          .leftJoin(orderMail, eq(orderMail.id, email.orderMailId))
          .where(and(inArray(email.id, emailIds), notDeleted(email)))
      : Promise.resolve([]),
    shopOrderIds.length
      ? q
          .select({
            id: shopOrder.id,
            ledgerPartyId: shopOrder.ledgerPartyId,
            vendorId: shopOrder.vendorId,
            linkedPurchaseId: shopOrder.linkedPurchaseId,
            rawPayload: shopOrder.rawPayload,
          })
          .from(shopOrder)
          .where(
            and(inArray(shopOrder.id, shopOrderIds), notDeleted(shopOrder)),
          )
      : Promise.resolve([]),
  ]);

  const ownerIds = [
    ...new Set<LedgerPartyId>([
      ...emailRows.map((row) => row.ledgerPartyId),
      ...shopRows.map((row) => row.ledgerPartyId),
    ]),
  ];

  // 1. If attached ShopOrders already point to a single live Purchase whose
  // owner does not conflict with any source on this Shipment, adopt it.
  const linkedFromShop = [
    ...new Set(
      shopRows.flatMap((row) =>
        row.linkedPurchaseId ? [row.linkedPurchaseId] : [],
      ),
    ),
  ];
  if (linkedFromShop.length === 1) {
    const [target] = await q
      .select({
        id: purchase.id,
        purchaserOverrideId: purchase.purchaserOverrideId,
        accountPartyId: vendorAccount.ledgerPartyId,
      })
      .from(purchase)
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          notDeleted(vendorAccount),
        ),
      )
      .where(and(eq(purchase.id, linkedFromShop[0]!), notDeleted(purchase)))
      .limit(1);
    if (
      target &&
      ownerIds.every((ownerId) =>
        purchaseOwnerMatchesParty({
          purchaserOverrideId: target.purchaserOverrideId,
          accountPartyId: target.accountPartyId,
          partyId: ownerId,
          mode: "allowUnowned",
        }),
      )
    ) {
      return { purchaseId: target.id, orderId: null };
    }
  }

  // 2. Collect explicit merchant orderId and vendorId from Shipment + captures.
  const orderMailIds = [
    ...new Set(
      emailRows.flatMap((row) => (row.orderMailId ? [row.orderMailId] : [])),
    ),
  ];
  const eventRows = orderMailIds.length
    ? await q
        .select({ orderId: orderMailEvent.orderId })
        .from(orderMailEvent)
        .where(
          and(
            inArray(orderMailEvent.orderMailId, orderMailIds),
            isNull(orderMailEvent.supersededAt),
          ),
        )
    : [];

  const orderByNormalized = new Map<string, string>();
  const recordOrderCandidate = (raw: string | null | undefined) => {
    if (!raw) return;
    const key = normalizeOrderKey(raw);
    if (key && !orderByNormalized.has(key)) orderByNormalized.set(key, raw);
  };

  recordOrderCandidate(shipmentRow.orderId);
  for (const extra of options?.extraOrderIds ?? []) {
    recordOrderCandidate(extra);
  }
  for (const row of emailRows) {
    const parsedKeys = emailOrderKeysSchema.safeParse(row.orderKeys).data ?? [];
    // Only take unambiguous single-order Emails into Shipment-level order identity.
    const uniqueEmailKeys = new Set(
      parsedKeys.map((k) => normalizeOrderKey(k)).filter(Boolean),
    );
    if (uniqueEmailKeys.size === 1) {
      recordOrderCandidate(parsedKeys.find((k) => normalizeOrderKey(k)));
    }
  }
  for (const row of eventRows) {
    recordOrderCandidate(row.orderId);
  }
  for (const row of shopRows) {
    recordOrderCandidate(extractShopPayloadOrderId(row.rawPayload));
  }

  if (orderByNormalized.size !== 1) return null;
  const resolvedOrderId = [...orderByNormalized.values()][0]!;

  const vendorIds = [
    ...new Set<VendorId>([
      ...emailRows.flatMap((row) => (row.vendorId ? [row.vendorId] : [])),
      ...shopRows.flatMap((row) => (row.vendorId ? [row.vendorId] : [])),
    ]),
  ];
  if (vendorIds.length > 1) return null;

  const purchaseId = await findUniquePurchaseForShipmentOrder(db, {
    orderId: resolvedOrderId,
    vendorId: vendorIds[0] ?? null,
    ownerIds,
  });
  if (!purchaseId) return null;
  return { purchaseId, orderId: resolvedOrderId };
}

/**
 * Finds all live `Email` IDs attached to the given `ShopOrder`s (via shared
 * `Shipment`s) and/or `Shipment`s.
 */
async function findEmailIdsForFulfillmentLinks(
  db: RepositoryQueryInput,
  input: {
    shopOrderIds?: readonly ShopOrderId[];
    shipmentIds?: readonly ShipmentId[];
  },
): Promise<EmailId[]> {
  const shopOrderIds = [...new Set(input.shopOrderIds ?? [])];
  const shipmentIds = [...new Set(input.shipmentIds ?? [])];
  if (shopOrderIds.length === 0 && shipmentIds.length === 0) return [];

  const q = repositoryQueries(db);
  const branches: SQL[] = [];

  if (shipmentIds.length > 0) {
    branches.push(sql`
      SELECT ssc."emailId"
      FROM "ShipmentObservation" ob
      JOIN "ShipmentObservationCapture" soc ON soc."observationId" = ob.id
      JOIN "ShipmentSourceCapture" ssc ON ssc.id = soc."captureId"
      WHERE ob."shipmentId" = ANY(${uuidArrayParam(shipmentIds)})
        AND ssc."emailId" IS NOT NULL
      UNION
      SELECT ssc."emailId"
      FROM "ShipmentObservation" ob
      JOIN "ShipmentSourceCapture" ssc ON ssc.id = ob."sourceCaptureId"
      WHERE ob."shipmentId" = ANY(${uuidArrayParam(shipmentIds)})
        AND ssc."emailId" IS NOT NULL
      UNION
      SELECT e_tk.id AS "emailId"
      FROM "Shipment" s_tk
      JOIN "Email" e_tk
        ON e_tk.status = ${emailStatus.enum.unsettled}
       AND ${notDeleted("e_tk")}
       AND jsonb_typeof(e_tk."trackingKeys") = 'array'
       AND jsonb_array_length(e_tk."trackingKeys") > 0
      CROSS JOIN LATERAL jsonb_array_elements(e_tk."trackingKeys") AS tk(entry)
      WHERE s_tk.id = ANY(${uuidArrayParam(shipmentIds)})
        AND ${notDeleted("s_tk")}
        AND NULLIF(BTRIM(s_tk."trackingNumber"), '') IS NOT NULL
        AND NULLIF(BTRIM(tk.entry->>'number'), '') = s_tk."trackingNumber"
    `);
  }

  if (shopOrderIds.length > 0) {
    branches.push(sql`
      WITH shop_ship AS (
        SELECT ob."shipmentId"
        FROM "ShipmentSourceCapture" ssc
        JOIN "ShipmentObservationCapture" soc ON soc."captureId" = ssc.id
        JOIN "ShipmentObservation" ob ON ob.id = soc."observationId"
        WHERE ssc."shopOrderId" = ANY(${uuidArrayParam(shopOrderIds)})
        UNION
        SELECT ob."shipmentId"
        FROM "ShipmentSourceCapture" ssc
        JOIN "ShipmentObservation" ob ON ob."sourceCaptureId" = ssc.id
        WHERE ssc."shopOrderId" = ANY(${uuidArrayParam(shopOrderIds)})
      )
      SELECT ssc."emailId"
      FROM shop_ship
      JOIN "ShipmentObservation" ob ON ob."shipmentId" = shop_ship."shipmentId"
      JOIN "ShipmentObservationCapture" soc ON soc."observationId" = ob.id
      JOIN "ShipmentSourceCapture" ssc ON ssc.id = soc."captureId"
      WHERE ssc."emailId" IS NOT NULL
      UNION
      SELECT ssc."emailId"
      FROM shop_ship
      JOIN "ShipmentObservation" ob ON ob."shipmentId" = shop_ship."shipmentId"
      JOIN "ShipmentSourceCapture" ssc ON ssc.id = ob."sourceCaptureId"
      WHERE ssc."emailId" IS NOT NULL
      UNION
      SELECT e_tk.id AS "emailId"
      FROM shop_ship
      JOIN "Shipment" s_tk ON s_tk.id = shop_ship."shipmentId" AND ${notDeleted("s_tk")}
      JOIN "Email" e_tk
        ON e_tk.status = ${emailStatus.enum.unsettled}
       AND ${notDeleted("e_tk")}
       AND jsonb_typeof(e_tk."trackingKeys") = 'array'
       AND jsonb_array_length(e_tk."trackingKeys") > 0
      CROSS JOIN LATERAL jsonb_array_elements(e_tk."trackingKeys") AS tk(entry)
      WHERE NULLIF(BTRIM(s_tk."trackingNumber"), '') IS NOT NULL
        AND NULLIF(BTRIM(tk.entry->>'number'), '') = s_tk."trackingNumber"
    `);
  }

  const rows = await q.execute<{ emailId: string }>(sql`
    SELECT DISTINCT e.id AS "emailId"
    FROM (${sql.join(branches, sql` UNION `)}) candidate
    JOIN "Email" e ON e.id = candidate."emailId" AND ${notDeleted("e")}
  `);

  return rows.rows.map((row) => parseEntityId("email", row.emailId));
}

/**
 * Dirties `emailState` scopes for all live `Email`s connected to the updated
 * `ShopOrder`(s) and/or `Shipment`(s) so shipping/order emails settle immediately.
 */
export async function dirtyEmailStatesForFulfillmentLink(
  db: Database | DrizzleTransaction,
  input: {
    shopOrderIds?: readonly ShopOrderId[];
    shipmentIds?: readonly ShipmentId[];
  },
): Promise<EmailId[]> {
  const shopOrderIds = [...new Set(input.shopOrderIds ?? [])];
  const shipmentIds = [...new Set(input.shipmentIds ?? [])];
  if (shopOrderIds.length === 0 && shipmentIds.length === 0) return [];

  const emailIds = await findEmailIdsForFulfillmentLinks(db, {
    shopOrderIds,
    shipmentIds,
  });
  const discovers = emailIds.map((id) => ({
    kind: "emailState" as const,
    key: id,
  }));

  const targetDb = isTransaction(db) ? databaseForTransaction(db) : db;

  if (shopOrderIds.length > 0) {
    await changed(targetDb, {
      table: shopOrder,
      ids: shopOrderIds,
      columns: ["linkedPurchaseId"],
      discovers,
    });
  } else if (shipmentIds.length > 0 && discovers.length > 0) {
    await changed(targetDb, {
      table: shipment,
      ids: shipmentIds,
      columns: ["purchaseId"],
      discovers,
    });
  }

  return emailIds;
}

/**
 * Whenever a live `Shipment` has `purchaseId IS NOT NULL` AND is attached to
 * one or more unlinked live `ShopOrder`s, propagate `ShopOrder.linkedPurchaseId`
 * (using the same vendor / null / shared-email guard in
 * {@link findPurchaseForShopOrderViaShipment}) and dirty affected `emailState`
 * scopes.
 */
export async function propagateShipmentPurchaseToShopOrders(
  db: Database | DrizzleTransaction,
  shipmentId: ShipmentId,
): Promise<{ linkedShopOrderIds: ShopOrderId[] }> {
  const q = repositoryQueries(db);
  const [shipmentRow] = await q
    .select({ id: shipment.id, purchaseId: shipment.purchaseId })
    .from(shipment)
    .where(and(eq(shipment.id, shipmentId), notDeleted(shipment)))
    .limit(1);

  if (!shipmentRow?.purchaseId) return { linkedShopOrderIds: [] };

  const unlinkedOrders = await q.execute<{
    id: string;
    ledgerPartyId: string;
    vendorId: string | null;
  }>(sql`
    WITH ship_orders AS (
      SELECT ssc."shopOrderId"
      FROM "ShipmentObservation" ob
      JOIN "ShipmentObservationCapture" soc ON soc."observationId" = ob.id
      JOIN "ShipmentSourceCapture" ssc ON ssc.id = soc."captureId"
      WHERE ob."shipmentId" = ${shipmentId}::uuid
        AND ssc."shopOrderId" IS NOT NULL
      UNION
      SELECT ssc."shopOrderId"
      FROM "ShipmentObservation" ob
      JOIN "ShipmentSourceCapture" ssc ON ssc.id = ob."sourceCaptureId"
      WHERE ob."shipmentId" = ${shipmentId}::uuid
        AND ssc."shopOrderId" IS NOT NULL
    )
    SELECT DISTINCT
      so.id,
      so."ledgerPartyId",
      so."vendorId"
    FROM ship_orders s_ord
    JOIN "ShopOrder" so ON so.id = s_ord."shopOrderId"
    WHERE ${notDeleted("so")}
      AND so."linkedPurchaseId" IS NULL
  `);

  const linkedShopOrderIds: ShopOrderId[] = [];
  for (const row of unlinkedOrders.rows) {
    const orderId = parseEntityId("shopOrder", row.id);
    const ledgerPartyId = parseEntityId("ledgerParty", row.ledgerPartyId);
    const vendorId = row.vendorId
      ? parseEntityId("vendor", row.vendorId)
      : null;
    const matchedPurchaseId = await findPurchaseForShopOrderViaShipment(db, {
      id: orderId,
      ledgerPartyId,
      vendorId,
    });
    if (!matchedPurchaseId) continue;
    const updated = await q
      .update(shopOrder)
      .set({ linkedPurchaseId: matchedPurchaseId })
      .where(
        and(
          eq(shopOrder.id, orderId),
          isNull(shopOrder.linkedPurchaseId),
          notDeleted(shopOrder),
        ),
      )
      .returning({ id: shopOrder.id });
    if (updated.length > 0) {
      linkedShopOrderIds.push(orderId);
    }
  }

  if (linkedShopOrderIds.length > 0) {
    await recordChange(db, { kind: "source", categories: ["shopOrder"] });
    await dirtyEmailStatesForFulfillmentLink(db, {
      shopOrderIds: linkedShopOrderIds,
      shipmentIds: [shipmentId],
    });
  }

  return { linkedShopOrderIds };
}

export interface EmailShipmentPurchaseLink {
  emailId: EmailId;
  purchaseId: PurchaseId;
  shipmentId: ShipmentId;
  shopOrderId: ShopOrderId | null;
}

/**
 * Traverses `Email -> ShipmentSourceCapture -> ShipmentObservation /
 * ShipmentObservationCapture -> Shipment -> Purchase` AND
 * `Shipment -> ShopOrder -> linkedPurchaseId` to return live, owner-compatible
 * Purchases proving fulfillment linkage for a batch of Emails.
 */
export async function findPurchasesForEmailViaShipment(
  db: RepositoryQueryInput,
  emailIds: readonly string[],
): Promise<Map<EmailId, EmailShipmentPurchaseLink[]>> {
  const uniqueIds = [...new Set(emailIds)];
  const out = new Map<EmailId, EmailShipmentPurchaseLink[]>();
  if (uniqueIds.length === 0) return out;

  const q = repositoryQueries(db);
  const rows = await q.execute<{
    emailId: string;
    purchaseId: string;
    shipmentId: string;
    shopOrderId: string | null;
  }>(sql`
    WITH email_shipments AS (
      SELECT DISTINCT
        ssc."emailId",
        ob."shipmentId"
      FROM "ShipmentSourceCapture" ssc
      JOIN "ShipmentObservationCapture" soc ON soc."captureId" = ssc.id
      JOIN "ShipmentObservation" ob ON ob.id = soc."observationId"
      WHERE ssc."emailId" = ANY(${uuidArrayParam(uniqueIds)})
      UNION
      SELECT DISTINCT
        ssc."emailId",
        ob."shipmentId"
      FROM "ShipmentSourceCapture" ssc
      JOIN "ShipmentObservation" ob ON ob."sourceCaptureId" = ssc.id
      WHERE ssc."emailId" = ANY(${uuidArrayParam(uniqueIds)})
      UNION
      SELECT DISTINCT
        e_tk.id AS "emailId",
        s_tk.id AS "shipmentId"
      FROM "Email" e_tk
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(e_tk."trackingKeys") = 'array' THEN e_tk."trackingKeys"
          ELSE '[]'::jsonb
        END
      ) AS tk(entry)
      JOIN "Shipment" s_tk
        ON s_tk."trackingNumber" = NULLIF(BTRIM(tk.entry->>'number'), '')
       AND ${notDeleted("s_tk")}
      WHERE e_tk.id = ANY(${uuidArrayParam(uniqueIds)})
        AND ${notDeleted("e_tk")}
        AND NULLIF(BTRIM(tk.entry->>'number'), '') IS NOT NULL
    ),
    shipment_shop_orders AS (
      SELECT DISTINCT ob2."shipmentId", ssc2."shopOrderId"
      FROM "ShipmentObservation" ob2
      JOIN "ShipmentObservationCapture" soc2 ON soc2."observationId" = ob2.id
      JOIN "ShipmentSourceCapture" ssc2 ON ssc2.id = soc2."captureId"
      WHERE ob2."shipmentId" IN (SELECT "shipmentId" FROM email_shipments)
        AND ssc2."shopOrderId" IS NOT NULL
      UNION
      SELECT DISTINCT ob2."shipmentId", ssc2."shopOrderId"
      FROM "ShipmentObservation" ob2
      JOIN "ShipmentSourceCapture" ssc2 ON ssc2.id = ob2."sourceCaptureId"
      WHERE ob2."shipmentId" IN (SELECT "shipmentId" FROM email_shipments)
        AND ssc2."shopOrderId" IS NOT NULL
    ),
    shipment_purchases AS (
      SELECT
        es."emailId",
        s.id AS "shipmentId",
        NULL::uuid AS "shopOrderId",
        s."purchaseId"
      FROM email_shipments es
      JOIN "Shipment" s ON s.id = es."shipmentId" AND ${notDeleted("s")}
      WHERE s."purchaseId" IS NOT NULL
      UNION
      SELECT
        es."emailId",
        s.id AS "shipmentId",
        so.id AS "shopOrderId",
        so."linkedPurchaseId" AS "purchaseId"
      FROM email_shipments es
      JOIN "Shipment" s ON s.id = es."shipmentId" AND ${notDeleted("s")}
      JOIN shipment_shop_orders sso ON sso."shipmentId" = s.id
      JOIN "ShopOrder" so ON so.id = sso."shopOrderId" AND ${notDeleted("so")}
      JOIN "Email" e_party ON e_party.id = es."emailId" AND ${notDeleted("e_party")}
      WHERE so."linkedPurchaseId" IS NOT NULL
        AND so."ledgerPartyId" = e_party."ledgerPartyId"
    )
    SELECT DISTINCT
      sp."emailId",
      sp."purchaseId",
      sp."shipmentId",
      sp."shopOrderId"
    FROM shipment_purchases sp
    JOIN "Email" e ON e.id = sp."emailId" AND ${notDeleted("e")}
    JOIN "Purchase" p ON p.id = sp."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" account
      ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE ${purchaseOwnerMatchesPartySql({
      purchaserOverrideId: sql`p."purchaserOverrideId"`,
      accountPartyId: sql`account."ledgerPartyId"`,
      partyId: sql`e."ledgerPartyId"`,
      mode: "allowUnowned",
    })}
  `);

  for (const row of rows.rows) {
    const emailId = parseEntityId("email", row.emailId);
    const list = out.get(emailId) ?? [];
    list.push({
      emailId,
      purchaseId: parseEntityId("purchase", row.purchaseId),
      shipmentId: parseEntityId("shipment", row.shipmentId),
      shopOrderId: row.shopOrderId
        ? parseEntityId("shopOrder", row.shopOrderId)
        : null,
    });
    out.set(emailId, list);
  }

  return out;
}

/**
 * Bounded catch-up pass that dirties `emailState` scopes for unsettled live
 * `Email`s whose tracking numbers or shipment captures match a live linked
 * `Shipment`, when their `EmailReadSnapshot` does not yet reflect `linked: true`.
 */
export async function dirtyUnsettledEmailsForLinkedShipmentsPage(
  db: Database,
  after: EmailId | null,
  options: { limit?: number } = {},
): Promise<EmailId | null> {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
  const q = repositoryQueries(db);
  const afterFilter = after ? sql`AND e.id > ${after}::uuid` : sql``;
  const rows = await q.execute<{ id: string }>(sql`
    WITH candidate_emails AS (
      SELECT DISTINCT e.id
      FROM "Email" e
      CROSS JOIN LATERAL jsonb_array_elements(e."trackingKeys") AS tk(entry)
      JOIN "Shipment" s
        ON s."trackingNumber" = NULLIF(BTRIM(tk.entry->>'number'), '')
       AND ${notDeleted("s")}
       AND s."purchaseId" IS NOT NULL
      JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" va
        ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      WHERE ${notDeleted("e")}
        AND e.status = ${emailStatus.enum.unsettled}
        AND jsonb_typeof(e."trackingKeys") = 'array'
        AND jsonb_array_length(e."trackingKeys") > 0
        AND NULLIF(BTRIM(tk.entry->>'number'), '') IS NOT NULL
        ${afterFilter}
        AND ${purchaseOwnerMatchesPartySql({
          purchaserOverrideId: sql`p."purchaserOverrideId"`,
          accountPartyId: sql`va."ledgerPartyId"`,
          partyId: sql`e."ledgerPartyId"`,
          mode: "allowUnowned",
        })}
      UNION
      SELECT DISTINCT e.id
      FROM "Email" e
      JOIN "ShipmentSourceCapture" ssc ON ssc."emailId" = e.id
      JOIN "ShipmentObservation" ob ON ob."sourceCaptureId" = ssc.id
      JOIN "Shipment" s
        ON s.id = ob."shipmentId"
       AND ${notDeleted("s")}
       AND s."purchaseId" IS NOT NULL
      JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" va
        ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      WHERE ${notDeleted("e")}
        AND e.status = ${emailStatus.enum.unsettled}
        ${afterFilter}
        AND ${purchaseOwnerMatchesPartySql({
          purchaserOverrideId: sql`p."purchaserOverrideId"`,
          accountPartyId: sql`va."ledgerPartyId"`,
          partyId: sql`e."ledgerPartyId"`,
          mode: "allowUnowned",
        })}
    )
    SELECT c.id::text AS id
    FROM candidate_emails c
    LEFT JOIN "EmailReadSnapshot" snap ON snap."entityId" = c.id
    WHERE COALESCE(snap."relationshipFacts"->>'linked', 'false') <> 'true'
    ORDER BY c.id ASC
    LIMIT ${limit}
  `);

  if (rows.rows.length === 0) return null;
  const emailIds = rows.rows.map((row) => parseEntityId("email", row.id));
  await changed(db, {
    table: email,
    ids: emailIds,
    columns: ["trackingKeys"],
    discovers: emailIds.map((id) => ({
      kind: "emailState" as const,
      key: id,
    })),
  });
  return rows.rows.length === limit ? emailIds[emailIds.length - 1]! : null;
}
