import { auditEntitySchema, auditLogActionSchema } from "@cubby/schemas/audit";
import {
  emailLinkEvidenceKind,
  emailPurchaseLinkState,
} from "@cubby/schemas/email-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { decisionChannel } from "@cubby/schemas/field-provenance";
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
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import {
  importSourceKind,
  type ImportExtractionOutcome,
} from "@cubby/schemas/purchase-import";
import {
  shipmentEventKind,
  type ShipmentEvidenceSource,
} from "@cubby/schemas/shipment-evidence";
import type { ExtractedCaptureEvidence } from "@cubby/schemas/shipment-evidence";
import {
  SHIPMENT_IDENTITY_PERIOD_DAYS,
  USPS_TRACKING_NUMBER_PATTERN,
  shipmentPurpose,
  shipmentTrackingComparisonKey,
  shipmentTrackingIdentityNumber,
} from "@cubby/schemas/shipment-fields";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { emailLinkDecisionsForEmailSql } from "~/domains/email/server/repo/email-decision-sql";
import { currentOrderKeys } from "~/domains/mail/server/repo/retained-mail";
import { parseCarrierEmail } from "~/domains/purchase-import/server/repo/gmail/carrier-email-parsers";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { acceptedOrdersForEmailSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  purchaseOwnerMatchesPartySql,
  type PurchaseOwnerMatchMode,
} from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import {
  matchingOrderIdSql,
  normalizedOrderIdSql,
} from "~/domains/purchase-money/server/repo/order-identity-sql";
import { currentOrderObservationSql } from "~/domains/purchase-money/server/repo/order-observation-keys";
import {
  carrierNotificationSql,
  isNotificationSenderSql,
  shopTrackingOnlySql,
} from "~/domains/shipment/server/policy/carrier-notification";
import { carrierFamilyName } from "~/domains/shipment/server/repo/carrier-recognition";
import {
  shipmentIdentityCandidatesSql,
  shipmentIdentityWindowSql,
  shipmentTrackingComparisonKeySql,
  shipmentTrackingKeySql,
} from "~/domains/shipment/server/repo/shipment-identity-sql";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwithdrawnMailEventSql } from "~/server/db/helpers/mail-event";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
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
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { constraintViolation } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";

export { purchaseOwnerMatchesPartySql };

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
  const { merchant_order_id, order_number } = parsed.data;
  return (
    String(merchant_order_id ?? "").trim() ||
    String(order_number ?? "").trim() ||
    null
  );
};

