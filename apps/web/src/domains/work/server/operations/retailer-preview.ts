import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import {
  financialTransactionShortcode,
  parseEntityId,
  parseShortcodeFor,
  type ProductShortcode,
} from "@cubby/schemas/identifiers";
import type {
  RetailerPreviewInput,
  RetailerPreviewOut,
} from "@cubby/schemas/retailer-capture";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, desc, inArray, or, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import {
  lookupBulkProductCandidates,
  productCandidateDedupKey,
} from "~/domains/product/server/repo/bulk-candidates";
import { ORDER_ID_REUSE_DAYS } from "~/domains/purchase-money/server/policy/order-identity";
import { vendorOrderIdsSql } from "~/domains/purchase-money/server/repo/order-identity";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import { purchaseListsItemsSql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { canonicalUuids, uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialTransaction,
  financialTransactionAllocation,
  sourceOrderObservation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  resolveAllOrThrow,
  resolveRowsOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

const minorToDollars = (minor: number): number => Math.round(minor) / 100;

type PreviewPurchaseRow = {
  id: string;
  shortcode: string;
  vendorId: string;
  orderId: string | null;
  date: string | null;
  lifecycleDisposition: string | null;
  purchaserId: string | null;
  itemized: boolean;
  amountMinor: string;
};

const dayDiff = (a: string, b: string): number =>
  Math.abs(
    Math.round(
      (Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) /
        86_400_000,
    ),
  );

type PreviewOrderContext = {
  dateWindowDays: number;
  vendorsByCode: ReadonlyMap<string, { id: string; name: string }>;
  accountsByCode: ReadonlyMap<
    string,
    { id: string; vendorId: string; ledgerPartyId: string | null }
  >;
  targetPurchaseByCode: ReadonlyMap<string, string>;
  obsByExternalKey: ReadonlyMap<
    string,
    { sourceExternalKey: string; checksum: string; createdAt: Date }
  >;
  obsByOrderKey: ReadonlyMap<
    string,
    { sourceExternalKey: string; checksum: string; createdAt: Date }
  >;
  purchasesById: ReadonlyMap<string, PreviewPurchaseRow>;
  purchasesByVendor: ReadonlyMap<string, PreviewPurchaseRow[]>;
  /** Known sibling retailer Vendors, matched only by the exact order id. */
  siblingVendorIds: ReadonlyMap<string, readonly string[]>;
  allocsByPurchase: ReadonlyMap<
    string,
    Array<{
      transactionId: string;
      shortcode: string;
      date: string | null;
      amountMinor: bigint;
      merchant: string | null;
    }>
  >;
  windowTransactions: ReadonlyArray<{
    id: string;
    shortcode: string;
    date: string | null;
    amountMinor: bigint;
    merchant: string | null;
  }>;
  productCandidateByDedupKey: ReadonlyMap<
    string,
    {
      exactIdHits: Array<{ id: ProductShortcode }>;
      exactNameHits: Array<{ id: ProductShortcode }>;
      lexicalCandidates: Array<{ id: ProductShortcode }>;
    }
  >;
};

function collectOrderPurchaseCandidates(
  order: RetailerPreviewInput["orders"][number],
  vendorId: string,
  targetMinor: bigint | null,
  ctx: PreviewOrderContext,
) {
  const candidates: RetailerPreviewOut["orders"][number]["purchaseCandidates"] =
    [];
  const seenIds = new Set<string>();
  const push = (
    row: PreviewPurchaseRow,
    matchBasis: "target" | "order_id" | "date_amount",
  ) => {
    if (seenIds.has(row.id)) return;
    seenIds.add(row.id);
    candidates.push({
      purchaseId: parseShortcodeFor("purchase", row.shortcode),
      orderId: row.orderId,
      date: row.date,
      amount: minorToDollars(Number(row.amountMinor)),
      itemized: row.itemized,
      lifecycleDisposition: row.lifecycleDisposition,
      matchBasis,
    });
  };
  const vendorPurchases = ctx.purchasesByVendor.get(vendorId) ?? [];
  const normalizedOrderId = order.orderId?.trim().toLowerCase() ?? null;
  const sameOrder = (rows: readonly PreviewPurchaseRow[]) =>
    normalizedOrderId === null
      ? []
      : rows.filter(
          (row) => row.orderId?.trim().toLowerCase() === normalizedOrderId,
        );
  const own = sameOrder(vendorPurchases);
  const orderParty = order.vendorAccountId
    ? (ctx.accountsByCode.get(order.vendorAccountId)?.ledgerPartyId ?? null)
    : null;
  const siblingIds = new Set(ctx.siblingVendorIds.get(vendorId) ?? []);
  const siblingOrderEligible = (row: PreviewPurchaseRow) =>
    siblingIds.has(row.vendorId) &&
    normalizedOrderId !== null &&
    row.orderId?.trim().toLowerCase() === normalizedOrderId &&
    orderParty !== null &&
    row.purchaserId === orderParty &&
    (!row.date ||
      !order.orderedAt ||
      dayDiff(row.date, order.orderedAt) <= ORDER_ID_REUSE_DAYS);

  if (order.targetPurchaseId) {
    const targetId = ctx.targetPurchaseByCode.get(order.targetPurchaseId);
    const row = targetId ? ctx.purchasesById.get(targetId) : undefined;
    if (
      row &&
      (row.vendorId === vendorId ||
        (own.length === 0 && siblingOrderEligible(row)))
    )
      push(row, "target");
  }
  if (normalizedOrderId !== null) {
    // Reconcile converges a sibling retailer's Purchase of this exact order
    // (Amazon mail of a Whole Foods Market order) when this Vendor has none,
    // only within the reuse window and for the same explicit member.
    const matches = own.length
      ? own
      : [...siblingIds].flatMap((siblingId) =>
          sameOrder(ctx.purchasesByVendor.get(siblingId) ?? []).filter(
            siblingOrderEligible,
          ),
        );
    for (const row of matches) push(row, "order_id");
  }
  if (order.orderedAt && targetMinor !== null) {
    for (const row of vendorPurchases) {
      if (
        row.date &&
        dayDiff(row.date, order.orderedAt) <= ctx.dateWindowDays &&
        BigInt(row.amountMinor) === targetMinor
      ) {
        push(row, "date_amount");
      }
    }
  }
  return { candidates, seenIds };
}

function collectOrderPaymentCandidates(
  order: RetailerPreviewInput["orders"][number],
  seenPurchaseIds: ReadonlySet<string>,
  targetMinor: bigint | null,
  ctx: PreviewOrderContext,
) {
  const candidates: RetailerPreviewOut["orders"][number]["paymentCandidates"] =
    [];
  const seenTxIds = new Set<string>();
  for (const purchaseUuid of seenPurchaseIds) {
    for (const alloc of ctx.allocsByPurchase.get(purchaseUuid) ?? []) {
      if (seenTxIds.has(alloc.transactionId)) continue;
      seenTxIds.add(alloc.transactionId);
      candidates.push({
        transactionId: financialTransactionShortcode.parse(alloc.shortcode),
        date: alloc.date,
        amount: minorToDollars(Number(alloc.amountMinor)),
        merchant: alloc.merchant,
        matchBasis: "linked_purchase",
      });
    }
  }
  if (order.orderedAt && targetMinor !== null) {
    for (const tx of ctx.windowTransactions) {
      if (seenTxIds.has(tx.id)) continue;
      if (
        tx.date &&
        dayDiff(tx.date, order.orderedAt) <= ctx.dateWindowDays &&
        tx.amountMinor === targetMinor
      ) {
        seenTxIds.add(tx.id);
        candidates.push({
          transactionId: financialTransactionShortcode.parse(tx.shortcode),
          date: tx.date,
          amount: minorToDollars(Number(tx.amountMinor)),
          merchant: tx.merchant,
          matchBasis: "date_amount",
        });
      }
    }
  }
  return candidates;
}

function buildRetailerPreviewOrder(
  order: RetailerPreviewInput["orders"][number],
  index: number,
  ctx: PreviewOrderContext,
): RetailerPreviewOut["orders"][number] {
  const vendorRow = ctx.vendorsByCode.get(order.vendorId)!;
  const vendorId = parseEntityId("vendor", vendorRow.id);
  const unknownReasons: RetailerPreviewOut["orders"][number]["unknownReasons"] =
    [];

  if (!order.orderId) unknownReasons.push("missing_order_id");
  if (!order.orderedAt) unknownReasons.push("missing_date");
  if (order.totalAmount === undefined || order.totalAmount === null)
    unknownReasons.push("missing_total");

  if (order.vendorAccountId) {
    const accountRow = ctx.accountsByCode.get(order.vendorAccountId)!;
    if (accountRow.vendorId !== vendorId)
      unknownReasons.push("vendor_account_mismatch");
  }

  const computedOrderKey =
    order.orderId || order.externalKey
      ? sourceOrderKey({
          vendorId,
          orderId: order.orderId ?? null,
          orderLocator: order.externalKey ?? order.orderId ?? "",
        })
      : null;
  const existingObs =
    (order.externalKey
      ? ctx.obsByExternalKey.get(order.externalKey)
      : undefined) ??
    (computedOrderKey ? ctx.obsByOrderKey.get(computedOrderKey) : undefined) ??
    null;

  const targetMinor =
    order.totalAmount !== undefined && order.totalAmount !== null
      ? moneyToMinor(order.totalAmount)
      : null;

  const { candidates: purchaseCandidates, seenIds: seenPurchaseIds } =
    collectOrderPurchaseCandidates(order, vendorId, targetMinor, ctx);
  if (purchaseCandidates.length > 1)
    unknownReasons.push("multiple_purchase_candidates");

  const paymentCandidates = collectOrderPaymentCandidates(
    order,
    seenPurchaseIds,
    targetMinor,
    ctx,
  );
  if (
    paymentCandidates.length === 0 &&
    targetMinor !== null &&
    targetMinor !== 0n
  ) {
    unknownReasons.push("no_payment_candidate");
  }

  const lineMatches = (order.lines ?? []).map((line, lineIndex) => {
    const dedupKey = productCandidateDedupKey({
      name: line.title,
      ...(line.brandName ? { brandName: line.brandName } : {}),
      ...(line.externalIds?.length ? { externalIds: line.externalIds } : {}),
    });
    const entry = ctx.productCandidateByDedupKey.get(dedupKey);
    const exactProductId =
      entry?.exactIdHits[0]?.id ?? entry?.exactNameHits[0]?.id ?? null;
    const candidateCount =
      (entry?.exactIdHits.length ?? 0) +
      (entry?.exactNameHits.length ?? 0) +
      (entry?.lexicalCandidates.length ?? 0);
    return {
      lineIndex,
      dedupKey,
      exactProductId,
      candidateCount,
    };
  });

  let status: RetailerPreviewOut["orders"][number]["status"];
  if (existingObs) {
    status = "already_captured";
  } else if (
    unknownReasons.includes("vendor_account_mismatch") ||
    unknownReasons.includes("multiple_purchase_candidates")
  ) {
    status = "ambiguous";
  } else if (purchaseCandidates.length === 1) {
    status = "matched_purchase";
  } else if (paymentCandidates.length > 0) {
    status = "matched_payment_candidate";
  } else if (!order.orderId && !order.orderedAt && targetMinor === null) {
    status = "unknown";
  } else {
    status = "new_order";
  }

  return {
    index,
    vendorId: order.vendorId,
    vendorName: vendorRow.name,
    orderId: order.orderId ?? null,
    externalKey: order.externalKey ?? null,
    status,
    unknownReasons,
    existingObservation: existingObs
      ? {
          externalKey: existingObs.sourceExternalKey,
          checksum: existingObs.checksum,
          observedAt: existingObs.createdAt.toISOString(),
        }
      : null,
    purchaseCandidates: purchaseCandidates.slice(0, 5),
    paymentCandidates: paymentCandidates.slice(0, 5),
    lineMatches,
  };
}

/**
 * Set-based bulk retailer preview across up to 100 orders in O(1) SQL queries:
 * checks already-captured observations, existing Purchase candidates, posted
 * payment candidates, explicit unknown reasons, and deduplicated Product line
 * candidates in one round trip.
 */
export async function readRetailerPreview(
  db: Database,
  input: RetailerPreviewInput,
  deps?: { lookupProducts?: typeof lookupBulkProductCandidates },
): Promise<RetailerPreviewOut> {
  const vendorCodes = uniq(input.orders.map((order) => order.vendorId));
  const accountCodes = uniq(
    input.orders.flatMap((order) =>
      order.vendorAccountId ? [order.vendorAccountId] : [],
    ),
  );
  const targetPurchaseCodes = uniq(
    input.orders.flatMap((order) =>
      order.targetPurchaseId ? [order.targetPurchaseId] : [],
    ),
  );

  const [vendorsByCode, accountsByCode, targetPurchaseIds] = await Promise.all([
    resolveRowsOrThrow(db, "vendor", vendorCodes),
    resolveRowsOrThrow(db, "vendorAccount", accountCodes),
    resolveAllOrThrow(db, "purchase", targetPurchaseCodes),
  ]);
  const targetPurchaseByCode = new Map(
    targetPurchaseCodes.map((code, index) => [code, targetPurchaseIds[index]!]),
  );

  const resolvedVendorIds = uniq(
    [...vendorsByCode.values()].map((row) => parseEntityId("vendor", row.id)),
  );
  const siblingVendorIds = new Map(
    await Promise.all(
      resolvedVendorIds.map(
        async (id) => [id, await loadSiblingVendorIds(db, id)] as const,
      ),
    ),
  );
  const siblingOnlyIds = uniq([...siblingVendorIds.values()].flat()).filter(
    (id) => !resolvedVendorIds.includes(id),
  );
  const orderIds = uniq(
    input.orders.flatMap((order) => (order.orderId ? [order.orderId] : [])),
  );
  const orderKeys = uniq(
    input.orders.flatMap((order) => {
      const vendorRow = vendorsByCode.get(order.vendorId)!;
      if (!order.orderId && !order.externalKey) return [];
      return [
        sourceOrderKey({
          vendorId: parseEntityId("vendor", vendorRow.id),
          orderId: order.orderId ?? null,
          orderLocator: order.externalKey ?? order.orderId ?? "",
        }),
      ];
    }),
  );
  const externalKeys = uniq(
    input.orders.flatMap((order) =>
      order.externalKey ? [order.externalKey] : [],
    ),
  );
  const dates = input.orders
    .map((order) => order.orderedAt)
    .filter((date): date is string => typeof date === "string")
    .sort();
  const minDate = dates[0]
    ? shiftPlainDate(dates[0], -input.dateWindowDays)
    : null;
  const maxDate = dates.at(-1)
    ? shiftPlainDate(dates.at(-1)!, input.dateWindowDays)
    : null;

  const q = repositoryQueries(db);
  const vendorRole = sqlEnumConstant(
    expenseEconomicRoleSchema,
    expenseEconomicRoleSchema.enum.vendor,
  );

  const allLineQueries = input.orders.flatMap((order, orderIndex) =>
    (order.lines ?? []).map((line, lineIndex) => ({
      key: `${orderIndex}:${lineIndex}`,
      name: line.title,
      ...(line.brandName ? { brandName: line.brandName } : {}),
      ...(line.externalIds?.length ? { externalIds: line.externalIds } : {}),
    })),
  );

  const [existingObservations, purchaseResult, bulkProductCandidates] =
    await Promise.all([
      orderKeys.length || externalKeys.length
        ? q
            .select({
              id: sourceOrderObservation.id,
              orderKey: sourceOrderObservation.orderKey,
              sourceExternalKey: sourceOrderObservation.sourceExternalKey,
              checksum: sourceOrderObservation.checksum,
              createdAt: sourceOrderObservation.createdAt,
            })
            .from(sourceOrderObservation)
            .where(
              or(
                ...(orderKeys.length
                  ? [inArray(sourceOrderObservation.orderKey, orderKeys)]
                  : []),
                ...(externalKeys.length
                  ? [
                      inArray(
                        sourceOrderObservation.sourceExternalKey,
                        externalKeys,
                      ),
                    ]
                  : []),
              ),
            )
            .orderBy(
              desc(sourceOrderObservation.createdAt),
              desc(sourceOrderObservation.id),
            )
        : Promise.resolve([]),
      q.execute<PreviewPurchaseRow>(sql`
        SELECT
          p.id::text AS id,
          p.shortcode,
          p."vendorId"::text AS "vendorId",
          p."orderId" AS "orderId",
          p.date::text AS date,
          p."lifecycleDisposition" AS "lifecycleDisposition",
          coalesce(p."purchaserOverrideId", pva."ledgerPartyId")::text AS "purchaserId",
          ${purchaseListsItemsSql("p")} AS itemized,
          coalesce(
            (SELECT sum(e."costMinor")::bigint FROM "Expense" e
              WHERE e."purchaseId" = p.id
                AND ${notDeleted("e")}
                AND ${sql.raw(actualExpenseSql("e"))}
                AND e."economicRole" = ${vendorRole}),
            p."statedTotalMinor",
            0::bigint
          )::text AS "amountMinor"
        FROM "Purchase" p
        LEFT JOIN "VendorAccount" pva
          ON pva.id = p."vendorAccountId" AND ${notDeleted("pva")}
        WHERE ${notDeleted("p")}
          AND (
            p."vendorId" = ANY(${uuidArrayParam(canonicalUuids(resolvedVendorIds))})
            ${
              siblingOnlyIds.length && orderIds.length
                ? sql`OR (p."vendorId" = ANY(${uuidArrayParam(canonicalUuids(siblingOnlyIds))}) AND ${vendorOrderIdsSql(sql`p."orderId"`, orderIds)})`
                : sql``
            }
            ${
              targetPurchaseIds.length
                ? sql`OR p.id = ANY(${uuidArrayParam(canonicalUuids(targetPurchaseIds))})`
                : sql``
            }
          )
      `),
      allLineQueries.length > 0
        ? (deps?.lookupProducts ?? lookupBulkProductCandidates)(db, {
            items: allLineQueries,
            maxCandidatesPerItem: 3,
          })
        : Promise.resolve(null),
    ]);

  const candidatePurchaseUuids = purchaseResult.rows.map((row) => row.id);
  const [linkedAllocations, windowTransactions] = await Promise.all([
    candidatePurchaseUuids.length > 0
      ? q
          .select({
            purchaseId: financialTransactionAllocation.purchaseId,
            transactionId: financialTransaction.id,
            shortcode: financialTransaction.shortcode,
            date: sql<
              string | null
            >`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})::text`,
            amountMinor: financialTransaction.amount,
            merchant: sql<
              string | null
            >`coalesce(${financialTransaction.merchant}, ${financialTransaction.rawDescription})`,
          })
          .from(financialTransactionAllocation)
          .innerJoin(
            financialTransaction,
            and(
              sql`${financialTransaction.id} = ${financialTransactionAllocation.transactionId}`,
              notDeleted(financialTransaction),
            ),
          )
          .where(
            and(
              sql`${financialTransactionAllocation.purchaseId} = ANY(${uuidArrayParam(canonicalUuids(candidatePurchaseUuids))})`,
              notDeleted(financialTransactionAllocation),
            ),
          )
      : Promise.resolve([]),
    minDate && maxDate
      ? q
          .select({
            id: financialTransaction.id,
            shortcode: financialTransaction.shortcode,
            date: sql<
              string | null
            >`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})::text`,
            amountMinor: financialTransaction.amount,
            merchant: sql<
              string | null
            >`coalesce(${financialTransaction.merchant}, ${financialTransaction.rawDescription})`,
          })
          .from(financialTransaction)
          .where(
            and(
              notDeleted(financialTransaction),
              sql`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate}) BETWEEN ${minDate}::date AND ${maxDate}::date`,
            ),
          )
      : Promise.resolve([]),
  ]);

  const obsByOrderKey = new Map<
    string,
    (typeof existingObservations)[number]
  >();
  const obsByExternalKey = new Map<
    string,
    (typeof existingObservations)[number]
  >();
  for (const row of existingObservations) {
    if (!obsByOrderKey.has(row.orderKey)) obsByOrderKey.set(row.orderKey, row);
    if (row.sourceExternalKey && !obsByExternalKey.has(row.sourceExternalKey))
      obsByExternalKey.set(row.sourceExternalKey, row);
  }

  const purchasesById = new Map(
    purchaseResult.rows.map((row) => [row.id, row]),
  );
  const purchasesByVendor = new Map<string, PreviewPurchaseRow[]>();
  for (const row of purchaseResult.rows) {
    const list = purchasesByVendor.get(row.vendorId) ?? [];
    list.push(row);
    purchasesByVendor.set(row.vendorId, list);
  }
  const allocsByPurchase = new Map<
    string,
    (typeof linkedAllocations)[number][]
  >();
  for (const row of linkedAllocations) {
    const list = allocsByPurchase.get(row.purchaseId) ?? [];
    list.push(row);
    allocsByPurchase.set(row.purchaseId, list);
  }
  const productCandidateByDedupKey = new Map(
    (bulkProductCandidates?.entries ?? []).map((entry) => [
      entry.dedupKey,
      entry,
    ]),
  );

  const ctx: PreviewOrderContext = {
    dateWindowDays: input.dateWindowDays,
    vendorsByCode,
    accountsByCode,
    targetPurchaseByCode,
    obsByExternalKey,
    obsByOrderKey,
    purchasesById,
    purchasesByVendor,
    siblingVendorIds,
    allocsByPurchase,
    windowTransactions,
    productCandidateByDedupKey,
  };
  const orders = input.orders.map((order, index) =>
    buildRetailerPreviewOrder(order, index, ctx),
  );
  const countStatus = (
    status: RetailerPreviewOut["orders"][number]["status"],
  ) => orders.filter((row) => row.status === status).length;

  return {
    summary: {
      totalOrders: orders.length,
      alreadyCaptured: countStatus("already_captured"),
      matchedPurchase: countStatus("matched_purchase"),
      matchedPaymentOnly: countStatus("matched_payment_candidate"),
      newOrders: countStatus("new_order"),
      ambiguous: countStatus("ambiguous"),
      unknown: countStatus("unknown"),
      totalLines: allLineQueries.length,
      distinctLines: bulkProductCandidates?.distinctCount ?? 0,
    },
    orders,
    distinctProductCandidates: (bulkProductCandidates?.entries ?? []).map(
      (entry) => ({
        dedupKey: entry.dedupKey,
        name: entry.name,
        exactProductIds: uniq([
          ...entry.exactIdHits.map((hit) => hit.id),
          ...entry.exactNameHits.map((hit) => hit.id),
        ]),
        candidateIds: entry.lexicalCandidates.map((hit) => hit.id),
      }),
    ),
  };
}
