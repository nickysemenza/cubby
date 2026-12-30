import { entitySchema } from "@cubby/schemas/entity";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import {
  parseEntityId,
  type LedgerPartyId,
  type PurchaseId,
  type ShopOrderId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { and, asc, eq, inArray, isNotNull, like, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  identityPairKey,
  identitySubjectPairKey,
  PURCHASE_WINDOW_DAYS,
} from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import { readShopOrderBridgeCandidates } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityExternalId, shopOrder } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { decision } from "~/server/db/tables/field-provenance";

const uuidSchema = z.uuid();

/**
 * Pairs a member's latest identity decision keeps apart, as
 * `identityPairKey` strings, for Transactions and Purchases. A later `same`
 * or `release` answer on a pair supersedes its `distinct`.
 */
export async function loadDistinctFinancePairs(
  db: Database,
): Promise<Set<string>> {
  const rows = await repositoryQueries(db)
    .select({
      subject: decision.subject,
      slot: decision.slot,
      kind: decision.kind,
    })
    .from(decision)
    .where(
      and(
        eq(decision.channel, decisionChannel.enum.identity),
        or(
          like(decision.subject, "financialTransaction:%"),
          like(decision.subject, "purchase:%"),
        ),
      ),
    )
    .orderBy(asc(decision.at), asc(decision.id));
  const latest = new Map<string, string>();
  for (const row of rows) {
    latest.set(identitySubjectPairKey(row.subject, row.slot), row.kind);
  }
  const distinct = new Set(
    [...latest].flatMap(([key, kind]) =>
      kind === decisionKind.enum.distinct ? [key] : [],
    ),
  );
  // A charge kept off a Purchase keeps the Purchase that holds it apart too.
  const { rows: holders } = await repositoryQueries(db).execute<{
    holder: string;
    other: string;
  }>(sql`
    SELECT 'purchase:' || a."purchaseId" AS holder, d.slot AS other
    FROM "DecisionCurrentState" d
    LEFT JOIN "Entity" merged ON merged.id::text = d."subjectKey"
    JOIN "FinancialTransactionAllocation" a ON ${notDeleted("a")}
      AND coalesce(merged."mergedIntoId"::text, d."subjectKey") = a."transactionId"::text
    WHERE d."subjectType" = ${entitySchema.enum.financialTransaction}
      AND d.channel = ${decisionChannel.enum.identity}
      AND d.kind = ${decisionKind.enum.distinct} AND d.slot LIKE 'purchase:%'`);
  for (const { holder, other } of holders)
    distinct.add(identitySubjectPairKey(holder, other));

  // A folded record's distinct decision still constrains its surviving keeper.
  const subjects = [...distinct].flatMap((key) => key.split("|"));
  const ids = [
    ...new Set(
      subjects.flatMap((subject) => {
        const [, id] = subject.split(":");
        return id && uuidSchema.safeParse(id).success ? [id] : [];
      }),
    ),
  ];
  if (!ids.length) return distinct;
  const redirects = await repositoryQueries(db)
    .select({ id: entityIdentity.id, keeperId: entityIdentity.mergedIntoId })
    .from(entityIdentity)
    .where(
      and(
        inArray(entityIdentity.id, ids),
        isNotNull(entityIdentity.mergedIntoId),
      ),
    );
  const keeperById = new Map<string, string>(
    redirects.map(({ id, keeperId }) => [id, keeperId!]),
  );
  const redirected = (subject: string) => {
    const [type, id] = subject.split(":");
    const keeper = id ? keeperById.get(id) : undefined;
    return keeper ? `${type}:${keeper}` : subject;
  };
  const redirectedPairs: string[] = [];
  for (const key of distinct) {
    const [subject, other] = key.split("|");
    if (subject && other)
      redirectedPairs.push(
        identitySubjectPairKey(redirected(subject), redirected(other)),
      );
  }
  for (const key of redirectedPairs) distinct.add(key);
  return distinct;
}

type CopyRecord = {
  copyId: PurchaseId;
  vendorId: VendorId;
  date: string;
  effectiveTotal: bigint;
  shopOrderId: ShopOrderId;
  ownerId: LedgerPartyId;
  shopifyOrderId: string | null;
};

type ForwardCandidate = {
  copyId: PurchaseId;
  candidateId: PurchaseId;
  date: string;
  vendorId: VendorId;
  ownerId: LedgerPartyId;
  effectiveTotal: bigint;
  hasAllocation: boolean;
};