interface ShopOrderBridgeCandidate {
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
}) {
  const matchedPurchaseIds = new Set<PurchaseId>();
  const unconfirmedVendorMismatches: Array<{
    shipmentId: ShipmentId;
    purchaseId: PurchaseId;
    normalizedTracking: string | null;
  }> = [];

  for (const row of input.candidates) {
    if (
      row.purchaseVendorId === null ||
      input.shopOrderVendorId === null ||
      row.purchaseVendorId === input.shopOrderVendorId ||
      input.confirmedShipmentPurchasePairs?.has(
        `${row.shipmentId}:${row.purchaseId}`,
      )
    ) {
      matchedPurchaseIds.add(row.purchaseId);
      continue;
    }

    const normalized = row.trackingNumber
      ? shipmentTrackingComparisonKey(row.trackingNumber)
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
`;

export interface ShopOrderShipmentBridgeInput {
  id: ShopOrderId;
  ledgerPartyId: LedgerPartyId;
  vendorId: VendorId | null;
}

type ShopOrderBridgeScope = Pick<
  ShopOrderShipmentBridgeInput,
  "id" | "ledgerPartyId"
>;
type ShopOrderBridgeKey = `${ShopOrderId}:${LedgerPartyId}`;

const shopOrderBridgeKey = ({
  id,
  ledgerPartyId,
}: ShopOrderBridgeScope): ShopOrderBridgeKey => `${id}:${ledgerPartyId}`;

export type ShopOrderBridgeCandidates = ReadonlyMap<
  ShopOrderBridgeKey,
  readonly ShopOrderBridgeCandidate[]
>;

export function shopOrderBridgeCandidatesChanged(
  order: ShopOrderBridgeScope,
  before: ShopOrderBridgeCandidates,
  after: ShopOrderBridgeCandidates,
): boolean {
  const key = shopOrderBridgeKey(order);
  // Both reads return candidates in shipment ID order for this order and party.
  const previous = before.get(key) ?? [];
  const current = after.get(key) ?? [];
  return (
    previous.length !== current.length ||
    previous.some((candidate, index) => {
      const next = current[index]!;
      return (
        candidate.shipmentId !== next.shipmentId ||
        candidate.purchaseId !== next.purchaseId ||
        candidate.purchaseVendorId !== next.purchaseVendorId ||
        candidate.trackingNumber !== next.trackingNumber
      );
    })
  );
}

/**
 * Live Shipment -> Purchase candidates for each `ShopOrder`, before the vendor
 * and ambiguity rules in {@link findPurchaseForShopOrderViaShipment}. Each
 * order keeps only its own Shipments and is checked against its own party.
 * Orders without a candidate are absent from the map.
 */
export async function readShopOrderBridgeCandidates(
  db: RepositoryQueryInput,
  orders: readonly ShopOrderBridgeScope[],
): Promise<ShopOrderBridgeCandidates> {
  const byOrder = new Map<ShopOrderBridgeKey, ShopOrderBridgeCandidate[]>();
  if (orders.length === 0) return byOrder;
  const candidates = await repositoryQueries(db).execute<{
    shopOrderId: string;
    ledgerPartyId: string;
    shipmentId: string;
    purchaseId: string;
    purchaseVendorId: string | null;
    trackingNumber: string | null;
  }>(sql`
    WITH requested AS (
      SELECT id, "ledgerPartyId"
      FROM jsonb_to_recordset(${JSON.stringify(
        orders.map(({ id, ledgerPartyId }) => ({ id, ledgerPartyId })),
      )}::jsonb) AS r(id uuid, "ledgerPartyId" uuid)
    ), order_shipments AS (
      SELECT ssc."shopOrderId", ob."shipmentId"
      FROM "ShipmentSourceCapture" ssc
      JOIN "ShipmentObservationCapture" soc ON soc."captureId" = ssc.id
      JOIN "ShipmentObservation" ob ON ob.id = soc."observationId"
      WHERE ssc."shopOrderId" = ANY(${uuidArrayParam(orders.map(({ id }) => id))})
      UNION
      SELECT ssc."shopOrderId", ob."shipmentId"
      FROM "ShipmentSourceCapture" ssc
      JOIN "ShipmentObservation" ob ON ob."sourceCaptureId" = ssc.id
      WHERE ssc."shopOrderId" = ANY(${uuidArrayParam(orders.map(({ id }) => id))})
    )
    SELECT
      requested.id AS "shopOrderId",
      requested."ledgerPartyId",
      s.id AS "shipmentId",
      p.id AS "purchaseId",
      p."vendorId" AS "purchaseVendorId",
      s."trackingNumber" AS "trackingNumber"
    FROM order_shipments os
    JOIN requested ON requested.id = os."shopOrderId"
    JOIN "Shipment" s ON s.id = os."shipmentId" AND ${notDeleted("s")}
    JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" account
      ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE ${purchaseOwnerMatchesPartySql({
      purchaserOverrideId: sql`p."purchaserOverrideId"`,
      accountPartyId: sql`account."ledgerPartyId"`,
      partyId: sql`requested."ledgerPartyId"`,
      mode: "allowUnowned",
    })}
    ORDER BY "shopOrderId", "ledgerPartyId", "shipmentId"
  `);
  for (const row of candidates.rows) {
    const key = shopOrderBridgeKey({
      id: parseEntityId("shopOrder", row.shopOrderId),
      ledgerPartyId: parseEntityId("ledgerParty", row.ledgerPartyId),
    });
    const held = byOrder.get(key) ?? [];
    held.push({
      shipmentId: parseEntityId("shipment", row.shipmentId),
      purchaseId: parseEntityId("purchase", row.purchaseId),
      purchaseVendorId: row.purchaseVendorId
        ? parseEntityId("vendor", row.purchaseVendorId)
        : null,
      trackingNumber: row.trackingNumber,
    });
    byOrder.set(key, held);
  }
  return byOrder;
}

function emailWithinShipmentIdentityPeriodSql(receivedAt: SQL): SQL {
  const receivedDay = sql`(${receivedAt} AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date`;
  return sql`${receivedDay}
    BETWEEN w.last_day - ${SHIPMENT_IDENTITY_PERIOD_DAYS}::int
        AND w.first_day + ${SHIPMENT_IDENTITY_PERIOD_DAYS}::int`;
}

/**
 * Resolves a unique live `Purchase` for a `ShopOrder` via shared live `Shipment`
 * rows (`ShopOrder <- ShipmentSourceCapture -> ShipmentObservation -> Shipment -> Purchase`).
 *
 * A candidate Purchase matches when party ownership does not conflict AND ANY of:
 * (a) `purchase.vendorId === shopOrderRow.vendorId` (both non-null), OR
 * (b) either `purchase.vendorId` or `shopOrderRow.vendorId` is `null`, OR
 * (c) a shared live `Email` owned by the same party confirms both (associated
 *     with the Purchase via accepted source / active link decision AND attached
 *     to the Shipment's captures or tracking number).
 *
 * Returns `null` when multiple distinct Purchases match ambiguously. A page of
 * orders can pass `batch`, read once for all of them; a caller that writes the
 * result must omit it to read current evidence.
 */
export async function findPurchaseForShopOrderViaShipment(
  db: RepositoryQueryInput,
  shopOrderRow: ShopOrderShipmentBridgeInput,
  batch?: ShopOrderBridgeCandidates,
): Promise<PurchaseId | null> {
  const q = repositoryQueries(db);
  const parsedCandidates = (
    batch ?? (await readShopOrderBridgeCandidates(db, [shopOrderRow]))
  ).get(shopOrderBridgeKey(shopOrderRow));
  if (!parsedCandidates) return null;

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

  const trackingRefBranch = emailTrackingRefCandidatesSql(trackingNums);
  if (trackingRefBranch) {
    const candidates = requestedRows(
      vendorMismatchCandidates.filter((c) => c.normalizedTracking),
      { shipmentId: "uuid", purchaseId: "uuid", normalizedTracking: "text" },
      "shipment_candidate",
    );
    const confirmedByTracking = await q.execute<{
      shipmentId: string;
      purchaseId: string;
    }>(sql`
      WITH candidate_emails AS MATERIALIZED (
        ${trackingRefBranch}
      )
      SELECT DISTINCT
        ${candidates.col("shipmentId")} AS "shipmentId",
        assoc."purchaseId"
      FROM candidate_emails c
      JOIN "Email" ON "Email".id = c.id
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof("Email"."trackingKeys") = 'array' THEN "Email"."trackingKeys" ELSE '[]'::jsonb END
      ) tk
      CROSS JOIN LATERAL (${directEmailPurchaseAssociationsSql()}) assoc
      JOIN ${candidates.from}
        ON ${candidates.col("purchaseId")} = assoc."purchaseId"
       AND ${candidates.col("normalizedTracking")} = ${shipmentTrackingComparisonKeySql(sql`tk->>'number'`)}
      CROSS JOIN LATERAL ${shipmentIdentityWindowSql(candidates.col("shipmentId"))} w
      WHERE ${notDeleted("Email")}
        AND "Email"."ledgerPartyId" = ${shopOrderRow.ledgerPartyId}::uuid
        AND ${emailWithinShipmentIdentityPeriodSql(sql`"Email"."receivedAt"`)}
    `);
    for (const hit of confirmedByTracking.rows) {
      confirmedPairs.add(`${hit.shipmentId}:${hit.purchaseId}`);
    }
  }

  return selectShopOrderBridgePurchase({
    shopOrderVendorId: shopOrderRow.vendorId,
    candidates: parsedCandidates,
    confirmedShipmentPurchasePairs: confirmedPairs,
  }).matchedPurchaseId;
}

interface ShipmentOrderPurchaseLookup {
  shipmentId: ShipmentId;
  orderId: string;
  vendorId: VendorId | null;
  ownerIds: readonly LedgerPartyId[];
}

/**
 * Resolves a strictly unique live `Purchase` per explicit `orderId`
 * (optionally narrowed by `vendorId`) when owner evidence does not conflict.
 * Matches `Purchase.orderId` directly, or—when a Shop/bank-created Purchase
 * has no `orderId` yet—a live sibling `Shipment` already linked to that
 * Purchase with the same `orderId` (e.g. a split shipment's second box).
 *
 * Counts ALL live Purchases matching `(vendorId?, orderId)` before checking
 * party ownership so another member's equal order is ambiguity, never a
 * filtered-out rival.
 */
async function findUniquePurchasesForShipmentOrdersBatch(
  db: RepositoryQueryInput,
  lookups: readonly ShipmentOrderPurchaseLookup[],
): Promise<Map<ShipmentId, PurchaseId>> {
  const valid = lookups.filter((lookup) =>
    Boolean(normalizeOrderKey(lookup.orderId)),
  );
  if (!valid.length) return new Map();

  const req = requestedRows(
    valid.map((lookup) => ({
      shipmentId: lookup.shipmentId,
      orderId: lookup.orderId,
      vendorId: lookup.vendorId,
    })),
    { shipmentId: "uuid", orderId: "text", vendorId: "uuid" },
    "req",
  );
  const rows = await repositoryQueries(db).execute<{
    shipmentId: string;
    purchaseId: string;
    purchaserOverrideId: string | null;
    accountPartyId: string | null;
  }>(sql`
    WITH req AS MATERIALIZED (
      SELECT
        ${req.col("shipmentId")} AS "shipmentId",
        ${req.col("orderId")} AS "orderId",
        ${req.col("vendorId")} AS "vendorId"
      FROM ${req.from}
    ),
    direct_matches AS (
      SELECT
        r."shipmentId",
        p.id AS "purchaseId",
        p."purchaserOverrideId",
        account."ledgerPartyId" AS "accountPartyId"
      FROM req r
      JOIN "Purchase" p
        ON ${notDeleted("p")}
        AND ${matchingOrderIdSql(sql`p."orderId"`, sql`r."orderId"`)}
        AND (r."vendorId" IS NULL OR p."vendorId" = r."vendorId")
      LEFT JOIN "VendorAccount" account
        ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    ),
    sibling_matches AS (
      SELECT
        r."shipmentId",
        p.id AS "purchaseId",
        p."purchaserOverrideId",
        account."ledgerPartyId" AS "accountPartyId"
      FROM req r
      JOIN "Shipment" sibling
        ON ${notDeleted("sibling")}
        AND sibling."purchaseId" IS NOT NULL
        AND ${matchingOrderIdSql(sql`sibling."orderId"`, sql`r."orderId"`)}
      JOIN "Purchase" p
        ON p.id = sibling."purchaseId"
        AND ${notDeleted("p")}
        AND p."orderId" IS NULL
        AND (r."vendorId" IS NULL OR p."vendorId" = r."vendorId")
      LEFT JOIN "VendorAccount" account
        ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    ),
    all_matches AS (
      SELECT DISTINCT
        "shipmentId",
        "purchaseId",
        "purchaserOverrideId",
        "accountPartyId"
      FROM (
        SELECT * FROM direct_matches
        UNION ALL
        SELECT * FROM sibling_matches
      ) combined
    ),
    ranked AS (
      SELECT
        "shipmentId"::text AS "shipmentId",
        "purchaseId"::text AS "purchaseId",
        "purchaserOverrideId"::text AS "purchaserOverrideId",
        "accountPartyId"::text AS "accountPartyId",
        row_number() OVER (PARTITION BY "shipmentId" ORDER BY "purchaseId") AS rn
      FROM all_matches
    )
    SELECT "shipmentId", "purchaseId", "purchaserOverrideId", "accountPartyId"
    FROM ranked
    WHERE rn <= 2
  `);

  const byShipment = new Map<
    ShipmentId,
    Array<{
      purchaseId: PurchaseId;
      purchaserOverrideId: string | null;
      accountPartyId: string | null;
    }>
  >();
  for (const row of rows.rows) {
    const sid = parseEntityId("shipment", row.shipmentId);
    const list = byShipment.get(sid) ?? [];
    list.push({
      purchaseId: parseEntityId("purchase", row.purchaseId),
      purchaserOverrideId: row.purchaserOverrideId,
      accountPartyId: row.accountPartyId,
    });
    byShipment.set(sid, list);
  }

  const resolved = new Map<ShipmentId, PurchaseId>();
  for (const lookup of valid) {
    const matches = byShipment.get(lookup.shipmentId);
    if (!matches || matches.length !== 1) continue;
    const match = matches[0]!;
    if (
      lookup.ownerIds.every((ownerId) =>
        purchaseOwnerMatchesParty({
          purchaserOverrideId: match.purchaserOverrideId,
          accountPartyId: match.accountPartyId,
          partyId: ownerId,
          mode: "allowUnowned",
        }),
      )
    ) {
      resolved.set(lookup.shipmentId, match.purchaseId);
    }
  }
  return resolved;
}

interface ResolvedShipmentPurchase {
  outgoingLabel?: boolean;
  purchaseId: PurchaseId;
  orderId: string | null;
}

/** A live Purchase an Email printing the Shipment's tracking number is linked to. */
interface TrackingLinkedPurchase {
  purchaseId: PurchaseId;
  vendorId: VendorId | null;
  purchaserOverrideId: string | null;
  accountPartyId: string | null;
}

/**
 * Combines a Shipment's two order-level identities: the Purchases its
 * tracking number reaches through directly linked Emails, and the one
 * Purchase its order number names. The tracking bridge links only when it
 * names one Purchase that every source owner may hold and no attributed
 * Vendor contradicts; when both identities resolve they must agree, and any
 * disagreement abstains rather than guessing.
 */
export function chooseShipmentPurchase(input: {
  trackingLinked: readonly TrackingLinkedPurchase[];
  orderPurchaseId: PurchaseId | null;
  ownerIds: readonly string[];
  vendorIds: readonly VendorId[];
}): PurchaseId | null {
  const bridged = [
    ...new Map(
      input.trackingLinked.map((row) => [row.purchaseId, row]),
    ).values(),
  ];
  if (bridged.length > 1) return null;
  const [linked] = bridged;
  if (!linked) return input.orderPurchaseId;
  const ownerCompatible = input.ownerIds.every((partyId) =>
    purchaseOwnerMatchesParty({
      purchaserOverrideId: linked.purchaserOverrideId,
      accountPartyId: linked.accountPartyId,
      partyId,
      mode: "allowUnowned",
    }),
  );
  const vendorCompatible =
    linked.vendorId === null ||
    input.vendorIds.length === 0 ||
    input.vendorIds.every((vendorId) => vendorId === linked.vendorId);
  if (!ownerCompatible || !vendorCompatible) return null;
  if (input.orderPurchaseId && input.orderPurchaseId !== linked.purchaseId)
    return null;
  return linked.purchaseId;
}

/**
 * Prefilters `"EmailTrackingRef"` for normalized tracking comparison keys
 * (`shipmentTrackingComparisonKey`, length >= 8). Uses separate `UNION`
 * branches for exact matches and (only when a key matches USPS format) legacy
 * `420`-prefixed rows so PostgreSQL keeps both on
 * `EmailTrackingRef_number_email_idx` as Index-Only Scans. Callers must still
 * re-apply exact `"Email"."trackingKeys"` and ownership/window predicates.
 */
export function emailTrackingRefCandidatesSql(
  trackingNumbers: readonly string[],
): SQL | null {
  const keys = [
    ...new Set(
      trackingNumbers
        .map((value) => shipmentTrackingComparisonKey(value))
        .filter((key) => key.length >= 8),
    ),
  ];
  if (keys.length === 0) return null;
  const exactBranch = sql`
    SELECT tr."emailId" AS id
    FROM "EmailTrackingRef" tr
    WHERE tr."normalizedNumber" = ANY(${textArrayParam(keys)})
  `;
  const uspsKeys = keys.filter((key) => USPS_TRACKING_NUMBER_PATTERN.test(key));
  if (uspsKeys.length === 0) {
    return exactBranch;
  }
  return sql`
    ${exactBranch}
    UNION
    SELECT tr."emailId" AS id
    FROM "EmailTrackingRef" tr
    WHERE tr."normalizedNumber" >= '420'
      AND tr."normalizedNumber" < '421'
      AND ${shipmentTrackingComparisonKeySql(sql`tr."normalizedNumber"`)}
        = ANY(${textArrayParam(uspsKeys)})
  `;
}

interface TrackingLinkedPurchaseLookup {
  shipmentId: ShipmentId;
  trackingNumbers: readonly string[];
  ownerIds: readonly string[];
  windowStart: Date;
  windowEnd: Date;
}

/**
 * Live Purchases directly linked (accepted order, active link decision) to a
 * live Email of one of each Shipment's source owners that prints one of the
 * Shipment's tracking numbers within the Shipment's identity period (carriers
 * reuse numbers). Direct links only: a Purchase reached through this Shipment
 * would be circular.
 */
async function findTrackingLinkedPurchasesBatch(
  db: RepositoryQueryInput,
  lookups: readonly TrackingLinkedPurchaseLookup[],
): Promise<Map<ShipmentId, TrackingLinkedPurchase[]>> {
  const active = lookups.filter(
    (lookup) => lookup.ownerIds.length > 0 && lookup.trackingNumbers.length > 0,
  );
  if (!active.length) return new Map();

  const allTrackingNumbers = [
    ...new Set(active.flatMap((lookup) => lookup.trackingNumbers)),
  ];
  const trackingRefBranch = emailTrackingRefCandidatesSql(allTrackingNumbers);
  if (!trackingRefBranch) return new Map();

  const allOwnerIds = [...new Set(active.flatMap((lookup) => lookup.ownerIds))];
  const payload = active.map((lookup) => ({
    shipmentId: lookup.shipmentId,
    trackingNumbers: [...lookup.trackingNumbers],
    ownerIds: [...lookup.ownerIds],
    windowStart: lookup.windowStart.toISOString(),
    windowEnd: lookup.windowEnd.toISOString(),
  }));

  const rows = await repositoryQueries(db).execute<{
    shipmentId: string;
    purchaseId: string;
    vendorId: string | null;
    purchaserOverrideId: string | null;
    accountPartyId: string | null;
  }>(sql`
    WITH req AS MATERIALIZED (
      SELECT
        r."shipmentId",
        ARRAY(SELECT jsonb_array_elements_text(r."trackingNumbers")) AS "trackingNumbers",
        ARRAY(SELECT (jsonb_array_elements_text(r."ownerIds"))::uuid) AS "ownerIds",
        r."windowStart",
        r."windowEnd"
      FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
        AS r("shipmentId" uuid, "trackingNumbers" jsonb, "ownerIds" jsonb, "windowStart" timestamp, "windowEnd" timestamp)
    ),
    candidate_emails AS MATERIALIZED (
      ${trackingRefBranch}
    ),
    email_matches AS MATERIALIZED (
      SELECT DISTINCT
        "Email"."ledgerPartyId",
        "Email"."receivedAt",
        ${shipmentTrackingComparisonKeySql(sql`tk.entry->>'number'`)} AS "trackingNumber",
        p.id AS "purchaseId",
        p."vendorId",
        p."purchaserOverrideId",
        account."ledgerPartyId" AS "accountPartyId"
      FROM candidate_emails c
      JOIN "Email" ON "Email".id = c.id
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof("Email"."trackingKeys") = 'array' THEN "Email"."trackingKeys" ELSE '[]'::jsonb END
      ) tk(entry)
      CROSS JOIN LATERAL (${directEmailPurchaseAssociationsSql()}) linked
      JOIN "Purchase" p ON p.id = linked."purchaseId" AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" account
        ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
      WHERE ${notDeleted("Email")}
        AND "Email"."ledgerPartyId" = ANY(${uuidArrayParam(allOwnerIds)})
        AND jsonb_typeof("Email"."trackingKeys") = 'array'
        AND ${shipmentTrackingComparisonKeySql(sql`tk.entry->>'number'`)}
          = ANY(${textArrayParam(allTrackingNumbers)})
    ),
    per_shipment AS (
      SELECT DISTINCT
        r."shipmentId",
        m."purchaseId",
        m."vendorId",
        m."purchaserOverrideId",
        m."accountPartyId"
      FROM req r
      JOIN email_matches m
        ON m."trackingNumber" = ANY(r."trackingNumbers")
        AND m."ledgerPartyId" = ANY(r."ownerIds")
        AND m."receivedAt" BETWEEN
          r."windowStart" - make_interval(days => ${SHIPMENT_IDENTITY_PERIOD_DAYS})
          AND r."windowEnd" + make_interval(days => ${SHIPMENT_IDENTITY_PERIOD_DAYS})
    ),
    ranked AS (
      SELECT
        "shipmentId"::text AS "shipmentId",
        "purchaseId"::text AS "purchaseId",
        "vendorId"::text AS "vendorId",
        "purchaserOverrideId"::text AS "purchaserOverrideId",
        "accountPartyId"::text AS "accountPartyId",
        row_number() OVER (PARTITION BY "shipmentId" ORDER BY "purchaseId") AS rn
      FROM per_shipment
    )
    SELECT "shipmentId", "purchaseId", "vendorId", "purchaserOverrideId", "accountPartyId"
    FROM ranked
    WHERE rn <= 10
  `);

  const byShipment = new Map<ShipmentId, TrackingLinkedPurchase[]>();
  for (const row of rows.rows) {
    const sid = parseEntityId("shipment", row.shipmentId);
    const list = byShipment.get(sid) ?? [];
    list.push({
      purchaseId: parseEntityId("purchase", row.purchaseId),
      vendorId: row.vendorId ? parseEntityId("vendor", row.vendorId) : null,
      purchaserOverrideId: row.purchaserOverrideId,
      accountPartyId: row.accountPartyId,
    });
    byShipment.set(sid, list);
  }
  return byShipment;
}

/**
 * Prefilters `"EmailTrackingRef"` for a canonical tracking identity number
 * (`shipmentTrackingIdentityNumber`). Returns `null` when the alphanumeric
 * comparison key is shorter than 8 characters (not stored in `EmailTrackingRef`).
 *
 * Uses separate `UNION` branches for the exact key and (for USPS numbers only)
 * legacy `420`-prefixed rows so PostgreSQL can keep both on
 * `EmailTrackingRef_number_email_idx` as Index-Only Scans. Callers must still
 * union `"Email"."structuredSignals"->'resolvedTracking'` (not mirrored in
 * `EmailTrackingRef`) and re-apply all exact `"Email"` predicates (carrier,
 * order, ownership, window) because `EmailTrackingRef` collapses carriers with
 * `min(carrier)` and strips punctuation.
 */
export function carrierOnlyEmailTrackingRefBranchSql(
  trackingIdentityNumber: string,
): SQL | null {
  const refNumber = shipmentTrackingComparisonKey(trackingIdentityNumber);
  if (refNumber.length < 8) return null;
  const exactBranch = sql`
    SELECT tr."emailId" AS id
    FROM "EmailTrackingRef" tr
    WHERE tr."normalizedNumber" = ${refNumber}::text
  `;
  if (!USPS_TRACKING_NUMBER_PATTERN.test(refNumber)) {
    return exactBranch;
  }
  return sql`
    ${exactBranch}
    UNION
    SELECT tr."emailId" AS id
    FROM "EmailTrackingRef" tr
    WHERE tr."normalizedNumber" >= '420'
      AND tr."normalizedNumber" < '421'
      AND ${shipmentTrackingComparisonKeySql(sql`tr."normalizedNumber"`)} = ${refNumber}::text
  `;
}

export function carrierOnlyCandidatesCtes(
  shipmentId: ShipmentId,
  number: string,
) {
  const receivedDay = sql`("Email"."receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date`;
  const trackingRefBranch = carrierOnlyEmailTrackingRefBranchSql(number);
  const candidateIds = trackingRefBranch
    ? sql`
      candidate_ids AS MATERIALIZED (
        ${trackingRefBranch}
        UNION
        SELECT e.id
        FROM shipment_window w
        JOIN "Email" e
          ON e."receivedAt" >= w.received_from
          AND e."receivedAt" < w.received_to
        WHERE ${notDeleted("e")}
          AND e."mailKeysChecksum" = e.checksum
          AND e."structuredSignals" IS NOT NULL
          AND e."structuredSignals" ? 'resolvedTracking'
          AND e."structuredSignals"->'resolvedTracking' @> jsonb_build_array(jsonb_build_object('number', ${number}::text))
      ),
    `
    : sql``;
  return sql`
    shipment_window AS MATERIALIZED (
      SELECT
        first_day,
        last_day,
        ((last_day - ${SHIPMENT_IDENTITY_PERIOD_DAYS}::int)::timestamp
          AT TIME ZONE 'America/Los_Angeles' AT TIME ZONE 'UTC') AS received_from,
        ((first_day + ${SHIPMENT_IDENTITY_PERIOD_DAYS + 1}::int)::timestamp
          AT TIME ZONE 'America/Los_Angeles' AT TIME ZONE 'UTC') AS received_to
      FROM ${shipmentIdentityWindowSql(sql`${shipmentId}::uuid`)} w
    ),
    ${candidateIds}
      candidates AS MATERIALIZED (
        SELECT "Email".id, "Email"."ledgerPartyId",
          coalesce("Email"."trackingKeys", '[]'::jsonb) || coalesce("Email"."structuredSignals"->'resolvedTracking', '[]'::jsonb) AS "trackingKeys",
          w.first_day, w.last_day, ${receivedDay} AS received_day
        FROM shipment_window w
        JOIN "Email"
          ON "Email"."receivedAt" >= w.received_from
          AND "Email"."receivedAt" < w.received_to
        ${trackingRefBranch ? sql`JOIN candidate_ids c ON c.id = "Email".id` : sql``}
        WHERE ${notDeleted("Email")}
          AND "Email"."mailKeysChecksum" = "Email".checksum
          AND "Email"."structuredSignals"->>'carrierFeed' IS NULL
          AND NOT ${isNotificationSenderSql(sql`"Email"`)}
          AND ("Email"."trackingKeys" @> jsonb_build_array(jsonb_build_object('number', ${number}::text))
            OR "Email"."structuredSignals"->'resolvedTracking' @> jsonb_build_array(jsonb_build_object('number', ${number}::text)))
      )
    `;
}

/**
 * An address notification can establish a parcel, while a merchant Email
 * directly bound to its buyer's Purchase establishes ownership. Match one
 * primary number and require the Email and parcel to fit one identity period.
 */
async function resolveCarrierOnlyPurchase(
  db: RepositoryQueryInput,
  input: {
    shipmentId: ShipmentId;
    trackingNumber: string;
    carrierName: string | null;
    requiredEmailId?: EmailId;
    checkoutId?: ShopOrderId;
    noticeOwner: LedgerPartyId | null;
    mirrorOwner: LedgerPartyId | null;
  },
): Promise<ResolvedShipmentPurchase | null> {
  // The stored identity number, not the comparison key: the Email index holds
  // canonical numbers, and the rival check must find every Shipment under it.
  const number = shipmentTrackingIdentityNumber(input.trackingNumber);
  if (number.length < 8 || !/\d/u.test(number)) return null;
  const family = input.carrierName
    ? carrierFamilyName(input.carrierName)
    : null;
  const rows = await repositoryQueries(db).execute<{
    purchaseId: string;
    outgoing: boolean;
    compatible: boolean;
  }>(sql`
    WITH ${carrierOnlyCandidatesCtes(input.shipmentId, number)}, receipts AS (
    SELECT p.id AS "purchaseId", count(DISTINCT "Email".id) AS matched,
      bool_and(coalesce(${purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`"Email"."ledgerPartyId"`,
        mode: "allowUnowned",
      })}
        AND (p."purchaserOverrideId" IS NOT NULL OR account."ledgerPartyId" IS NOT NULL OR "Email"."ledgerPartyId" = ${input.noticeOwner}::uuid)
        AND (${family}::text IS NULL OR tk.entry->>'carrier' IS NULL OR tk.entry->>'carrier' = ${family})
        AND NOT EXISTS (
          SELECT 1 FROM LATERAL ${shipmentIdentityCandidatesSql(
            sql`jsonb_build_array(jsonb_build_object('trackingNumber', ${number}::text))`,
            sql`least("Email".first_day, "Email".received_day)`,
            sql`greatest("Email".last_day, "Email".received_day)`,
          )} rival WHERE rival.id <> ${input.shipmentId}::uuid
        ),
        false))
      AND bool_or(${input.requiredEmailId ?? null}::uuid IS NULL OR "Email".id = ${input.requiredEmailId ?? null}::uuid)
        AS compatible
    FROM candidates "Email"
    CROSS JOIN LATERAL jsonb_array_elements("Email"."trackingKeys") tk(entry)
    CROSS JOIN LATERAL (${directEmailPurchaseAssociationsSql()}) linked
    JOIN "Purchase" p ON p.id = linked."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" account
      ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE tk.entry->>'number' = ${number}
      AND (tk.entry->>'order' IS NULL OR tk.entry->>'order' = ${normalizedOrderIdSql(sql`p."orderId"`)})
      AND NOT EXISTS (
        SELECT 1 FROM candidates other
        WHERE other."ledgerPartyId" <> "Email"."ledgerPartyId"
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${emailLinkDecisionsForEmailSql(sql`"Email".id`)} held
        WHERE held.active AND held."purchaseId" = p.id AND held.decision <> ${"linked"}
      )
    GROUP BY p.id
    ), matches AS (
    SELECT "purchaseId", false AS outgoing, compatible, true AS current_evidence FROM receipts
    ${
      input.checkoutId
        ? sql`
      UNION ALL
      SELECT p.id, false, true, true
      FROM "ShopOrder" so
      JOIN "Purchase" p ON p.id = so."linkedPurchaseId" AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
      WHERE so.id = ${input.checkoutId}::uuid AND ${notDeleted("so")}
        AND so.source = ${shopOrderSource.enum.shopify}
        AND so."shopifyOrderId" IS NOT NULL
        AND ${purchaseOwnerMatchesPartySql({
          purchaserOverrideId: sql`p."purchaserOverrideId"`,
          accountPartyId: sql`account."ledgerPartyId"`,
          partyId: sql`so."ledgerPartyId"`,
          mode: "requireKnownOwner",
        })}
        AND NOT EXISTS (SELECT 1 FROM candidates)
    `
        : sql.empty()
    }
    ${
      input.mirrorOwner && input.carrierName
        ? sql`
      UNION ALL
      -- A purchased postal label proves direction for a tracking-only mirror.
      -- No carrier inbox, checkout, conflicting receipt or member edit may be overridden.
      SELECT DISTINCT p.id, true,
        (NOT EXISTS (SELECT 1 FROM candidates) OR EXISTS (
          SELECT 1 FROM receipts r WHERE r."purchaseId" = p.id
            AND r.matched = (SELECT count(*) FROM candidates)
        ))
        AND ${!input.requiredEmailId && !input.checkoutId}::boolean
        AND NOT EXISTS (SELECT 1 FROM "Decision" d WHERE d.subject = ${"shipment:" + input.shipmentId}
          AND d.channel = ${decisionChannel.enum.assignment} AND d.slot = 'purpose')
        AND coalesce(
          parcel->>'purpose' = ${shipmentPurpose.enum.outgoing}
          AND lower(trim(parcel->>'carrierName')) IN (lower(${input.carrierName}::text), lower(${family ?? input.carrierName}::text))
          AND EXISTS (
            SELECT FROM jsonb_array_elements(parcel->'observations') event
            WHERE event->>'kind' = ${shipmentEventKind.enum.label_created}
              AND ${shipmentTrackingKeySql(sql`event->>'trackingNumber'`)} = ${number}
              AND lower(trim(event->>'carrierName')) = lower(trim(parcel->>'carrierName'))
          ), false),
        -- Keep superseded labels as rival purchases, without letting them
        -- prove direction or veto current evidence on the same purchase.
        ${currentOrderObservationSql(sql`('purchaseEvent:order:vendor:' || p."vendorId" || ':' ||
          coalesce("SourceOrderObservation"."orderScopeKey", ${normalizedOrderIdSql(sql`p."orderId"`)}))`)}
      FROM "SourceOrderObservation"
      CROSS JOIN LATERAL jsonb_array_elements("SourceOrderObservation".extraction#>'{candidate,shipments}') parcel
      JOIN "Purchase" p ON p.id = "SourceOrderObservation"."purchaseId" AND p."vendorId" = "SourceOrderObservation"."vendorId" AND ${notDeleted("p")}
      JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
      LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
      CROSS JOIN shipment_window w
      WHERE "SourceOrderObservation"."sourceKind" = ${importSourceKind.enum.vendor_export} AND "SourceOrderObservation"."ledgerPartyId" = ${input.mirrorOwner}::uuid
        AND ${purchaseOwnerMatchesPartySql({
          purchaserOverrideId: sql`p."purchaserOverrideId"`,
          accountPartyId: sql`account."ledgerPartyId"`,
          partyId: sql`"SourceOrderObservation"."ledgerPartyId"`,
          mode: "requireKnownOwner",
        })}
        AND ${shipmentTrackingKeySql(sql`parcel->>'trackingNumber'`)} = ${number}
        AND p."lifecycleDisposition" = ${purchaseLifecycleDisposition.enum.active} AND p.date BETWEEN w.last_day - ${SHIPMENT_IDENTITY_PERIOD_DAYS}::int AND w.first_day + ${SHIPMENT_IDENTITY_PERIOD_DAYS}::int
        AND "SourceOrderObservation".extraction->>'status' = ${"ready" satisfies ImportExtractionOutcome["status"]}
        AND "SourceOrderObservation".extraction#>>'{candidate,orderId}' = p."orderId"
        AND "SourceOrderObservation".extraction#>'{candidate,lines}' @> jsonb_build_array(jsonb_build_object(
          'lineKind',${expenseLineKindSchema.enum.shipping}::text))
        AND NOT EXISTS (SELECT 1 FROM "AuditLog" a WHERE a."entityKind" = ${auditEntitySchema.enum.shipment}
          AND a."entityId" = ${input.shipmentId}::uuid AND a.action = ${auditLogActionSchema.enum.update} AND a.changes ? 'purpose')
        AND NOT EXISTS (SELECT 1 FROM LATERAL ${shipmentIdentityCandidatesSql(
          sql`jsonb_build_array(jsonb_build_object('trackingNumber', ${number}::text))`,
          sql`least(w.first_day, p.date)`,
          sql`greatest(w.last_day, p.date)`,
        )} rival WHERE rival.id <> ${input.shipmentId}::uuid)
    `
        : sql.empty()
    }
    )
    SELECT "purchaseId", bool_or(outgoing) FILTER (WHERE current_evidence) AS outgoing,
      coalesce(bool_and(compatible) FILTER (WHERE current_evidence), false) AS compatible
    FROM matches GROUP BY "purchaseId"
    LIMIT 2
  `);
  const [match, rival] = rows.rows;
  if (!match?.compatible || rival) return null;
  return {
    purchaseId: parseEntityId("purchase", match.purchaseId),
    ...(match.outgoing ? { outgoingLabel: true } : {}),
    orderId: null,
  };
}

type CarrierOnlyCandidateInput = {
  shipmentId: ShipmentId;
  trackingNumber: string;
  carrierName: string | null;
  requiredEmailId?: EmailId;
  checkoutId?: ShopOrderId;
  noticeOwner: LedgerPartyId | null;
  mirrorOwner: LedgerPartyId | null;
};

const canonicalShipmentId = (id: ShipmentId): ShipmentId =>
  parseEntityId("shipment", id.toLowerCase());

/**
 * Sound superset prefilter for a batch of carrier-only Shipments. Returns every
 * `shipmentId` that has at least one bounded-window candidate Email with a
 * direct live Purchase association (`EmailTrackingRef` or indexed
 * `structuredSignals->'resolvedTracking'`), checkout override, short tracking
 * key, or active `vendor_export` shipping-label Purchase in window, so unlinked
 * carrier-only parcels (including pages with unlinked merchant Emails) resolve
 * to `null` in one query without duplicating {@link resolveCarrierOnlyPurchase}.
 */
async function filterCarrierOnlyCandidates(
  db: RepositoryQueryInput,
  items: readonly CarrierOnlyCandidateInput[],
): Promise<Set<ShipmentId>> {
  const candidates = new Set<ShipmentId>();
  const toPrefilter: Array<{
    shipmentId: ShipmentId;
    number: string;
    refKey: string;
    mirrorOwner: LedgerPartyId | null;
  }> = [];

  for (const item of items) {
    const shipmentId = canonicalShipmentId(item.shipmentId);
    const number = shipmentTrackingIdentityNumber(item.trackingNumber);
    if (number.length < 8 || !/\d/u.test(number)) continue;
    const refKey = shipmentTrackingComparisonKey(number);
    if (item.checkoutId || refKey.length < 8) {
      candidates.add(shipmentId);
      continue;
    }
    toPrefilter.push({
      shipmentId,
      number,
      refKey,
      mirrorOwner:
        item.mirrorOwner && item.carrierName ? item.mirrorOwner : null,
    });
  }

  if (!toPrefilter.length) return candidates;

  const refBranch = emailTrackingRefCandidatesSql(
    toPrefilter.map((row) => row.refKey),
  );
  if (!refBranch) {
    for (const row of toPrefilter) candidates.add(row.shipmentId);
    return candidates;
  }

  const req = requestedRows(
    toPrefilter.map((row) => ({
      shipmentId: row.shipmentId,
      number: row.number,
      mirrorOwner: row.mirrorOwner,
    })),
    { shipmentId: "uuid", number: "text", mirrorOwner: "uuid" },
    "req",
  );
  const hasMirrorLookups = toPrefilter.some((row) => row.mirrorOwner !== null);

  const hitRows = await repositoryQueries(db).execute<{ shipmentId: string }>(
    sql`
      WITH req AS MATERIALIZED (
        SELECT
          ${req.col("shipmentId")} AS "shipmentId",
          ${req.col("number")} AS number,
          ${req.col("mirrorOwner")} AS "mirrorOwner"
        FROM ${req.from}
      ),
      req_windows AS MATERIALIZED (
        SELECT
          r."shipmentId",
          r.number,
          r."mirrorOwner",
          w.first_day,
          w.last_day,
          ((w.last_day - ${SHIPMENT_IDENTITY_PERIOD_DAYS}::int)::timestamp
            AT TIME ZONE 'America/Los_Angeles' AT TIME ZONE 'UTC') AS received_from,
          ((w.first_day + ${SHIPMENT_IDENTITY_PERIOD_DAYS + 1}::int)::timestamp
            AT TIME ZONE 'America/Los_Angeles' AT TIME ZONE 'UTC') AS received_to
        FROM req r
        CROSS JOIN LATERAL ${shipmentIdentityWindowSql(sql`r."shipmentId"`)} w
      ),
      window_bounds AS MATERIALIZED (
        SELECT
          min(received_from) AS min_from,
          max(received_to) AS max_to
        FROM req_windows
      ),
      ref_emails AS MATERIALIZED (
        ${refBranch}
      ),
      email_hits AS (
        SELECT DISTINCT r."shipmentId"
        FROM ref_emails c
        JOIN "Email" ON "Email".id = c.id
        JOIN req_windows r
          ON "Email"."receivedAt" >= r.received_from
          AND "Email"."receivedAt" < r.received_to
          AND "Email"."trackingKeys" @> jsonb_build_array(jsonb_build_object('number', r.number))
        WHERE ${notDeleted("Email")}
          AND "Email"."mailKeysChecksum" = "Email".checksum
          AND "Email"."structuredSignals"->>'carrierFeed' IS NULL
          AND NOT ${isNotificationSenderSql(sql`"Email"`)}
          AND EXISTS (
            SELECT 1
            FROM LATERAL (${directEmailPurchaseAssociationsSql()}) linked
            JOIN "Purchase" p ON p.id = linked."purchaseId" AND ${notDeleted("p")}
          )
      ),
      resolved_tracking_hits AS (
        SELECT DISTINCT r."shipmentId"
        FROM "Email"
        JOIN req_windows r
          ON "Email"."receivedAt" >= r.received_from
          AND "Email"."receivedAt" < r.received_to
          AND "Email"."structuredSignals"->'resolvedTracking' @> jsonb_build_array(jsonb_build_object('number', r.number))
        WHERE ${notDeleted("Email")}
          AND "Email"."receivedAt" >= (SELECT min_from FROM window_bounds)
          AND "Email"."receivedAt" < (SELECT max_to FROM window_bounds)
          AND "Email"."mailKeysChecksum" = "Email".checksum
          AND "Email"."structuredSignals" IS NOT NULL
          AND "Email"."structuredSignals" ? 'resolvedTracking'
          AND "Email"."structuredSignals"->>'carrierFeed' IS NULL
          AND NOT ${isNotificationSenderSql(sql`"Email"`)}
          AND EXISTS (
            SELECT 1
            FROM LATERAL (${directEmailPurchaseAssociationsSql()}) linked
            JOIN "Purchase" p ON p.id = linked."purchaseId" AND ${notDeleted("p")}
          )
      )
      ${
        hasMirrorLookups
          ? sql`,
      mirror_hits AS (
        SELECT DISTINCT r."shipmentId"
        FROM req_windows r
        JOIN "SourceOrderObservation" obs
          ON obs."sourceKind" = ${importSourceKind.enum.vendor_export}
          AND obs."ledgerPartyId" = r."mirrorOwner"
          AND obs.extraction->>'status' = ${"ready" satisfies ImportExtractionOutcome["status"]}
        JOIN "Purchase" p
          ON p.id = obs."purchaseId"
          AND p."vendorId" = obs."vendorId"
          AND ${notDeleted("p")}
          AND p."lifecycleDisposition" = ${purchaseLifecycleDisposition.enum.active}
          AND p.date BETWEEN r.last_day - ${SHIPMENT_IDENTITY_PERIOD_DAYS}::int
            AND r.first_day + ${SHIPMENT_IDENTITY_PERIOD_DAYS}::int
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE
            WHEN jsonb_typeof(obs.extraction#>'{candidate,shipments}') = 'array'
              THEN obs.extraction#>'{candidate,shipments}'
            ELSE '[]'::jsonb
          END
        ) parcel
        WHERE r."mirrorOwner" IS NOT NULL
          AND ${shipmentTrackingKeySql(sql`parcel->>'trackingNumber'`)} = r.number
      )`
          : sql.empty()
      }
      SELECT "shipmentId"::text AS "shipmentId" FROM email_hits
      UNION
      SELECT "shipmentId"::text AS "shipmentId" FROM resolved_tracking_hits
      ${
        hasMirrorLookups
          ? sql`
      UNION
      SELECT "shipmentId"::text AS "shipmentId" FROM mirror_hits`
          : sql.empty()
      }
    `,
  );

  for (const row of hitRows.rows) {
    candidates.add(parseEntityId("shipment", row.shipmentId.toLowerCase()));
  }
  return candidates;
}