type ReverseCopy = {
  candidateId: PurchaseId;
  copyId: PurchaseId;
  shopOrderId: ShopOrderId;
  ownerId: LedgerPartyId;
  shopifyOrderId: string | null;
};

function hasDifferentPlatformOrderId(
  copyShopifyOrderId: string | null,
  copyExternalIds: ReadonlySet<string> | undefined,
  candidatePlatformIds: ReadonlySet<string> | undefined,
): boolean {
  if (!candidatePlatformIds || candidatePlatformIds.size === 0) return false;
  const copyIds = new Set<string>();
  const trimmed = copyShopifyOrderId?.trim();
  if (trimmed) copyIds.add(trimmed);
  if (copyExternalIds) {
    for (const id of copyExternalIds) copyIds.add(id);
  }
  for (const pid of candidatePlatformIds) {
    if (!copyIds.has(pid)) return true;
  }
  return false;
}

type ObservedParcel = {
  shipmentId: string;
  purchaseId: string | null;
  purchaseOwnerId: string | null;
};

function hasObservedParcelVeto(
  copy: CopyRecord,
  observedParcels: readonly ObservedParcel[],
  validCandidateById: ReadonlyMap<string, ForwardCandidate>,
): boolean {
  for (const parcel of observedParcels) {
    if (parcel.purchaseId === null || parcel.purchaseId === copy.copyId) {
      continue;
    }
    if (
      parcel.purchaseOwnerId !== null &&
      parcel.purchaseOwnerId !== copy.ownerId
    ) {
      return true;
    }
    if (!validCandidateById.has(parcel.purchaseId)) {
      return true;
    }
  }
  return false;
}

type ProvisionalParcelWinner = {
  copy: CopyRecord;
  winner: ForwardCandidate;
  rivals: ReverseCopy[];
};

function resolveCopyTwin(input: {
  copy: CopyRecord;
  rawCandidates: readonly ForwardCandidate[];
  distinctPairs: ReadonlySet<string>;
  externalPlatformIdsByPurchase: ReadonlyMap<string, ReadonlySet<string>>;
  candidatePlatformIdsByPurchase: ReadonlyMap<string, ReadonlySet<string>>;
  observedParcels: readonly ObservedParcel[];
  bridgeRows: ReadonlyArray<{ purchaseId: PurchaseId }>;
  purchaseIdsWithShipments: ReadonlySet<string>;
  reverseByCandidate: ReadonlyMap<PurchaseId, readonly ReverseCopy[]>;
}):
  | { kind: "none" }
  | { kind: "proven"; winnerId: PurchaseId }
  | { kind: "provisional_parcel"; entry: ProvisionalParcelWinner } {
  const { copy } = input;
  const validCandidates = input.rawCandidates.filter(
    (cand) =>
      !input.distinctPairs.has(
        identityPairKey("purchase", copy.copyId, cand.candidateId),
      ) &&
      !hasDifferentPlatformOrderId(
        copy.shopifyOrderId,
        input.externalPlatformIdsByPurchase.get(copy.copyId),
        input.candidatePlatformIdsByPurchase.get(cand.candidateId),
      ),
  );
  if (validCandidates.length === 0) return { kind: "none" };

  const validCandidateById = new Map(
    validCandidates.map((cand) => [cand.candidateId as string, cand]),
  );

  // Apply parcel vetoes before choosing a winner (A3).
  if (hasObservedParcelVeto(copy, input.observedParcels, validCandidateById)) {
    return { kind: "none" };
  }

  // Branch 1: Shared parcel via readShopOrderBridgeCandidates.
  const sharedCandidateIds = new Set<PurchaseId>();
  for (const row of input.bridgeRows) {
    const matched = validCandidateById.get(row.purchaseId);
    if (matched) sharedCandidateIds.add(matched.candidateId);
  }
  if (sharedCandidateIds.size > 1) return { kind: "none" };
  if (sharedCandidateIds.size === 1) {
    const [winnerId] = [...sharedCandidateIds];
    const winner = validCandidateById.get(winnerId!)!;
    if (!winner.hasAllocation) return { kind: "none" };
    const rivals = (
      input.reverseByCandidate.get(winner.candidateId) ?? []
    ).filter((rev) => rev.copyId !== copy.copyId);
    return rivals.length === 0
      ? { kind: "proven", winnerId: winner.candidateId }
      : { kind: "provisional_parcel", entry: { copy, winner, rivals } };
  }

  // Branch 2: No shared parcel -> unique both ways, unless both sides have parcels.
  if (validCandidates.length !== 1) return { kind: "none" };
  const winner = validCandidates[0]!;
  if (!winner.hasAllocation) return { kind: "none" };

  const copyHasParcels =
    input.observedParcels.length > 0 ||
    input.purchaseIdsWithShipments.has(copy.copyId);
  const winnerHasParcels = input.purchaseIdsWithShipments.has(
    winner.candidateId,
  );
  if (copyHasParcels && winnerHasParcels) return { kind: "none" };

  const reverseRivals = (
    input.reverseByCandidate.get(winner.candidateId) ?? []
  ).filter((rev) => rev.copyId !== copy.copyId);
  if (reverseRivals.length > 0) return { kind: "none" };

  return { kind: "proven", winnerId: winner.candidateId };
}