type ShipmentPurchaseSourceRow = {
  ownerId: LedgerPartyId | null;
  emailId: string | null;
  shopOrderId: string | null;
  mirrorCarrier: string | null;
  carrierOnly: boolean;
  neutral: boolean;
  sender: string | null;
  subject: string | null;
  retained: ExtractedCaptureEvidence | null;
};

/** Carrier alerts and tracking mirrors describe the parcel without establishing a buyer. */
async function shipmentPurchaseSourcesByShipment(
  db: RepositoryQueryInput,
  shipmentRows: readonly { id: ShipmentId; trackingNumber: string | null }[],
): Promise<Map<ShipmentId, ShipmentPurchaseSourceRow[]>> {
  const byShipment = new Map<ShipmentId, ShipmentPurchaseSourceRow[]>();
  if (!shipmentRows.length) return byShipment;
  const normalizedRows = shipmentRows.map((row) => ({
    id: canonicalShipmentId(row.id),
    trackingNumber: row.trackingNumber,
  }));
  for (const row of normalizedRows) byShipment.set(row.id, []);

  const q = repositoryQueries(db);
  const targetReq = requestedRows(
    normalizedRows,
    { id: "uuid", trackingNumber: "text" },
    "target",
  );
  const shipmentIds = normalizedRows.map((row) => row.id);

  // Retired sources still constrain ownership but cannot prove a carrier exception.
  const captures = await q.execute<
    ShipmentPurchaseSourceRow & { shipmentId: string }
  >(sql`
    WITH target_shipments AS MATERIALIZED (
      SELECT
        ${targetReq.col("id")} AS id,
        ${targetReq.col("trackingNumber")} AS "trackingNumber"
      FROM ${targetReq.from}
    ),
    captures AS (
      SELECT ob."shipmentId", soc."captureId" AS id
      FROM "ShipmentObservation" ob
      JOIN "ShipmentObservationCapture" soc ON soc."observationId" = ob.id
      WHERE ob."shipmentId" = ANY(${uuidArrayParam(shipmentIds)})
      UNION
      SELECT ob."shipmentId", ob."sourceCaptureId"
      FROM "ShipmentObservation" ob
      WHERE ob."shipmentId" = ANY(${uuidArrayParam(shipmentIds)})
    )
    SELECT
      captures."shipmentId"::text AS "shipmentId",
      ssc."emailId", ssc."shopOrderId", ssc.source->>'carrierName' AS "mirrorCarrier", e.sender, e.subject, coalesce(e."ledgerPartyId", so."ledgerPartyId") AS "ownerId",
      ssc.source->>'kind' = ANY(${textArrayParam(["tracking_page", "carrier_api"] satisfies ShipmentEvidenceSource["kind"][])}) AS neutral,
      CASE WHEN ${notDeleted("e")} AND e.checksum = ssc.checksum
        AND ${isNotificationSenderSql(sql`e`)}
        AND (e."structuredSignals"->>'carrierFeed' IS NULL OR e."mailKeysChecksum" IS DISTINCT FROM e.checksum)
        THEN ssc."extractedEvidence" END AS retained, (
      ssc.source->>'kind' IN ('sms_export', 'sms_message')
      OR (ssc.source->>'kind' = ${"shop_order" satisfies ShipmentEvidenceSource["kind"]} AND so.id IS NOT NULL AND ${notDeleted("so")} AND ${shopTrackingOnlySql(sql`so`)}
        AND ${shipmentTrackingKeySql(sql`ssc.source->>'trackingNumber'`)} = ${shipmentTrackingKeySql(sql`s."trackingNumber"`)})
      OR (${notDeleted("e")} AND e.checksum = ssc.checksum AND ${carrierNotificationSql(sql`e`, sql`s."trackingNumber"`)})
    ) IS TRUE AS "carrierOnly"
    FROM captures
    JOIN target_shipments s ON s.id = captures."shipmentId"
    JOIN "ShipmentSourceCapture" ssc ON ssc.id = captures.id
    LEFT JOIN "ShopOrder" so ON so.id = ssc."shopOrderId"
    LEFT JOIN "Email" e ON e.id = ssc."emailId"
  `);

  const primaryByShipment = new Map(
    normalizedRows.map((row) => [
      row.id,
      row.trackingNumber && shipmentTrackingIdentityNumber(row.trackingNumber),
    ]),
  );

  // Older carrier captures predate structured feeds. Re-read the retained
  // body with the same parser so a digest's Outbound section stays excluded.
  for (const row of captures.rows) {
    const sid = parseEntityId("shipment", row.shipmentId.toLowerCase());
    const primary = primaryByShipment.get(sid);
    if (!row.carrierOnly && row.retained && primary) {
      const feed = parseCarrierEmail({
        sender: row.sender,
        subject: row.subject,
        text: row.retained.texts.join("\n"),
        links: row.retained.links.map(({ href }) => href),
        receivedDay: null,
      });
      row.carrierOnly =
        feed?.packages.some((parcel) => parcel.trackingNumber === primary) ??
        false;
    }
    byShipment.get(sid)?.push(row);
  }
  return byShipment;
}

async function shipmentPurchaseSources(
  db: RepositoryQueryInput,
  shipmentRow: { id: ShipmentId; trackingNumber: string | null },
) {
  const id = canonicalShipmentId(shipmentRow.id);
  return (
    (await shipmentPurchaseSourcesByShipment(db, [shipmentRow])).get(id) ?? []
  );
}

export type ResolveShipmentPurchaseOptions = {
  extraOrderIds?: readonly string[];
  carrierOnlyEmailId?: EmailId;
  checkoutId?: ShopOrderId;
};

type EligibleUnlinkedShipment = {
  id: ShipmentId;
  orderId: string | null;
  purchaseId: PurchaseId | null;
  purchaseAssociationReviewed: boolean;
  trackingNumber: string | null;
  extraTrackingNumbers: readonly { trackingNumber: string }[] | null;
  createdAt: Date;
  purpose: typeof shipment.$inferSelect.purpose;
  carrierName: string | null;
};

type MerchantShipmentBatchItem = {
  shipmentRow: EligibleUnlinkedShipment;
  options: ResolveShipmentPurchaseOptions | undefined;
  emailIds: EmailId[];
  shopOrderIds: ShopOrderId[];
};

async function resolveCarrierOnlyShipmentsBatch(
  db: RepositoryQueryInput,
  carrierOnlyItems: readonly CarrierOnlyCandidateInput[],
  resolved: Map<ShipmentId, ResolvedShipmentPurchase>,
): Promise<void> {
  if (carrierOnlyItems.length === 1) {
    const item = carrierOnlyItems[0]!;
    const match = await resolveCarrierOnlyPurchase(db, item);
    if (match) resolved.set(item.shipmentId, match);
    return;
  }
  if (carrierOnlyItems.length <= 1) return;
  const candidateIds = await filterCarrierOnlyCandidates(db, carrierOnlyItems);
  for (const item of carrierOnlyItems) {
    if (!candidateIds.has(item.shipmentId)) continue;
    const match = await resolveCarrierOnlyPurchase(db, item);
    if (match) resolved.set(item.shipmentId, match);
  }
}