/**
 * Single owner of the Shop-copy <-> paid-Purchase twin proof (set-based SQL).
 *
 * A copy is an active, live, unnumbered Purchase with no live settlement
 * allocations, linked from a single live USD `shopify` `ShopOrder` whose owner
 * matches the copy's known effective owner (`purchaserOverrideId ??
 * vendorAccount.ledgerPartyId`).
 *
 * A candidate is an active, live, numbered, USD Purchase of the same vendor,
 * same known owner, equal effective total (> 0), within `PURCHASE_WINDOW_DAYS`,
 * carrying no different live `shopify` `platform_order_id` alias and no
 * `distinct` identity decision with the copy. Unallocated numbered Purchases
 * count as rivals, while only a settled (allocated) candidate can win.
 */
export async function findShopOrderTwins(
  db: Database,
  copyIds: readonly PurchaseId[],
): Promise<Map<PurchaseId, PurchaseId>> {
  const uniqueCopyIds = [...new Set(copyIds)];
  if (uniqueCopyIds.length === 0) return new Map();

  const q = repositoryQueries(db);
  const activeDisposition = sqlEnumConstant(
    purchaseLifecycleDisposition,
    "active",
  );
  const vendorRole = sqlEnumConstant(expenseEconomicRoleSchema, "vendor");
  const shopifySource = sqlEnumConstant(shopOrderSource, "shopify");

  // 1. Load eligible unnumbered Shop copy Purchases.
  const copyQuery = await q.execute<{
    copyId: string;
    vendorId: string;
    date: string;
    effectiveTotalText: string | null;
    shopOrderId: string;
    ownerId: string;
    shopifyOrderId: string | null;
  }>(sql`
    SELECT
      p.id AS "copyId",
      p."vendorId" AS "vendorId",
      p.date::text AS "date",
      coalesce(
        p."statedTotalMinor",
        (
          SELECT sum(e."costMinor")
          FROM "Expense" e
          WHERE e."purchaseId" = p.id
            AND ${notDeleted("e")}
            AND e."economicRole" = ${vendorRole}
        )
      )::text AS "effectiveTotalText",
      so.id AS "shopOrderId",
      so."ledgerPartyId" AS "ownerId",
      so."shopifyOrderId" AS "shopifyOrderId"
    FROM "Purchase" p
    JOIN "ShopOrder" so
      ON so."linkedPurchaseId" = p.id
     AND ${notDeleted("so")}
     AND so.source = ${shopifySource}
    LEFT JOIN "VendorAccount" va
      ON va.id = p."vendorAccountId"
     AND ${notDeleted("va")}
    WHERE p.id = ANY(${uuidArrayParam(uniqueCopyIds)})
      AND ${notDeleted("p")}
      AND p."lifecycleDisposition" = ${activeDisposition}
      AND p."orderId" IS NULL
      AND p."vendorId" IS NOT NULL
      AND p.date IS NOT NULL
      AND (p."sourceCurrency" IS NULL OR p."sourceCurrency" = '' OR p."sourceCurrency" = 'USD')
      AND so.currency = 'USD'
      AND coalesce(p."purchaserOverrideId", va."ledgerPartyId") = so."ledgerPartyId"
      AND NOT EXISTS (
        SELECT 1
        FROM "FinancialTransactionAllocation" fta
        JOIN "FinancialTransaction" ft ON ft.id = fta."transactionId"
        WHERE fta."purchaseId" = p.id
          AND ${notDeleted("fta")}
          AND ${notDeleted("ft")}
      )
      AND (
        SELECT count(*)
        FROM "ShopOrder" so_count
        WHERE so_count."linkedPurchaseId" = p.id
          AND ${notDeleted("so_count")}
          AND so_count.source = ${shopifySource}
      ) = 1
  `);

  const copies: CopyRecord[] = [];
  for (const row of copyQuery.rows) {
    if (!row.effectiveTotalText) continue;
    const effectiveTotal = BigInt(row.effectiveTotalText);
    if (effectiveTotal <= 0n) continue;
    copies.push({
      copyId: parseEntityId("purchase", row.copyId),
      vendorId: parseEntityId("vendor", row.vendorId),
      date: row.date,
      effectiveTotal,
      shopOrderId: parseEntityId("shopOrder", row.shopOrderId),
      ownerId: parseEntityId("ledgerParty", row.ownerId),
      shopifyOrderId: row.shopifyOrderId,
    });
  }
  if (copies.length === 0) return new Map();

  const copyReq = requestedRows(
    copies.map((c) => ({
      copyId: c.copyId,
      vendorId: c.vendorId,
      ownerId: c.ownerId,
      date: c.date,
      effectiveTotal: c.effectiveTotal.toString(),
    })),
    {
      copyId: "uuid",
      vendorId: "uuid",
      ownerId: "uuid",
      date: "text",
      effectiveTotal: "numeric",
    },
    "shop_copy",
  );
  const copyShopOrderIds = copies.map((c) => c.shopOrderId);

  // 2. Load distinct decisions, forward candidates, bridge candidates, and raw
  // parcel observations (including unattached and other-member parcels for A3).
  const [distinctPairs, forwardQuery, bridgeCandidates, observedParcelQuery] =
    await Promise.all([
      loadDistinctFinancePairs(db),
      q.execute<{
        copyId: string;
        candidateId: string;
        date: string;
        vendorId: string;
        ownerId: string;
        effectiveTotalText: string;
        hasAllocation: boolean;
      }>(sql`
        SELECT
          ${copyReq.col("copyId")} AS "copyId",
          cand.id AS "candidateId",
          cand.date::text AS "date",
          cand."vendorId" AS "vendorId",
          ${copyReq.col("ownerId")} AS "ownerId",
          ${copyReq.col("effectiveTotal")}::text AS "effectiveTotalText",
          EXISTS (
            SELECT 1
            FROM "FinancialTransactionAllocation" fta
            JOIN "FinancialTransaction" ft ON ft.id = fta."transactionId"
            WHERE fta."purchaseId" = cand.id
              AND ${notDeleted("fta")}
              AND ${notDeleted("ft")}
          ) AS "hasAllocation"
        FROM ${copyReq.from}
        JOIN "Purchase" cand
          ON cand.id <> ${copyReq.col("copyId")}
         AND ${notDeleted("cand")}
         AND cand."lifecycleDisposition" = ${activeDisposition}
         AND cand."orderId" IS NOT NULL
         AND btrim(cand."orderId") <> ''
         AND cand."vendorId" = ${copyReq.col("vendorId")}
         AND (cand."sourceCurrency" IS NULL OR cand."sourceCurrency" = '' OR cand."sourceCurrency" = 'USD')
         AND cand.date IS NOT NULL
         AND abs(cand.date - ${copyReq.col("date")}::date) <= ${PURCHASE_WINDOW_DAYS}
        LEFT JOIN "VendorAccount" cand_va
          ON cand_va.id = cand."vendorAccountId"
         AND ${notDeleted("cand_va")}
        WHERE coalesce(cand."purchaserOverrideId", cand_va."ledgerPartyId") = ${copyReq.col("ownerId")}
          AND coalesce(
            cand."statedTotalMinor",
            (
              SELECT sum(e."costMinor")
              FROM "Expense" e
              WHERE e."purchaseId" = cand.id
                AND ${notDeleted("e")}
                AND e."economicRole" = ${vendorRole}
            )
          ) = ${copyReq.col("effectiveTotal")}::bigint
      `),
      readShopOrderBridgeCandidates(
        db,
        copies.map((c) => ({ id: c.shopOrderId, ledgerPartyId: c.ownerId })),
      ),
      q.execute<{
        shopOrderId: string;
        shipmentId: string;
        purchaseId: string | null;
        purchaseOwnerId: string | null;
      }>(sql`
        WITH order_shipments AS (
          SELECT ssc."shopOrderId", ob."shipmentId"
          FROM "ShipmentSourceCapture" ssc
          JOIN "ShipmentObservationCapture" soc ON soc."captureId" = ssc.id
          JOIN "ShipmentObservation" ob ON ob.id = soc."observationId"
          WHERE ssc."shopOrderId" = ANY(${uuidArrayParam(copyShopOrderIds)})
          UNION
          SELECT ssc."shopOrderId", ob."shipmentId"
          FROM "ShipmentSourceCapture" ssc
          JOIN "ShipmentObservation" ob ON ob."sourceCaptureId" = ssc.id
          WHERE ssc."shopOrderId" = ANY(${uuidArrayParam(copyShopOrderIds)})
        )
        SELECT
          os."shopOrderId" AS "shopOrderId",
          s.id AS "shipmentId",
          p.id AS "purchaseId",
          coalesce(p."purchaserOverrideId", va."ledgerPartyId") AS "purchaseOwnerId"
        FROM order_shipments os
        JOIN "Shipment" s ON s.id = os."shipmentId" AND ${notDeleted("s")}
        LEFT JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
        LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      `),
    ]);

  if (forwardQuery.rows.length === 0) return new Map();

  const forwardCandidates: ForwardCandidate[] = forwardQuery.rows.map(
    (row) => ({
      copyId: parseEntityId("purchase", row.copyId),
      candidateId: parseEntityId("purchase", row.candidateId),
      date: row.date,
      vendorId: parseEntityId("vendor", row.vendorId),
      ownerId: parseEntityId("ledgerParty", row.ownerId),
      effectiveTotal: BigInt(row.effectiveTotalText),
      hasAllocation: Boolean(row.hasAllocation),
    }),
  );

  const allCandidateIds = [
    ...new Set(forwardCandidates.map((row) => row.candidateId)),
  ];
  const allCopyAndCandidateIds = [
    ...new Set([...copies.map((c) => c.copyId), ...allCandidateIds]),
  ];

  // Unique settled candidates for reverse-rival lookup around each paid Purchase's own date (A2).
  const paidCandidateMap = new Map<PurchaseId, ForwardCandidate>();
  for (const cand of forwardCandidates) {
    if (cand.hasAllocation && !paidCandidateMap.has(cand.candidateId)) {
      paidCandidateMap.set(cand.candidateId, cand);
    }
  }
  const paidCandidates = [...paidCandidateMap.values()];
  if (paidCandidates.length === 0) return new Map();

  const paidReq = requestedRows(
    paidCandidates.map((c) => ({
      candidateId: c.candidateId,
      vendorId: c.vendorId,
      ownerId: c.ownerId,
      date: c.date,
      effectiveTotal: c.effectiveTotal.toString(),
    })),
    {
      candidateId: "uuid",
      vendorId: "uuid",
      ownerId: "uuid",
      date: "text",
      effectiveTotal: "numeric",
    },
    "paid_cand",
  );

  // 3. Load Shopify platform_order_id aliases, direct Shipment attachments, and reverse rivals.
  const [
    externalPlatformIdRows,
    candShopOrderRows,
    directShipmentRows,
    reverseQuery,
  ] = await Promise.all([
    q
      .select({
        entityId: entityExternalId.entityId,
        externalId: entityExternalId.externalId,
      })
      .from(entityExternalId)
      .where(
        and(
          notDeleted(entityExternalId),
          eq(entityExternalId.entityKind, "purchase"),
          inArray(entityExternalId.entityId, allCopyAndCandidateIds),
          eq(entityExternalId.source, "shopify"),
          eq(entityExternalId.kind, "platform_order_id"),
        ),
      ),
    q
      .select({
        purchaseId: shopOrder.linkedPurchaseId,
        shopifyOrderId: shopOrder.shopifyOrderId,
      })
      .from(shopOrder)
      .where(
        and(
          notDeleted(shopOrder),
          eq(shopOrder.source, shopOrderSource.enum.shopify),
          inArray(shopOrder.linkedPurchaseId, allCandidateIds),
          isNotNull(shopOrder.shopifyOrderId),
        ),
      ),
    q.execute<{ purchaseId: string }>(sql`
      SELECT DISTINCT s."purchaseId" AS "purchaseId"
      FROM "Shipment" s
      WHERE ${notDeleted("s")}
        AND s."purchaseId" = ANY(${uuidArrayParam(allCopyAndCandidateIds)})
    `),
    q.execute<{
      candidateId: string;
      copyId: string;
      shopOrderId: string;
      ownerId: string;
      shopifyOrderId: string | null;
    }>(sql`
      SELECT
        ${paidReq.col("candidateId")} AS "candidateId",
        other.id AS "copyId",
        other_so.id AS "shopOrderId",
        other_so."ledgerPartyId" AS "ownerId",
        other_so."shopifyOrderId" AS "shopifyOrderId"
      FROM ${paidReq.from}
      JOIN "Purchase" other
        ON other.id <> ${paidReq.col("candidateId")}
       AND ${notDeleted("other")}
       AND other."lifecycleDisposition" = ${activeDisposition}
       AND other."orderId" IS NULL
       AND other."vendorId" = ${paidReq.col("vendorId")}
       AND (other."sourceCurrency" IS NULL OR other."sourceCurrency" = '' OR other."sourceCurrency" = 'USD')
       AND other.date IS NOT NULL
       AND abs(other.date - ${paidReq.col("date")}::date) <= ${PURCHASE_WINDOW_DAYS}
      JOIN "ShopOrder" other_so
        ON other_so."linkedPurchaseId" = other.id
       AND ${notDeleted("other_so")}
       AND other_so.source = ${shopifySource}
       AND other_so.currency = 'USD'
       AND other_so."ledgerPartyId" = ${paidReq.col("ownerId")}
      LEFT JOIN "VendorAccount" other_va
        ON other_va.id = other."vendorAccountId"
       AND ${notDeleted("other_va")}
      WHERE coalesce(other."purchaserOverrideId", other_va."ledgerPartyId") = ${paidReq.col("ownerId")}
        AND NOT EXISTS (
          SELECT 1
          FROM "FinancialTransactionAllocation" fta
          JOIN "FinancialTransaction" ft ON ft.id = fta."transactionId"
          WHERE fta."purchaseId" = other.id
            AND ${notDeleted("fta")}
            AND ${notDeleted("ft")}
        )
        AND (
          SELECT count(*)
          FROM "ShopOrder" so_count
          WHERE so_count."linkedPurchaseId" = other.id
            AND ${notDeleted("so_count")}
            AND so_count.source = ${shopifySource}
        ) = 1
        AND coalesce(
          other."statedTotalMinor",
          (
            SELECT sum(e."costMinor")
            FROM "Expense" e
            WHERE e."purchaseId" = other.id
              AND ${notDeleted("e")}
              AND e."economicRole" = ${vendorRole}
          )
        ) = ${paidReq.col("effectiveTotal")}::bigint
    `),
  ]);

  const reverseCopies: ReverseCopy[] = reverseQuery.rows.map((row) => ({
    candidateId: parseEntityId("purchase", row.candidateId),
    copyId: parseEntityId("purchase", row.copyId),
    shopOrderId: parseEntityId("shopOrder", row.shopOrderId),
    ownerId: parseEntityId("ledgerParty", row.ownerId),
    shopifyOrderId: row.shopifyOrderId,
  }));

  const extraReverseCopyIds = [
    ...new Set(
      reverseCopies
        .map((r) => r.copyId)
        .filter((id) => !allCopyAndCandidateIds.includes(id)),
    ),
  ];
  const extraExternalPlatformRows =
    extraReverseCopyIds.length > 0
      ? await q
          .select({
            entityId: entityExternalId.entityId,
            externalId: entityExternalId.externalId,
          })
          .from(entityExternalId)
          .where(
            and(
              notDeleted(entityExternalId),
              eq(entityExternalId.entityKind, "purchase"),
              inArray(entityExternalId.entityId, extraReverseCopyIds),
              eq(entityExternalId.source, "shopify"),
              eq(entityExternalId.kind, "platform_order_id"),
            ),
          )
      : [];

  const externalPlatformIdsByPurchase = new Map<string, Set<string>>();
  for (const row of [...externalPlatformIdRows, ...extraExternalPlatformRows]) {
    const trimmed = row.externalId.trim();
    if (!trimmed) continue;
    const set =
      externalPlatformIdsByPurchase.get(row.entityId) ?? new Set<string>();
    set.add(trimmed);
    externalPlatformIdsByPurchase.set(row.entityId, set);
  }

  const candidatePlatformIdsByPurchase = new Map<string, Set<string>>();
  for (const candId of allCandidateIds) {
    const set = new Set<string>(externalPlatformIdsByPurchase.get(candId));
    candidatePlatformIdsByPurchase.set(candId, set);
  }
  for (const row of candShopOrderRows) {
    if (!row.purchaseId || !row.shopifyOrderId) continue;
    const trimmed = row.shopifyOrderId.trim();
    if (!trimmed) continue;
    const set =
      candidatePlatformIdsByPurchase.get(row.purchaseId) ?? new Set<string>();
    set.add(trimmed);
    candidatePlatformIdsByPurchase.set(row.purchaseId, set);
  }

  const purchaseIdsWithShipments = new Set<string>(
    directShipmentRows.rows.map((row) => row.purchaseId),
  );

  const observedParcelsByShopOrder = new Map<string, ObservedParcel[]>();
  for (const row of observedParcelQuery.rows) {
    const list = observedParcelsByShopOrder.get(row.shopOrderId) ?? [];
    list.push({
      shipmentId: row.shipmentId,
      purchaseId: row.purchaseId,
      purchaseOwnerId: row.purchaseOwnerId,
    });
    observedParcelsByShopOrder.set(row.shopOrderId, list);
  }

  const forwardByCopy = new Map<PurchaseId, ForwardCandidate[]>();
  for (const cand of forwardCandidates) {
    const list = forwardByCopy.get(cand.copyId) ?? [];
    list.push(cand);
    forwardByCopy.set(cand.copyId, list);
  }

  const reverseByCandidate = new Map<PurchaseId, ReverseCopy[]>();
  for (const rev of reverseCopies) {
    if (
      distinctPairs.has(
        identityPairKey("purchase", rev.copyId, rev.candidateId),
      )
    )
      continue;
    if (
      hasDifferentPlatformOrderId(
        rev.shopifyOrderId,
        externalPlatformIdsByPurchase.get(rev.copyId),
        candidatePlatformIdsByPurchase.get(rev.candidateId),
      )
    )
      continue;
    const list = reverseByCandidate.get(rev.candidateId) ?? [];
    list.push(rev);
    reverseByCandidate.set(rev.candidateId, list);
  }

  // 4. Resolve each copy cleanly against vetoes, shared parcels, and 1:1 uniqueness.
  const result = new Map<PurchaseId, PurchaseId>();
  const provisionalParcelWinners: ProvisionalParcelWinner[] = [];

  for (const copy of copies) {
    const resolution = resolveCopyTwin({
      copy,
      rawCandidates: forwardByCopy.get(copy.copyId) ?? [],
      distinctPairs,
      externalPlatformIdsByPurchase,
      candidatePlatformIdsByPurchase,
      observedParcels: observedParcelsByShopOrder.get(copy.shopOrderId) ?? [],
      bridgeRows:
        bridgeCandidates.get(`${copy.shopOrderId}:${copy.ownerId}`) ?? [],
      purchaseIdsWithShipments,
      reverseByCandidate,
    });
    if (resolution.kind === "proven") {
      result.set(copy.copyId, resolution.winnerId);
    } else if (resolution.kind === "provisional_parcel") {
      provisionalParcelWinners.push(resolution.entry);
    }
  }

  // Verify no reverse-rival Shop copy also shares a parcel with a Branch 1 winner.
  if (provisionalParcelWinners.length > 0) {
    const rivalScopes = [
      ...new Map(
        provisionalParcelWinners.flatMap(({ rivals }) =>
          rivals.map((rev) => [
            `${rev.shopOrderId}:${rev.ownerId}`,
            { id: rev.shopOrderId, ledgerPartyId: rev.ownerId },
          ]),
        ),
      ).values(),
    ];
    const rivalBridges = await readShopOrderBridgeCandidates(db, rivalScopes);
    for (const { copy, winner, rivals } of provisionalParcelWinners) {
      const rivalSharesParcel = rivals.some((rev) =>
        (rivalBridges.get(`${rev.shopOrderId}:${rev.ownerId}`) ?? []).some(
          (row) => row.purchaseId === winner.candidateId,
        ),
      );
      if (!rivalSharesParcel) {
        result.set(copy.copyId, winner.candidateId);
      }
    }
  }

  return result;
}