function extractShipmentOrderAndTrackingLookup(input: {
  shipmentRow: EligibleUnlinkedShipment;
  options: ResolveShipmentPurchaseOptions | undefined;
  emailRows: ReadonlyArray<{
    orderKeys: string[] | null;
    orderMailId: string | null;
    receivedAt: Date | null;
    vendorId: VendorId | null;
  }>;
  shopRows: ReadonlyArray<{
    vendorId: VendorId | null;
    rawPayload: unknown;
  }>;
  ownerIds: readonly LedgerPartyId[];
  eventsByOrderMailId: ReadonlyMap<string, Array<{ orderId: string | null }>>;
}): {
  vendorIds: VendorId[];
  resolvedOrderId: string | null;
  orderLookup: ShipmentOrderPurchaseLookup | null;
  trackingLookup: TrackingLinkedPurchaseLookup | null;
} | null {
  const {
    shipmentRow,
    options,
    emailRows,
    shopRows,
    ownerIds,
    eventsByOrderMailId,
  } = input;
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
  for (const row of emailRows) {
    if (!row.orderMailId) continue;
    for (const eventRow of eventsByOrderMailId.get(row.orderMailId) ?? []) {
      recordOrderCandidate(eventRow.orderId);
    }
  }
  for (const row of shopRows) {
    recordOrderCandidate(extractShopPayloadOrderId(row.rawPayload));
  }

  const vendorIds = [
    ...new Set<VendorId>([
      ...emailRows.flatMap((row) => (row.vendorId ? [row.vendorId] : [])),
      ...shopRows.flatMap((row) => (row.vendorId ? [row.vendorId] : [])),
    ]),
  ];
  if (vendorIds.length > 1) return null;

  const resolvedOrderId =
    orderByNormalized.size === 1 ? [...orderByNormalized.values()][0]! : null;
  const orderLookup = resolvedOrderId
    ? {
        shipmentId: shipmentRow.id,
        orderId: resolvedOrderId,
        vendorId: vendorIds[0] ?? null,
        ownerIds,
      }
    : null;

  const trackingNumbers = [
    ...new Set(
      [
        shipmentRow.trackingNumber,
        ...(shipmentRow.extraTrackingNumbers ?? []).map(
          (extra) => extra.trackingNumber,
        ),
      ]
        .flatMap((raw) => (raw ? [shipmentTrackingComparisonKey(raw)] : []))
        .filter((number) => number.length >= 8),
    ),
  ];
  let trackingLookup: TrackingLinkedPurchaseLookup | null = null;
  if (trackingNumbers.length && ownerIds.length) {
    const captureDates = emailRows.flatMap((row) =>
      row.receivedAt ? [row.receivedAt.getTime()] : [],
    );
    const windowStart = captureDates.length
      ? new Date(Math.min(...captureDates))
      : shipmentRow.createdAt;
    const windowEnd = captureDates.length
      ? new Date(Math.max(...captureDates))
      : shipmentRow.createdAt;
    trackingLookup = {
      shipmentId: shipmentRow.id,
      trackingNumbers,
      ownerIds,
      windowStart,
      windowEnd,
    };
  }
  return { vendorIds, resolvedOrderId, orderLookup, trackingLookup };
}

async function resolveMerchantShipmentsBatch(
  db: RepositoryQueryInput,
  merchantItems: readonly MerchantShipmentBatchItem[],
  resolved: Map<ShipmentId, ResolvedShipmentPurchase>,
): Promise<void> {
  if (!merchantItems.length) return;
  const q = repositoryQueries(db);
  const allEmailIds = [
    ...new Set(merchantItems.flatMap((item) => item.emailIds)),
  ];
  const allShopOrderIds = [
    ...new Set(merchantItems.flatMap((item) => item.shopOrderIds)),
  ];

  const [allEmailRows, allShopRows] = await Promise.all([
    allEmailIds.length
      ? q
          .select({
            id: email.id,
            ledgerPartyId: email.ledgerPartyId,
            orderKeys: currentOrderKeys,
            orderMailId: email.orderMailId,
            receivedAt: email.receivedAt,
            vendorId: orderMail.vendorId,
          })
          .from(email)
          .leftJoin(orderMail, eq(orderMail.id, email.orderMailId))
          .where(
            and(
              sql`${email.id} = ANY(${uuidArrayParam(allEmailIds)})`,
              notDeleted(email),
            ),
          )
      : Promise.resolve([]),
    allShopOrderIds.length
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
            and(
              sql`${shopOrder.id} = ANY(${uuidArrayParam(allShopOrderIds)})`,
              notDeleted(shopOrder),
            ),
          )
      : Promise.resolve([]),
  ]);

  const emailById = new Map(allEmailRows.map((row) => [row.id, row]));
  const shopById = new Map(allShopRows.map((row) => [row.id, row]));

  const hydratedMerchant = merchantItems.map((item) => {
    const emailRows = item.emailIds.flatMap((id) => {
      const row = emailById.get(id);
      return row ? [row] : [];
    });
    const shopRows = item.shopOrderIds.flatMap((id) => {
      const row = shopById.get(id);
      return row ? [row] : [];
    });
    const ownerIds = [
      ...new Set<LedgerPartyId>([
        ...emailRows.map((row) => row.ledgerPartyId),
        ...shopRows.map((row) => row.ledgerPartyId),
      ]),
    ];
    const linkedFromShop = [
      ...new Set(
        shopRows.flatMap((row) =>
          row.linkedPurchaseId ? [row.linkedPurchaseId] : [],
        ),
      ),
    ];
    return { ...item, emailRows, shopRows, ownerIds, linkedFromShop };
  });

  // 1. If attached ShopOrders already point to a single live Purchase whose
  // owner does not conflict with any source on this Shipment, adopt it.
  const shopCandidatePurchaseIds = [
    ...new Set(
      hydratedMerchant.flatMap((item) =>
        item.linkedFromShop.length === 1 ? [item.linkedFromShop[0]!] : [],
      ),
    ),
  ];
  const shopTargetsById = new Map(
    (shopCandidatePurchaseIds.length
      ? await q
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
              sql`${purchase.id} = ANY(${uuidArrayParam(shopCandidatePurchaseIds)})`,
              notDeleted(purchase),
            ),
          )
      : []
    ).map((row) => [row.id, row]),
  );

  const step2Items: typeof hydratedMerchant = [];
  for (const item of hydratedMerchant) {
    if (item.linkedFromShop.length === 1) {
      const target = shopTargetsById.get(item.linkedFromShop[0]!);
      if (
        target &&
        item.ownerIds.every((ownerId) =>
          purchaseOwnerMatchesParty({
            purchaserOverrideId: target.purchaserOverrideId,
            accountPartyId: target.accountPartyId,
            partyId: ownerId,
            mode: "allowUnowned",
          }),
        )
      ) {
        resolved.set(item.shipmentRow.id, {
          purchaseId: target.id,
          orderId: null,
        });
        continue;
      }
    }
    step2Items.push(item);
  }

  if (!step2Items.length) return;

  // 2. Collect explicit merchant orderId and vendorId from Shipment + captures.
  const allOrderMailIds = [
    ...new Set(
      step2Items.flatMap((item) =>
        item.emailRows.flatMap((row) =>
          row.orderMailId ? [row.orderMailId] : [],
        ),
      ),
    ),
  ];
  const allEventRows = allOrderMailIds.length
    ? await q
        .select({
          orderMailId: orderMailEvent.orderMailId,
          orderId: orderMailEvent.orderId,
        })
        .from(orderMailEvent)
        .where(
          and(
            sql`${orderMailEvent.orderMailId} = ANY(${uuidArrayParam(allOrderMailIds)})`,
            isNull(orderMailEvent.supersededAt),
            unwithdrawnMailEventSql(sql`${orderMailEvent.id}`),
          ),
        )
    : [];

  const eventsByOrderMailId = new Map<
    string,
    Array<{ orderId: string | null }>
  >();
  for (const row of allEventRows) {
    const list = eventsByOrderMailId.get(row.orderMailId) ?? [];
    list.push({ orderId: row.orderId });
    eventsByOrderMailId.set(row.orderMailId, list);
  }

  const orderLookups: ShipmentOrderPurchaseLookup[] = [];
  const trackingLookups: TrackingLinkedPurchaseLookup[] = [];
  const preparedStep2: Array<{
    shipmentId: ShipmentId;
    ownerIds: readonly LedgerPartyId[];
    vendorIds: readonly VendorId[];
    resolvedOrderId: string | null;
  }> = [];

  for (const item of step2Items) {
    const extracted = extractShipmentOrderAndTrackingLookup({
      shipmentRow: item.shipmentRow,
      options: item.options,
      emailRows: item.emailRows,
      shopRows: item.shopRows,
      ownerIds: item.ownerIds,
      eventsByOrderMailId,
    });
    if (!extracted) continue;
    if (extracted.orderLookup) orderLookups.push(extracted.orderLookup);
    if (extracted.trackingLookup)
      trackingLookups.push(extracted.trackingLookup);
    preparedStep2.push({
      shipmentId: item.shipmentRow.id,
      ownerIds: item.ownerIds,
      vendorIds: extracted.vendorIds,
      resolvedOrderId: extracted.resolvedOrderId,
    });
  }

  const [orderPurchaseByShipment, trackingLinkedByShipment] = await Promise.all(
    [
      findUniquePurchasesForShipmentOrdersBatch(db, orderLookups),
      findTrackingLinkedPurchasesBatch(db, trackingLookups),
    ],
  );

  for (const item of preparedStep2) {
    const orderPurchaseId =
      orderPurchaseByShipment.get(item.shipmentId) ?? null;
    const chosen = chooseShipmentPurchase({
      trackingLinked: trackingLinkedByShipment.get(item.shipmentId) ?? [],
      orderPurchaseId,
      ownerIds: item.ownerIds,
      vendorIds: item.vendorIds,
    });
    if (!chosen) continue;
    resolved.set(item.shipmentId, {
      purchaseId: chosen,
      orderId: chosen === orderPurchaseId ? item.resolvedOrderId : null,
    });
  }
}

/**
 * Batched entry point for the one authoritative Shipment-to-Purchase linker.
 * Resolves a set of unlinked, unreviewed live `Shipment`s in constant `O(1)`
 * queries across the page instead of per-shipment N+1 loops. Single-item
 * callers delegate here through {@link resolveShipmentPurchaseFromSources}.
 */
export async function resolveShipmentsPurchasesFromSources(
  db: RepositoryQueryInput,
  rawShipmentIds: readonly ShipmentId[],
  optionsByShipment?: ReadonlyMap<ShipmentId, ResolveShipmentPurchaseOptions>,
): Promise<Map<ShipmentId, ResolvedShipmentPurchase>> {
  const shipmentIds = [...new Set(rawShipmentIds.map(canonicalShipmentId))];
  const resolved = new Map<ShipmentId, ResolvedShipmentPurchase>();
  if (!shipmentIds.length) return resolved;

  const normalizedOptions = optionsByShipment
    ? new Map(
        [...optionsByShipment.entries()].map(([id, opts]) => [
          canonicalShipmentId(id),
          opts,
        ]),
      )
    : undefined;

  const q = repositoryQueries(db);
  const shipmentRows = await q
    .select({
      id: shipment.id,
      orderId: shipment.orderId,
      purchaseId: shipment.purchaseId,
      purchaseAssociationReviewed: shipment.purchaseAssociationReviewed,
      trackingNumber: shipment.trackingNumber,
      extraTrackingNumbers: shipment.extraTrackingNumbers,
      createdAt: shipment.createdAt,
      purpose: shipment.purpose,
      carrierName: vendor.name,
    })
    .from(shipment)
    .leftJoin(vendor, eq(vendor.id, shipment.carrierId))
    .where(
      and(
        sql`${shipment.id} = ANY(${uuidArrayParam(shipmentIds)})`,
        isNull(shipment.purchaseId),
        eq(shipment.purchaseAssociationReviewed, false),
        notDeleted(shipment),
      ),
    );

  if (!shipmentRows.length) return resolved;

  const capturesByShipment = await shipmentPurchaseSourcesByShipment(
    db,
    shipmentRows,
  );

  const carrierOnlyItems: CarrierOnlyCandidateInput[] = [];
  const merchantItems: MerchantShipmentBatchItem[] = [];

  for (const shipmentRow of shipmentRows) {
    const shipmentId = canonicalShipmentId(shipmentRow.id);
    const options = normalizedOptions?.get(shipmentId);
    const captures = capturesByShipment.get(shipmentId) ?? [];
    const incoming =
      shipmentRow.purpose === "incoming" || shipmentRow.purpose === "unknown";
    const onlyCarrierSources =
      captures.some((row) => row.carrierOnly) &&
      captures.every((row) => row.carrierOnly || row.neutral);

    if (incoming && onlyCarrierSources && shipmentRow.trackingNumber) {
      const noticeOwners = new Set(
        captures.flatMap((row) =>
          row.emailId && row.ownerId ? [row.ownerId] : [],
        ),
      );
      // A tracking-only Shop capture may predate the corresponding carrier Vendor.
      // Conflicting retained claims cannot establish a label's direction.
      const carriers = new Set(
        [
          shipmentRow.carrierName,
          ...captures.map((row) =>
            row.shopOrderId ? row.mirrorCarrier : null,
          ),
        ].flatMap((name) =>
          name?.trim()
            ? [carrierFamilyName(name) ?? name.trim().toLowerCase()]
            : [],
        ),
      );
      if (carriers.size > 1) continue;
      carrierOnlyItems.push({
        mirrorOwner: captures.every(
          (row) => row.shopOrderId && row.ownerId === captures[0]?.ownerId,
        )
          ? (captures[0]?.ownerId ?? null)
          : null,
        noticeOwner: noticeOwners.size === 1 ? [...noticeOwners][0]! : null,
        shipmentId: shipmentRow.id,
        trackingNumber: shipmentRow.trackingNumber,
        carrierName: shipmentRow.carrierName ?? [...carriers][0] ?? null,
        requiredEmailId: options?.carrierOnlyEmailId,
        checkoutId: options?.checkoutId,
      });
      continue;
    }

    if (
      options?.carrierOnlyEmailId ||
      options?.checkoutId ||
      onlyCarrierSources
    )
      continue;

    const emailIds = [
      ...new Set(
        captures.flatMap((row) =>
          row.emailId && !(incoming && row.carrierOnly)
            ? [parseEntityId("email", row.emailId)]
            : [],
        ),
      ),
    ];
    const shopOrderIds = [
      ...new Set(
        captures.flatMap((row) =>
          row.shopOrderId && !(incoming && row.carrierOnly)
            ? [parseEntityId("shopOrder", row.shopOrderId)]
            : [],
        ),
      ),
    ];
    merchantItems.push({ shipmentRow, options, emailIds, shopOrderIds });
  }

  await resolveCarrierOnlyShipmentsBatch(db, carrierOnlyItems, resolved);
  await resolveMerchantShipmentsBatch(db, merchantItems, resolved);
  return resolved;
}

/**
 * The one authoritative Shipment-to-Purchase linker. Inspects an unlinked,
 * unreviewed live `Shipment` and all of its attached `ShipmentSourceCapture`s
 * to resolve a unique live `Purchase`. Incoming carrier-only parcels require
 * a directly linked merchant Email from the purchasing member. Otherwise:
 * 1. An attached live `ShopOrder.linkedPurchaseId` (unique and owner-compatible), else
 * 2. The tracking bridge and the order number together
 *    ({@link chooseShipmentPurchase}): live Emails printing the Shipment's
 *    tracking number that are directly linked to one Purchase, and a unique
 *    normalized merchant `orderId` (from `Shipment.orderId`, attached
 *    `Email.orderKeys` / `OrderMailEvent.orderId`, or `ShopOrder.rawPayload`)
 *    plus consistent `vendorId` (exact `(vendorId, orderId)` match, or
 *    unambiguous live `Purchase.orderId` when no vendor is attributed yet).
 *    The tracking bridge spans merchant and carrier order-number prefixes;
 *    when both resolve and disagree, nothing links.
 */
export async function resolveShipmentPurchaseFromSources(
  db: RepositoryQueryInput,
  shipmentId: ShipmentId,
  options?: ResolveShipmentPurchaseOptions,
): Promise<ResolvedShipmentPurchase | null> {
  const normalizedId = canonicalShipmentId(shipmentId);
  const results = await resolveShipmentsPurchasesFromSources(
    db,
    [normalizedId],
    options ? new Map([[normalizedId, options]]) : undefined,
  );
  return results.get(normalizedId) ?? null;
}

/**
 * Whenever a live `Shipment` has `purchaseId IS NOT NULL` AND is attached to
 * one or more unlinked live `ShopOrder`s, propagate `ShopOrder.linkedPurchaseId`
 * (using the same vendor / null / shared-email guard in
 * {@link findPurchaseForShopOrderViaShipment}).
 */
export async function propagateShipmentPurchaseToShopOrders(
  db: Database | DrizzleTransaction,
  shipmentId: ShipmentId,
): Promise<void> {
  const q = repositoryQueries(db);
  const [shipmentRow] = await q
    .select({ purchaseId: shipment.purchaseId })
    .from(shipment)
    .where(and(eq(shipment.id, shipmentId), notDeleted(shipment)))
    .limit(1);

  if (!shipmentRow?.purchaseId) return;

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

  let linked = false;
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
    if (updated.length > 0) linked = true;
  }

  if (linked)
    await recordChange(db, { kind: "source", categories: ["shopOrder"] });
}

// Several parcels and Shop orders can establish the same Email–Purchase link.
export async function findPurchasesForEmailViaShipment(
  db: RepositoryQueryInput,
  emailId: EmailId,
  /** Also those of another member, or deleted since. */
  anyPurchase = false,
): Promise<PurchaseId[]> {
  const rows = await repositoryQueries(db).execute<{ purchaseId: string }>(sql`
    WITH email_shipments AS (
      SELECT DISTINCT
        ssc."emailId",
        ob."shipmentId"
      FROM "ShipmentSourceCapture" ssc
      JOIN "ShipmentObservationCapture" soc ON soc."captureId" = ssc.id
      JOIN "ShipmentObservation" ob ON ob.id = soc."observationId"
      WHERE ssc."emailId" = ${emailId}::uuid
      UNION
      SELECT DISTINCT
        ssc."emailId",
        ob."shipmentId"
      FROM "ShipmentSourceCapture" ssc
      JOIN "ShipmentObservation" ob ON ob."sourceCaptureId" = ssc.id
      WHERE ssc."emailId" = ${emailId}::uuid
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
        ON ${shipmentTrackingKeySql(sql`s_tk."trackingNumber"`)}
           = ${shipmentTrackingKeySql(sql`tk.entry->>'number'`)}
       AND ${notDeleted("s_tk")}
      CROSS JOIN LATERAL ${shipmentIdentityWindowSql(sql`s_tk.id`)} w
      WHERE ${emailWithinShipmentIdentityPeriodSql(sql`e_tk."receivedAt"`)}
        AND e_tk.id = ${emailId}::uuid
        AND ${notDeleted("e_tk")}
        AND NULLIF(${shipmentTrackingKeySql(sql`tk.entry->>'number'`)}, '') IS NOT NULL
        AND NULLIF(${shipmentTrackingKeySql(sql`s_tk."trackingNumber"`)}, '') IS NOT NULL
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
        s."purchaseId"
      FROM email_shipments es
      JOIN "Shipment" s ON s.id = es."shipmentId" AND ${notDeleted("s")}
      WHERE s."purchaseId" IS NOT NULL
      UNION
      SELECT
        es."emailId",
        so."linkedPurchaseId" AS "purchaseId"
      FROM email_shipments es
      JOIN "Shipment" s ON s.id = es."shipmentId" AND ${notDeleted("s")}
      JOIN shipment_shop_orders sso ON sso."shipmentId" = s.id
      JOIN "ShopOrder" so ON so.id = sso."shopOrderId" AND ${notDeleted("so")}
      JOIN "Email" e_party ON e_party.id = es."emailId" AND ${notDeleted("e_party")}
      WHERE so."linkedPurchaseId" IS NOT NULL
        AND so."ledgerPartyId" = e_party."ledgerPartyId"
    )
    SELECT DISTINCT sp."purchaseId"
    FROM shipment_purchases sp
    JOIN "Email" e ON e.id = sp."emailId" AND ${notDeleted("e")}
    JOIN "Purchase" p ON p.id = sp."purchaseId"
    LEFT JOIN "VendorAccount" account
      ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE ${anyPurchase} OR (${notDeleted("p")} AND ${purchaseOwnerMatchesPartySql(
      {
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`e."ledgerPartyId"`,
        mode: "allowUnowned",
      },
    )})
  `);

  return rows.rows.map((row) => parseEntityId("purchase", row.purchaseId));
}

/** `readMailEvidenceForMails` stores no `EmailTrackingRef` shorter than this. */
const MIN_TRACKING_REF_LENGTH = 8;

const storedTrackingKeysSql = sql`CASE
  WHEN jsonb_typeof(e."trackingKeys") = 'array' THEN e."trackingKeys"
  ELSE '[]'::jsonb
END`;

/**
 * Bounded catch-up pass that dirties `emailState` scopes for unsettled live
 * `Email`s whose tracking numbers or shipment captures match a live linked
 * `Shipment`, when the Email has no live owner-eligible link to any live Purchase.
 *
 * It starts from linked Shipments and drops the Emails a live link already
 * settles before it reads any Email row. Nearly every Email a Shipment reaches
 * is linked, while the unsettled Emails none reaches fill thousands of pages.
 *
 * With `trackingRefsOnly`, `EmailTrackingRef` names the Emails a tracking
 * number reaches. It holds no number under eight characters, so a shorter
 * Shipment number still reads every unsettled Email's stored keys. Without
 * the option every number does, which also finds keys written without a ref.
 */
export async function dirtyUnsettledEmailsForLinkedShipmentsPage(
  db: Database,
  after: EmailId | null,
  options: {
    limit?: number;
    trackingRefsOnly?: boolean;
    shipmentIds?: readonly ShipmentId[];
  } = {},
): Promise<{ emailIds: EmailId[]; nextAfter: EmailId | null }> {
  if (options.shipmentIds && options.shipmentIds.length === 0) {
    return { emailIds: [], nextAfter: null };
  }
  const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
  const q = repositoryQueries(db);
  const afterFilter = (id: SQL) =>
    after ? sql`AND ${id} > ${after}::uuid` : sql``;
  const shipmentFilter = options.shipmentIds?.length
    ? sql`AND s.id = ANY(${uuidArrayParam([...new Set(options.shipmentIds)])})`
    : sql``;
  const scanned = options.trackingRefsOnly
    ? sql`length(l."comparisonKey") < ${MIN_TRACKING_REF_LENGTH}`
    : sql`true`;
  const rows = await q.execute<{ id: string }>(sql`
    WITH linked AS MATERIALIZED (
      SELECT
        s.id,
        ${shipmentTrackingKeySql(sql`s."trackingNumber"`)} AS "trackingKey",
        ${shipmentTrackingComparisonKeySql(sql`s."trackingNumber"`)} AS "comparisonKey",
        p."purchaserOverrideId",
        va."ledgerPartyId" AS "accountPartyId"
      FROM "Shipment" s
      JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" va
        ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      WHERE ${notDeleted("s")}
        ${shipmentFilter}
    ),
    settled AS MATERIALIZED (
      SELECT
        epl."emailId",
        lp."purchaserOverrideId",
        lva."ledgerPartyId" AS "accountPartyId"
      FROM "EmailPurchaseLink" epl
      JOIN "Purchase" lp ON lp.id = epl."purchaseId" AND ${notDeleted("lp")}
      LEFT JOIN "VendorAccount" lva
        ON lva.id = lp."vendorAccountId" AND ${notDeleted("lva")}
      WHERE epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
    ),
    reached AS MATERIALIZED (
      SELECT tr."emailId", l."trackingKey", l."purchaserOverrideId", l."accountPartyId"
      FROM linked l
      JOIN "EmailTrackingRef" tr
        ON ${shipmentTrackingComparisonKeySql(sql`tr."normalizedNumber"`)} = l."comparisonKey"
      WHERE NULLIF(l."trackingKey", '') IS NOT NULL
        ${afterFilter(sql`tr."emailId"`)}
      UNION
      SELECT ssc."emailId", NULL, l."purchaserOverrideId", l."accountPartyId"
      FROM linked l
      JOIN "ShipmentObservation" ob ON ob."shipmentId" = l.id
      JOIN "ShipmentObservationCapture" soc ON soc."observationId" = ob.id
      JOIN "ShipmentSourceCapture" ssc ON ssc.id = soc."captureId"
      WHERE ssc."emailId" IS NOT NULL
        ${afterFilter(sql`ssc."emailId"`)}
      UNION
      SELECT ssc."emailId", NULL, l."purchaserOverrideId", l."accountPartyId"
      FROM linked l
      JOIN "ShipmentObservation" ob ON ob."shipmentId" = l.id
      JOIN "ShipmentSourceCapture" ssc ON ssc.id = ob."sourceCaptureId"
      WHERE ssc."emailId" IS NOT NULL
        ${afterFilter(sql`ssc."emailId"`)}
    ),
    unlinked AS MATERIALIZED (
      SELECT r.*
      FROM reached r
      WHERE NOT EXISTS (
        SELECT 1
        FROM settled st
        WHERE st."emailId" = r."emailId"
          AND ${purchaseOwnerMatchesPartySql({
            purchaserOverrideId: sql`st."purchaserOverrideId"`,
            accountPartyId: sql`st."accountPartyId"`,
            partyId: sql`coalesce(r."purchaserOverrideId", r."accountPartyId")`,
            mode: "allowUnowned",
          })}
      )
    ),
    candidate_emails AS (
      SELECT e.id, e."ledgerPartyId"
      FROM "Email" e
      WHERE e.id = ANY(ARRAY(SELECT "emailId" FROM unlinked))
        AND ${notDeleted("e")}
        AND e.status = ${emailStatus.enum.unsettled}
        AND EXISTS (
          SELECT 1
          FROM unlinked u
          WHERE u."emailId" = e.id
            AND ${purchaseOwnerMatchesPartySql({
              purchaserOverrideId: sql`u."purchaserOverrideId"`,
              accountPartyId: sql`u."accountPartyId"`,
              partyId: sql`e."ledgerPartyId"`,
              mode: "allowUnowned",
            })}
            AND (u."trackingKey" IS NULL OR EXISTS (
              SELECT 1
              FROM jsonb_array_elements(${storedTrackingKeysSql}) AS tk(entry)
              WHERE ${shipmentTrackingKeySql(sql`tk.entry->>'number'`)} = u."trackingKey"
            ))
        )
      UNION
      SELECT e.id, e."ledgerPartyId"
      FROM "Email" e
      CROSS JOIN LATERAL jsonb_array_elements(${storedTrackingKeysSql}) AS tk(entry)
      JOIN linked l
        ON l."trackingKey" = ${shipmentTrackingKeySql(sql`tk.entry->>'number'`)}
       AND ${scanned}
      WHERE EXISTS (
          SELECT 1 FROM linked l
          WHERE NULLIF(l."trackingKey", '') IS NOT NULL AND ${scanned}
        )
        AND ${notDeleted("e")}
        AND e.status = ${emailStatus.enum.unsettled}
        AND NULLIF(l."trackingKey", '') IS NOT NULL
        ${afterFilter(sql`e.id`)}
        AND ${purchaseOwnerMatchesPartySql({
          purchaserOverrideId: sql`l."purchaserOverrideId"`,
          accountPartyId: sql`l."accountPartyId"`,
          partyId: sql`e."ledgerPartyId"`,
          mode: "allowUnowned",
        })}
    )
    SELECT c.id::text AS id
    FROM candidate_emails c
    WHERE NOT EXISTS (
      SELECT 1
      FROM settled st
      WHERE st."emailId" = c.id
        AND ${purchaseOwnerMatchesPartySql({
          purchaserOverrideId: sql`st."purchaserOverrideId"`,
          accountPartyId: sql`st."accountPartyId"`,
          partyId: sql`c."ledgerPartyId"`,
          mode: "allowUnowned",
        })}
    )
    ORDER BY c.id ASC
    LIMIT ${limit}
  `);

  const emailIds = rows.rows.map((row) => parseEntityId("email", row.id));
  return {
    emailIds,
    nextAfter:
      rows.rows.length === limit ? emailIds[emailIds.length - 1]! : null,
  };
}

// Ownership is checked on the Purchase's effective owner (purchaserOverrideId
// falling back to purchasing VendorAccount), never inferred from who paid.
export async function purchaseSourceOwner(db: Database, id: PurchaseId) {
  const [row] = await repositoryQueries(db)
    .select({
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
    .where(and(eq(purchase.id, id), notDeleted(purchase)))
    .for("share", { of: purchase });
  return row;
}

export async function assertPurchaseSourceOwner(
  db: Database,
  id: PurchaseId | null,
  ownerId: string | null,
) {
  if (!id || !ownerId) return;
  const row = await purchaseSourceOwner(db, id);
  if (!row)
    return constraintViolation("The Shipment's Purchase is no longer live.");
  if (
    !purchaseOwnerMatchesParty({
      purchaserOverrideId: row.purchaserOverrideId,
      accountPartyId: row.accountPartyId,
      partyId: ownerId,
    })
  )
    constraintViolation(
      "The shipment Email and Purchase belong to different members.",
    );
}

/** Interactive decisions still respect merchant and checkout account ownership. */
export async function assertMemberShipmentAssociation(
  db: Database,
  row: Pick<typeof shipment.$inferSelect, "id" | "trackingNumber" | "purpose">,
  purchaseId: PurchaseId | null,
) {
  if (!purchaseId) return;
  for (const source of await shipmentPurchaseSources(db, row)) {
    if (
      source.carrierOnly &&
      (row.purpose === "incoming" || row.purpose === "unknown")
    )
      continue;
    await assertPurchaseSourceOwner(db, purchaseId, source.ownerId);
  }
}
