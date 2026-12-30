import { randomUUID } from "node:crypto";

import type { ActorContext } from "@cubby/schemas/context";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
  type DecisionActorKind,
  type DecisionChannel,
  type DecisionKind,
  type ProvenanceJson,
} from "@cubby/schemas/field-provenance";
import {
  parseEntityId,
  parseShortcodeFor,
  type ExpenseId,
  type OutingId,
  type ProductId,
  type PurchaseId,
  type PurchaseShortcode,
  type ShipmentId,
} from "@cubby/schemas/identifiers";
import { commitPurchaseImportOut } from "@cubby/schemas/purchase-import";
import type { Trade } from "@cubby/schemas/task-fields";
import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { groupBy, isEqual, maxBy, uniq } from "es-toolkit";
import { z } from "zod";

import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { effectiveExpenseTradeSql } from "~/domains/expense/server/repo/expense-inheritance";
import {
  validateLiveEffectiveTrades,
  validateLiveInheritedPolicies,
  validateProductPolicy,
} from "~/domains/expense/server/repo/inheritance-validation";
import { rejectPurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  enqueueSpendingPredictions,
  refreshPaidPurchases,
  refreshPriorExpenseMatches,
} from "~/domains/financial-transaction/server/repo/spending-predictions";
import { dismissNeedsYouForRecord } from "~/domains/needs-you/server/repo/needs-you";
import {
  snapshotEffectivePrices,
  syncChangedEffectivePrices,
} from "~/domains/product/server/repo/price-sync";
import { canonicalOrderId } from "~/domains/purchase-money/server/policy/order-identity";
import {
  orderEventKey,
  orderSourceHeadField,
  reviewedOrderHead,
} from "~/domains/purchase-money/server/policy/payment-keys";
import { acceptedOrderLinesSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  decisionActor,
  DUPLICATE_FOLD_FIELD,
} from "~/domains/purchase-money/server/repo/itemization-undo";
import { restoreFoldedPurchases } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { readImportSourceClaimFamily } from "~/domains/purchase-money/server/repo/source-claim-family";
import {
  formatShopRestatementRefusal,
  planShopRestatement,
  type ShopRestatementCopyExtras,
} from "~/domains/purchase/server/policy/shop-restatement";
import { readPurchaseBookings } from "~/domains/purchase/server/repo/booking-fold";
import { foldChargeInto } from "~/domains/purchase/server/repo/purchase-fold";
import { readFoldSources } from "~/domains/purchase/server/repo/purchase-fold-evidence";
import { updatePurchaseRowWithOrderIdentity } from "~/domains/purchase/server/repo/purchase-order-identity";
import { refreshPurchaseReadSnapshots } from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { settleFoldSources } from "~/domains/purchase/server/repo/source-order-fold";
import { importReviewGap } from "~/domains/run/server/repo/import-review-read";
import { parcelItemProblems } from "~/domains/shipment/server/repo/item-integrity";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { touchUpdatedAt } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import {
  auditLog,
  dataExceptionRecord,
  decisionCurrentState,
  emailPurchaseLink,
  entityAttachment,
  entityExternalId,
  entityIdentity,
  entityLink,
  expense,
  expenseAttribution,
  financialTransactionAllocation,
  importPreparedOrder,
  importSourceOrder,
  importSourceProduct,
  inventoryEntry,
  ledgerSourceClaim,
  needsYouQuestion,
  product,
  purchase,
  purchasePaymentEvidence,
  run,
  runOperation,
  shipment,
  shipmentItem,
  shopOrder,
  sourceOrderObservation,
  utilityBill,
} from "~/server/db/schema";
import {
  appErrorFromUnknown,
  createAppError,
  isExpectedAppError,
} from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { mergeNotes } from "~/server/generic/merge/repo/core";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

const bookingOutcome =
  commitPurchaseImportOut.shape.items.element.shape.outcome;

type PurchasePairRef = {
  id: PurchaseId;
  shortcode: string;
  orderId: string | null;
};

export type DetectedShopCopyPair = {
  paid: PurchasePairRef;
  copy: PurchasePairRef;
};

/**
 * Identify whether two live Purchases form a paid (numbered) + Shop copy
 * (unnumbered, active, unallocated, linked from a live `shopify` ShopOrder)
 * pair, regardless of argument order.
 */
export async function detectShopCopyPair(
  db: Database,
  primary: PurchasePairRef,
  secondary: PurchasePairRef,
): Promise<DetectedShopCopyPair | null> {
  if (primary.id === secondary.id) return null;
  const q = repositoryQueries(db);
  const rows = await q
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      orderId: purchase.orderId,
      lifecycleDisposition: purchase.lifecycleDisposition,
    })
    .from(purchase)
    .where(
      and(
        inArray(purchase.id, [primary.id, secondary.id]),
        notDeleted(purchase),
      ),
    );
  const first = rows.find((row) => row.id === primary.id);
  const second = rows.find((row) => row.id === secondary.id);
  if (!first || !second) return null;

  const firstNumbered = canonicalOrderId(first.orderId) !== null;
  const secondNumbered = canonicalOrderId(second.orderId) !== null;
  if (firstNumbered === secondNumbered) return null;

  const paid = firstNumbered ? first : second;
  const copy = firstNumbered ? second : first;
  if (copy.lifecycleDisposition !== "active") return null;

  const [allocations, shopOrders] = await Promise.all([
    q
      .select({ id: financialTransactionAllocation.id })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, copy.id),
          notDeleted(financialTransactionAllocation),
        ),
      )
      .limit(1),
    q
      .select({ id: shopOrder.id })
      .from(shopOrder)
      .where(
        and(
          eq(shopOrder.linkedPurchaseId, copy.id),
          eq(shopOrder.source, "shopify"),
          notDeleted(shopOrder),
        ),
      )
      .limit(1),
  ]);
  if (allocations.length > 0 || shopOrders.length === 0) return null;

  return {
    paid: { id: paid.id, shortcode: paid.shortcode, orderId: paid.orderId },
    copy: { id: copy.id, shortcode: copy.shortcode, orderId: copy.orderId },
  };
}

function shopRestatementRefusal(
  paidShortcode: string,
  copyShortcode: string,
  reasons: readonly string[],
) {
  return createAppError(
    "CONSTRAINT_VIOLATION",
    formatShopRestatementRefusal(paidShortcode, copyShortcode, reasons),
  );
}

type DecisionInsertSpec = {
  channel: DecisionChannel;
  subject: string;
  slot: string;
  field: string | null;
  kind: DecisionKind;
  value: ProvenanceJson | null;
  other: string | null;
  actorKind: DecisionActorKind;
  actorId: string | null;
};

/**
 * Append decisions with deterministic ordering: at most one new
 * row per `(subject, channel, slot)`, with `at` strictly greater than any
 * existing row in that slot (including earlier rows from the same transaction).
 */
async function appendDecisionsDeterministically(
  q: RepositoryQueryClient,
  rows: readonly DecisionInsertSpec[],
): Promise<void> {
  if (rows.length === 0) return;
  const seen = new Set<string>();
  for (const row of rows) {
    const key = `${row.subject}\0${row.channel}\0${row.slot}`;
    if (seen.has(key)) {
      throw new Error(
        `Duplicate decision write in one batch for ${row.subject} / ${row.channel} / ${row.slot}`,
      );
    }
    seen.add(key);
  }
  for (const row of rows) {
    const altSubject = row.subject.startsWith("purchaseEvent:")
      ? row.subject.slice("purchaseEvent:".length)
      : row.subject.startsWith("order:")
        ? `purchaseEvent:${row.subject}`
        : null;
    const subjects = altSubject ? [row.subject, altSubject] : [row.subject];
    await q.execute(sql`
      INSERT INTO "Decision" (
        channel, subject, slot, field, kind, value, other, "actorKind", "actorId", at
      )
      VALUES (
        ${row.channel},
        ${row.subject},
        ${row.slot},
        ${row.field},
        ${row.kind},
        ${row.value === null ? null : sql`${JSON.stringify(row.value)}::jsonb`},
        ${row.other},
        ${row.actorKind},
        ${row.actorId},
        GREATEST(
          clock_timestamp()::timestamp,
          COALESCE(
            (SELECT max(existing.at) + interval '1 microsecond'
             FROM "Decision" existing
             WHERE existing.subject = ANY(${textArrayParam(subjects)})
               AND existing.channel = ${row.channel}
               AND existing.slot = ${row.slot}),
            clock_timestamp()::timestamp
          )
        )
      )
    `);
  }
}

async function hasHeldShopFinancialReview(
  q: RepositoryQueryClient,
  ledgerPartyId: string,
  shopOrderId: string,
  purchaseIds: readonly PurchaseId[],
  checksum: string,
): Promise<boolean> {
  const fix = importReviewGap.proposedFix;
  const [held] = await q
    .select({ id: sourceOrderObservation.id })
    .from(sourceOrderObservation)
    .innerJoin(
      importReviewGap,
      sql`${fix}->>'observationId' = ${sourceOrderObservation.id}::text`,
    )
    .where(
      and(
        notDeleted(sourceOrderObservation),
        eq(
          sourceOrderObservation.ledgerPartyId,
          parseEntityId("ledgerParty", ledgerPartyId),
        ),
        eq(sourceOrderObservation.sourceKind, "shop_order"),
        eq(sourceOrderObservation.sourceExternalKey, shopOrderId),
        eq(sourceOrderObservation.checksum, checksum),
        eq(
          importReviewGap.ledgerPartyId,
          parseEntityId("ledgerParty", ledgerPartyId),
        ),
        eq(importReviewGap.entityKind, "purchase"),
        inArray(importReviewGap.entityId, [...purchaseIds]),
        eq(importReviewGap.kind, "source_financial_changed"),
        eq(importReviewGap.active, true),
        sql`${fix}->>'kind' = 'reconcile_source_order'`,
        sql`${fix}#>>'{source,checksum}' = ${checksum}`,
      ),
    )
    .limit(1);
  return Boolean(held);
}

type ShopAcceptanceResult =
  | {
      ok: true;
      shouldWriteAcceptedBooking: boolean;
      claimFamilyImportOrderId: string | null;
    }
  | { ok: false; reason: string };

async function verifyShopOrderAcceptance(
  q: RepositoryQueryClient,
  so: Pick<
    typeof shopOrder.$inferSelect,
    "id" | "ledgerPartyId" | "shopOrderId" | "financialChecksum"
  >,
  copy: { id: PurchaseId; shortcode: string },
): Promise<ShopAcceptanceResult> {
  const checksum = so.financialChecksum;
  if (!checksum) {
    return {
      ok: false,
      reason: "The Shop order has no financial checksum.",
    };
  }

  let claimFamilyImportOrderId: string | null = null;
  const family = await readImportSourceClaimFamily(q, {
    ledgerPartyId: so.ledgerPartyId,
    kind: "shop_order",
    externalKey: so.shopOrderId,
  });
  if (family) {
    const associations = await q
      .select({
        id: importSourceOrder.id,
        purchaseId: importSourceOrder.purchaseId,
        checksum: importSourceOrder.checksum,
      })
      .from(importSourceOrder)
      .where(
        and(
          inArray(
            importSourceOrder.sourceClaimId,
            family.members.map(({ id }) => id),
          ),
          isNotNull(importSourceOrder.purchaseId),
        ),
      )
      .limit(2);
    if (associations.length > 0) {
      if (
        associations.length !== 1 ||
        associations[0]?.purchaseId !== copy.id ||
        associations[0].checksum !== checksum
      ) {
        return {
          ok: false,
          reason:
            "The Shop order's claim-family association does not match the copy Purchase and checksum.",
        };
      }
      claimFamilyImportOrderId = associations[0].id;
    }
  }

  const auditedBooking = sql`${auditLog.changes}->'acceptedBooking'->'to'`;
  const [lastBooking] = await q
    .select({
      purchaseId: sql<string>`${auditedBooking}->>'purchaseId'`,
      checksum: sql<string>`${auditedBooking}->>'checksum'`,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "shopOrder"),
        eq(auditLog.entityId, so.id),
        isNotNull(auditedBooking),
      ),
    )
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(1);

  if (claimFamilyImportOrderId !== null) {
    // Claim-family association outranks audit log; write acceptedBooking
    // only if an existing acceptedBooking audit entry already names the copy.
    return {
      ok: true,
      shouldWriteAcceptedBooking:
        lastBooking !== undefined &&
        lastBooking.purchaseId === copy.id &&
        lastBooking.checksum === checksum,
      claimFamilyImportOrderId,
    };
  }

  if (lastBooking) {
    if (
      lastBooking.purchaseId !== copy.id ||
      lastBooking.checksum !== checksum
    ) {
      return {
        ok: false,
        reason:
          "The Shop order's latest accepted booking does not name the copy Purchase and current checksum.",
      };
    }
    return {
      ok: true,
      shouldWriteAcceptedBooking: true,
      claimFamilyImportOrderId: null,
    };
  }

  // Fallback: check atomic commit receipt (covers an in-flight intakeShopOrder
  // before it records acceptedBooking, as well as legacy completed shop_sync runs).
  const [receipt] = await q
    .select({ id: runOperation.id, runStatus: run.status })
    .from(importPreparedOrder)
    .innerJoin(run, eq(run.id, importPreparedOrder.runId))
    .innerJoin(
      runOperation,
      and(
        eq(runOperation.runId, run.id),
        sql`${runOperation.operationId} = 'commit:' || ${importPreparedOrder.itemOperationId}`,
      ),
    )
    .where(
      and(
        eq(run.ledgerPartyId, so.ledgerPartyId),
        eq(run.purpose, "shop_sync"),
        notDeleted(run),
        eq(importPreparedOrder.sourceKind, "shop_order"),
        eq(importPreparedOrder.sourceExternalKey, so.shopOrderId),
        eq(importPreparedOrder.sourceChecksum, checksum),
        eq(importPreparedOrder.evidenceChecksum, checksum),
        eq(runOperation.kind, "commit_purchase_import"),
        eq(runOperation.state, "completed"),
        sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${runOperation.result}->'items') item
          WHERE item->>'stableOrderId' = ${importPreparedOrder.stableOrderId}
            AND item->>'purchaseId' = ${copy.shortcode}
            AND item->>'outcome' IN (${bookingOutcome.enum.created}, ${bookingOutcome.enum.updated})
        )`,
      ),
    )
    .limit(1);

  if (!receipt) {
    return {
      ok: false,
      reason:
        "The Shop order has no current accepted booking naming the copy Purchase.",
    };
  }
  return {
    ok: true,
    // During a running shop_sync intake, intakeShopOrder writes the single
    // acceptedBooking audit entry after foldPurchasePair returns.
    shouldWriteAcceptedBooking: receipt.runStatus !== "running",
    claimFamilyImportOrderId: null,
  };
}

const savedPurchaseRowSchema = z.object({
  id: z.uuid(),
  vendorId: z.uuid(),
  vendorAccountId: z.uuid().nullable(),
  purchaserOverrideId: z.uuid().nullable(),
  defaultProjectId: z.uuid().nullable(),
  defaultOutingId: z.uuid().nullable(),
  defaultTrade: z.string().nullable(),
  spendingCategoryId: z.uuid().nullable(),
  spendingCategoryOrigin: z.enum(["legacy", "manual", "source"]),
  itemizationExpectation: z
    .enum(["required", "not_expected", "unknown"])
    .nullable(),
  orderId: z.string().nullable(),
  statedTotalMinor: z.string().nullable(),
  displayLabel: z.string().nullable(),
  notes: z.string().nullable(),
  date: z.string().nullable(),
  sourceCurrency: z.string().nullable(),
  sourceStatedTotalMinor: z.number().nullable(),
  fxStatus: z.enum(["estimated", "settled", "manual"]).nullable(),
  fxRate: z.number().nullable(),
  fxRateDate: z.string().nullable(),
  pointsAccountId: z.uuid().nullable(),
  pointsUsed: z.number().nullable(),
  lifecycleDisposition: z.enum(["active", "cancelled", "refunded"]),
});
type SavedPurchaseRow = z.output<typeof savedPurchaseRowSchema>;

const savedExpenseRowSchema = z.object({
  id: z.uuid(),
  purchaseId: z.uuid().nullable(),
  name: z.string(),
  costMinor: z.string().nullable(),
  date: z.string().nullable(),
  costType: z.string(),
  trade: z.string().nullable(),
  lineKind: z.string(),
  lineBasis: z.string(),
  economicRole: z.string(),
  future: z.boolean(),
  projectId: z.uuid().nullable(),
  outingId: z.uuid().nullable(),
  spendingCategoryId: z.uuid().nullable(),
  productId: z.uuid().nullable(),
  productQuantity: z.number().nullable(),
  productQuantityUnit: z.string().nullable(),
  bookingTransactionCode: z.string().nullable(),
  notes: z.string().nullable(),
  url: z.string().nullable(),
  deleted: z.boolean(),
});
type SavedExpenseRow = z.output<typeof savedExpenseRowSchema>;

const savedDecisionSchema = z.object({
  subject: z.string(),
  channel: decisionChannel,
  slot: z.string(),
  field: z.string().nullable(),
  kind: decisionKind,
  value: z.json().nullable(),
  other: z.string().nullable(),
  actorKind: decisionActorKind,
  actorId: z.string().nullable(),
});
type SavedDecision = z.output<typeof savedDecisionSchema>;

const digestScopeSchema = z.object({
  paidId: z.uuid(),
  copyId: z.uuid(),
  shopOrderId: z.uuid(),
  expenseIds: z.array(z.uuid()),
  externalIdIds: z.array(z.uuid()),
  shipmentIds: z.array(z.uuid()),
  emailLinkIds: z.array(z.uuid()),
  paymentEvidenceIds: z.array(z.uuid()),
  importOrderIds: z.array(z.uuid()),
  allocationIds: z.array(z.uuid()),
  redirectedEntityIds: z.array(z.uuid()),
  observationIds: z.array(z.uuid()),
  dismissedCardIds: z.array(z.uuid()),
  decisionSubjects: z.array(z.string()),
});
type DigestScope = z.output<typeof digestScopeSchema>;

const shopCopyFoldReceiptSchema = z.object({
  reconcileId: z.uuid(),
  mode: z.enum(["pair", "split"]),
  paidPurchaseId: z.uuid(),
  paidShortcode: z.string(),
  copyPurchaseId: z.uuid(),
  copyShortcode: z.string(),
  shopOrderId: z.uuid(),
  shopOrderChecksum: z.string(),
  movedShopOrderIds: z.array(z.uuid()),
  paidBefore: savedPurchaseRowSchema,
  copyBefore: savedPurchaseRowSchema,
  expensesBefore: z.array(savedExpenseRowSchema),
  retiredExpenseIds: z.array(z.uuid()),
  movedExternalIdIds: z.array(z.uuid()),
  createdExternalIdIds: z.array(z.uuid()),
  movedShipmentIds: z.array(z.uuid()),
  shipmentItemMoves: z.array(
    z.object({
      id: z.uuid(),
      shipmentId: z.uuid(),
      fromExpenseId: z.uuid(),
      toExpenseId: z.uuid(),
    }),
  ),
  movedPaymentEvidenceIds: z.array(z.uuid()),
  movedImportOrderIds: z.array(z.uuid()),
  movedEmailLinkIds: z.array(z.uuid()),
  createdEmailLinkIds: z.array(z.uuid()),
  redirects: z.array(
    z.object({
      entityId: z.uuid(),
      priorMergedIntoId: z.uuid(),
    }),
  ),
  observationsBefore: z.array(
    z.object({
      id: z.uuid(),
      purchaseId: z.uuid().nullable(),
      factKeys: z.array(z.string()),
    }),
  ),
  dismissedCardIds: z.array(z.uuid()),
  decisionsBefore: z.array(savedDecisionSchema),
  digestScope: digestScopeSchema,
  beforeDigest: z.hash("sha256"),
  afterDigest: z.hash("sha256"),
});
type ShopCopyFoldReceipt = z.output<typeof shopCopyFoldReceiptSchema>;

const shopCopyFoldUndoneSchema = z.object({
  reconcileId: z.uuid(),
  copyPurchaseId: z.uuid(),
  copyShortcode: z.string(),
});

function serializePurchaseRow(
  row: typeof purchase.$inferSelect,
): SavedPurchaseRow {
  return {
    id: row.id,
    vendorId: row.vendorId,
    vendorAccountId: row.vendorAccountId,
    purchaserOverrideId: row.purchaserOverrideId,
    defaultProjectId: row.defaultProjectId,
    defaultOutingId: row.defaultOutingId,
    defaultTrade: row.defaultTrade,
    spendingCategoryId: row.spendingCategoryId,
    spendingCategoryOrigin: row.spendingCategoryOrigin,
    itemizationExpectation: row.itemizationExpectation,
    orderId: row.orderId,
    statedTotalMinor:
      row.statedTotal === null ? null : row.statedTotal.toString(),
    displayLabel: row.displayLabel,
    notes: row.notes,
    date: row.date,
    sourceCurrency: row.sourceCurrency,
    sourceStatedTotalMinor: row.sourceStatedTotalMinor,
    fxStatus: row.fxStatus,
    fxRate: row.fxRate,
    fxRateDate: row.fxRateDate,
    pointsAccountId: row.pointsAccountId,
    pointsUsed: row.pointsUsed,
    lifecycleDisposition: row.lifecycleDisposition,
  };
}

function serializeExpenseRow(
  row: typeof expense.$inferSelect,
): SavedExpenseRow {
  return {
    id: row.id,
    purchaseId: row.purchaseId,
    name: row.name,
    costMinor: row.cost === null ? null : row.cost.toString(),
    date: row.date,
    costType: row.costType,
    trade: row.trade,
    lineKind: row.lineKind,
    lineBasis: row.lineBasis,
    economicRole: row.economicRole,
    future: row.future,
    projectId: row.projectId,
    outingId: row.outingId,
    spendingCategoryId: row.spendingCategoryId,
    productId: row.productId,
    productQuantity: row.productQuantity,
    productQuantityUnit: row.productQuantityUnit,
    bookingTransactionCode: row.bookingTransactionCode,
    notes: row.notes,
    url: row.url,
    deleted: row.deletedAt !== null,
  };
}

function emailLinkSlotFilter(paidId: PurchaseId, copyId: PurchaseId) {
  return and(
    eq(decisionCurrentState.subjectType, "email"),
    eq(decisionCurrentState.channel, "assignment"),
    or(
      sql`${decisionCurrentState.field} LIKE ${`link:${paidId}:%`}`,
      sql`${decisionCurrentState.field} LIKE ${`link:${copyId}:%`}`,
    ),
  );
}

async function readActiveScopeDecisions(
  q: RepositoryQueryClient,
  subjects: readonly string[],
  paidId: PurchaseId,
  copyId: PurchaseId,
): Promise<SavedDecision[]> {
  const uniqueSubjects = uniq([...subjects]).sort();
  const [subjectRows, emailRows] = await Promise.all([
    uniqueSubjects.length > 0
      ? q
          .select({
            subject: decisionCurrentState.subject,
            channel: decisionCurrentState.channel,
            slot: decisionCurrentState.slot,
            field: decisionCurrentState.field,
            kind: decisionCurrentState.kind,
            value: decisionCurrentState.value,
            other: decisionCurrentState.other,
            actorKind: decisionCurrentState.actorKind,
            actorId: decisionCurrentState.actorId,
          })
          .from(decisionCurrentState)
          .where(
            or(
              inArray(decisionCurrentState.subject, uniqueSubjects),
              inArray(decisionCurrentState.other, uniqueSubjects),
            ),
          )
      : [],
    q
      .select({
        subject: decisionCurrentState.subject,
        channel: decisionCurrentState.channel,
        slot: decisionCurrentState.slot,
        field: decisionCurrentState.field,
        kind: decisionCurrentState.kind,
        value: decisionCurrentState.value,
        other: decisionCurrentState.other,
        actorKind: decisionCurrentState.actorKind,
        actorId: decisionCurrentState.actorId,
      })
      .from(decisionCurrentState)
      .where(emailLinkSlotFilter(paidId, copyId)),
  ]);

  const byKey = new Map<string, SavedDecision>();
  for (const row of [...subjectRows, ...emailRows]) {
    if (row.kind === "release") continue;
    const key = `${row.subject}\0${row.channel}\0${row.slot}`;
    byKey.set(key, {
      subject: row.subject,
      channel: row.channel,
      slot: row.slot,
      field: row.field,
      kind: row.kind,
      value: row.value ?? null,
      other: row.other,
      actorKind: row.actorKind,
      actorId: row.actorId,
    });
  }
  return [...byKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, value]) => value);
}

/**
 * Full dependent-state digest for Shop copy merge & undo. Digests only stable
 * columns of Shipments and ShopOrders so carrier/delivery syncs do not block
 * undo, and normalizes `release` decisions away.
 */
async function computeShopRestatementDigest(
  db: Database,
  scope: DigestScope,
  options: { ignoreDistinctPair?: [PurchaseId, PurchaseId] } = {},
): Promise<string> {
  const q = repositoryQueries(db);
  const paidId = parseEntityId("purchase", scope.paidId);
  const copyId = parseEntityId("purchase", scope.copyId);
  const pairIds: PurchaseId[] = [paidId, copyId];
  const shopOrderId = parseEntityId("shopOrder", scope.shopOrderId);
  const scopeExpenseIds = scope.expenseIds.map((id) =>
    parseEntityId("expense", id),
  );
  const scopeShipmentIds = scope.shipmentIds.map((id) =>
    parseEntityId("shipment", id),
  );

  const [purchaseRows, expenseRows] = await Promise.all([
    q
      .select()
      .from(purchase)
      .where(inArray(purchase.id, pairIds))
      .orderBy(asc(purchase.id)),
    q
      .select()
      .from(expense)
      .where(
        scopeExpenseIds.length > 0
          ? or(
              inArray(expense.purchaseId, pairIds),
              inArray(expense.id, scopeExpenseIds),
            )
          : inArray(expense.purchaseId, pairIds),
      )
      .orderBy(asc(expense.id)),
  ]);

  const allExpenseIds = uniq([
    ...scopeExpenseIds,
    ...expenseRows.map((row) => row.id),
  ]);

  const [
    shareRows,
    externalIdRows,
    shipmentRows,
    shopOrderRows,
    emailLinkRows,
    paymentEvidenceRows,
    importOrderRows,
    attachmentRows,
    entityLinkRows,
    allocationRows,
    identityRows,
    observationRows,
    inventoryRows,
    utilityBillRows,
    claimRows,
    exceptionRows,
    dismissedCardRows,
    activeDecisions,
  ] = await Promise.all([
    allExpenseIds.length > 0
      ? q
          .select()
          .from(expenseAttribution)
          .where(inArray(expenseAttribution.expenseId, allExpenseIds))
          .orderBy(asc(expenseAttribution.id))
      : [],
    q
      .select()
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityKind, "purchase"),
          inArray(entityExternalId.entityId, pairIds),
          notDeleted(entityExternalId),
        ),
      )
      .orderBy(asc(entityExternalId.id)),
    q
      .select({
        id: shipment.id,
        purchaseId: shipment.purchaseId,
        orderId: shipment.orderId,
        purpose: shipment.purpose,
        purchaseAssociationReviewed: shipment.purchaseAssociationReviewed,
        deletedAt: shipment.deletedAt,
      })
      .from(shipment)
      .where(
        scopeShipmentIds.length > 0
          ? or(
              inArray(shipment.purchaseId, pairIds),
              inArray(shipment.id, scopeShipmentIds),
            )
          : inArray(shipment.purchaseId, pairIds),
      )
      .orderBy(asc(shipment.id)),
    q
      .select({
        id: shopOrder.id,
        ledgerPartyId: shopOrder.ledgerPartyId,
        linkedPurchaseId: shopOrder.linkedPurchaseId,
        vendorId: shopOrder.vendorId,
        shopOrderId: shopOrder.shopOrderId,
        source: shopOrder.source,
        shopifyOrderId: shopOrder.shopifyOrderId,
        currency: shopOrder.currency,
        total: shopOrder.total,
        lineSum: shopOrder.lineSum,
        unitemizedDelta: shopOrder.unitemizedDelta,
        financialChecksum: shopOrder.financialChecksum,
        deletedAt: shopOrder.deletedAt,
      })
      .from(shopOrder)
      .where(
        or(
          inArray(shopOrder.linkedPurchaseId, pairIds),
          eq(shopOrder.id, shopOrderId),
        ),
      )
      .orderBy(asc(shopOrder.id)),
    q
      .select({
        id: emailPurchaseLink.id,
        emailId: emailPurchaseLink.emailId,
        purchaseId: emailPurchaseLink.purchaseId,
        kind: emailPurchaseLink.kind,
        sourceOrderId: emailPurchaseLink.sourceOrderId,
        eventId: emailPurchaseLink.eventId,
        source: emailPurchaseLink.source,
        changed: emailPurchaseLink.changed,
        ownerEligible: emailPurchaseLink.ownerEligible,
      })
      .from(emailPurchaseLink)
      .where(
        scope.emailLinkIds.length > 0
          ? or(
              inArray(emailPurchaseLink.purchaseId, pairIds),
              inArray(emailPurchaseLink.id, scope.emailLinkIds),
            )
          : inArray(emailPurchaseLink.purchaseId, pairIds),
      )
      .orderBy(asc(emailPurchaseLink.id)),
    q
      .select({
        id: purchasePaymentEvidence.id,
        purchaseId: purchasePaymentEvidence.purchaseId,
        sourceClaimId: purchasePaymentEvidence.sourceClaimId,
        orderObservationId: purchasePaymentEvidence.orderObservationId,
        amountMinor: purchasePaymentEvidence.amountMinor,
        chargedAt: purchasePaymentEvidence.chargedAt,
        cardLastFour: purchasePaymentEvidence.cardLastFour,
        tender: purchasePaymentEvidence.tender,
        description: purchasePaymentEvidence.description,
        evidenceIndex: purchasePaymentEvidence.evidenceIndex,
      })
      .from(purchasePaymentEvidence)
      .where(
        scope.paymentEvidenceIds.length > 0
          ? or(
              inArray(purchasePaymentEvidence.purchaseId, pairIds),
              inArray(purchasePaymentEvidence.id, scope.paymentEvidenceIds),
            )
          : inArray(purchasePaymentEvidence.purchaseId, pairIds),
      )
      .orderBy(asc(purchasePaymentEvidence.id)),
    q
      .select({
        id: importSourceOrder.id,
        sourceClaimId: importSourceOrder.sourceClaimId,
        orderKey: importSourceOrder.orderKey,
        purchaseId: importSourceOrder.purchaseId,
        checksum: importSourceOrder.checksum,
        outputFingerprint: importSourceOrder.outputFingerprint,
        acceptedObservationId: importSourceOrder.acceptedObservationId,
      })
      .from(importSourceOrder)
      .where(
        scope.importOrderIds.length > 0
          ? or(
              inArray(importSourceOrder.purchaseId, pairIds),
              inArray(importSourceOrder.id, scope.importOrderIds),
            )
          : inArray(importSourceOrder.purchaseId, pairIds),
      )
      .orderBy(asc(importSourceOrder.id)),
    q
      .select({
        id: entityAttachment.id,
        entityId: entityAttachment.entityId,
        entityKind: entityAttachment.entityKind,
        role: entityAttachment.role,
        imageId: entityAttachment.imageId,
        sortOrder: entityAttachment.sortOrder,
        documentKind: entityAttachment.documentKind,
      })
      .from(entityAttachment)
      .where(
        and(
          inArray(entityAttachment.entityId, [...pairIds, ...allExpenseIds]),
          notDeleted(entityAttachment),
        ),
      )
      .orderBy(asc(entityAttachment.id)),
    q
      .select({
        id: entityLink.id,
        kind: entityLink.kind,
        fromKind: entityLink.fromKind,
        fromEntityId: entityLink.fromEntityId,
        toKind: entityLink.toKind,
        toEntityId: entityLink.toEntityId,
      })
      .from(entityLink)
      .where(
        and(
          or(
            inArray(entityLink.fromEntityId, pairIds),
            inArray(entityLink.toEntityId, pairIds),
          ),
          notDeleted(entityLink),
        ),
      )
      .orderBy(asc(entityLink.id)),
    q
      .select({
        id: financialTransactionAllocation.id,
        transactionId: financialTransactionAllocation.transactionId,
        purchaseId: financialTransactionAllocation.purchaseId,
        amountMinor: financialTransactionAllocation.amountMinor,
        confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          scope.allocationIds.length > 0
            ? or(
                inArray(financialTransactionAllocation.purchaseId, pairIds),
                inArray(financialTransactionAllocation.id, scope.allocationIds),
              )
            : inArray(financialTransactionAllocation.purchaseId, pairIds),
          notDeleted(financialTransactionAllocation),
        ),
      )
      .orderBy(asc(financialTransactionAllocation.id)),
    q
      .select({
        id: entityIdentity.id,
        kind: entityIdentity.kind,
        shortcode: entityIdentity.shortcode,
        deletedAt: entityIdentity.deletedAt,
        mergedIntoId: entityIdentity.mergedIntoId,
      })
      .from(entityIdentity)
      .where(
        or(
          inArray(entityIdentity.id, [
            ...pairIds,
            ...allExpenseIds,
            ...scope.redirectedEntityIds,
          ]),
          inArray(entityIdentity.mergedIntoId, pairIds),
        ),
      )
      .orderBy(asc(entityIdentity.id)),
    q
      .select({
        id: sourceOrderObservation.id,
        purchaseId: sourceOrderObservation.purchaseId,
        checksum: sourceOrderObservation.checksum,
        factKeys: sourceOrderObservation.factKeys,
      })
      .from(sourceOrderObservation)
      .where(
        scope.observationIds.length > 0
          ? or(
              inArray(sourceOrderObservation.id, scope.observationIds),
              inArray(sourceOrderObservation.purchaseId, pairIds),
            )
          : inArray(sourceOrderObservation.purchaseId, pairIds),
      )
      .orderBy(asc(sourceOrderObservation.id)),
    q
      .select({
        id: inventoryEntry.id,
        sourcePurchaseId: inventoryEntry.sourcePurchaseId,
        sourceExpenseId: inventoryEntry.sourceExpenseId,
      })
      .from(inventoryEntry)
      .where(
        and(
          allExpenseIds.length > 0
            ? or(
                inArray(inventoryEntry.sourcePurchaseId, pairIds),
                inArray(inventoryEntry.sourceExpenseId, allExpenseIds),
              )
            : inArray(inventoryEntry.sourcePurchaseId, pairIds),
          notDeleted(inventoryEntry),
        ),
      )
      .orderBy(asc(inventoryEntry.id)),
    q
      .select({ id: utilityBill.id, purchaseId: utilityBill.purchaseId })
      .from(utilityBill)
      .where(
        and(inArray(utilityBill.purchaseId, pairIds), notDeleted(utilityBill)),
      )
      .orderBy(asc(utilityBill.id)),
    allExpenseIds.length > 0
      ? q
          .select({
            id: ledgerSourceClaim.id,
            expenseId: ledgerSourceClaim.expenseId,
          })
          .from(ledgerSourceClaim)
          .where(
            and(
              inArray(ledgerSourceClaim.expenseId, allExpenseIds),
              notDeleted(ledgerSourceClaim),
            ),
          )
          .orderBy(asc(ledgerSourceClaim.id))
      : [],
    q
      .select({
        id: dataExceptionRecord.id,
        entityId: dataExceptionRecord.entityId,
        check: dataExceptionRecord.check,
        reason: dataExceptionRecord.reason,
        note: dataExceptionRecord.note,
      })
      .from(dataExceptionRecord)
      .where(
        inArray(dataExceptionRecord.entityId, [...pairIds, ...allExpenseIds]),
      )
      .orderBy(asc(dataExceptionRecord.id)),
    scope.dismissedCardIds.length > 0
      ? q
          .select({
            id: needsYouQuestion.id,
            status: needsYouQuestion.status,
          })
          .from(needsYouQuestion)
          .where(inArray(needsYouQuestion.id, scope.dismissedCardIds))
          .orderBy(asc(needsYouQuestion.id))
      : [],
    readActiveScopeDecisions(q, scope.decisionSubjects, paidId, copyId),
  ]);

  const allShipmentIds = uniq([
    ...scopeShipmentIds,
    ...shipmentRows.map((row) => row.id),
  ]);
  const shipmentItemRows =
    allShipmentIds.length > 0 || allExpenseIds.length > 0
      ? await q
          .select({
            id: shipmentItem.id,
            shipmentId: shipmentItem.shipmentId,
            productId: shipmentItem.productId,
            expenseId: shipmentItem.expenseId,
            quantity: shipmentItem.quantity,
          })
          .from(shipmentItem)
          .where(
            allShipmentIds.length > 0 && allExpenseIds.length > 0
              ? or(
                  inArray(shipmentItem.shipmentId, allShipmentIds),
                  inArray(shipmentItem.expenseId, allExpenseIds),
                )
              : allShipmentIds.length > 0
                ? inArray(shipmentItem.shipmentId, allShipmentIds)
                : inArray(shipmentItem.expenseId, allExpenseIds),
          )
          .orderBy(asc(shipmentItem.id))
      : [];

  const distinctSubjectPair = options.ignoreDistinctPair
    ? (
        [
          `purchase:${options.ignoreDistinctPair[0]}`,
          `purchase:${options.ignoreDistinctPair[1]}`,
        ] as const
      ).toSorted()
    : null;

  const filteredDecisions = activeDecisions
    .filter((row) => {
      if (
        distinctSubjectPair &&
        row.channel === "identity" &&
        row.kind === "distinct" &&
        row.subject === distinctSubjectPair[0] &&
        row.slot === distinctSubjectPair[1]
      ) {
        return false;
      }
      return true;
    })
    .map((row) => ({
      subject: row.subject,
      channel: row.channel,
      slot: row.slot,
      field: row.field,
      kind: row.kind,
      value: row.value,
      other: row.other,
      actorKind: row.actorKind,
    }));

  return sha256CanonicalJson(
    jsonSnapshot.parse({
      purchases: purchaseRows.map((row) => ({
        ...serializePurchaseRow(row),
        deleted: row.deletedAt !== null,
      })),
      expenses: expenseRows.map(serializeExpenseRow),
      shares: shareRows.map((row) => ({
        id: row.id,
        expenseId: row.expenseId,
        role: row.role,
        ledgerPartyId: row.ledgerPartyId,
        weight: row.weight,
        deleted: row.deletedAt !== null,
      })),
      externalIds: externalIdRows.map((row) => ({
        id: row.id,
        entityId: row.entityId,
        source: row.source,
        kind: row.kind,
        externalId: row.externalId,
        url: row.url,
        isPrimary: row.isPrimary,
      })),
      shipments: shipmentRows.map((row) => ({
        id: row.id,
        purchaseId: row.purchaseId,
        orderId: row.orderId,
        purpose: row.purpose,
        purchaseAssociationReviewed: row.purchaseAssociationReviewed,
        deleted: row.deletedAt !== null,
      })),
      shipmentItems: shipmentItemRows,
      shopOrders: shopOrderRows.map((row) => ({
        id: row.id,
        ledgerPartyId: row.ledgerPartyId,
        linkedPurchaseId: row.linkedPurchaseId,
        vendorId: row.vendorId,
        shopOrderId: row.shopOrderId,
        source: row.source,
        shopifyOrderId: row.shopifyOrderId,
        currency: row.currency,
        total: row.total === null ? null : row.total.toString(),
        lineSum: row.lineSum === null ? null : row.lineSum.toString(),
        unitemizedDelta:
          row.unitemizedDelta === null ? null : row.unitemizedDelta.toString(),
        financialChecksum: row.financialChecksum,
        deleted: row.deletedAt !== null,
      })),
      emailLinks: emailLinkRows,
      paymentEvidence: paymentEvidenceRows.map((row) => ({
        ...row,
        amountMinor: row.amountMinor.toString(),
        chargedAt: row.chargedAt?.toISOString() ?? null,
      })),
      importOrders: importOrderRows,
      attachments: attachmentRows,
      entityLinks: entityLinkRows,
      allocations: allocationRows.map((row) => ({
        ...row,
        amountMinor: row.amountMinor.toString(),
      })),
      identities: identityRows.map((row) => ({
        id: row.id,
        kind: row.kind,
        shortcode: row.shortcode,
        deleted: row.deletedAt !== null,
        mergedIntoId: row.mergedIntoId,
      })),
      observations: observationRows.map((row) => ({
        id: row.id,
        purchaseId: row.purchaseId,
        checksum: row.checksum,
        factKeys: [...row.factKeys].sort(),
      })),
      inventory: inventoryRows,
      utilityBills: utilityBillRows,
      ledgerClaims: claimRows,
      exceptions: exceptionRows,
      dismissedCards: dismissedCardRows,
      decisions: filteredDecisions,
    }),
  );
}

async function livePurchasesFingerprint(
  q: RepositoryQueryClient,
  excludeId?: PurchaseId,
): Promise<{ cnt: number; hash: string }> {
  const result = await q.execute<{ cnt: number; hash: string }>(sql`
    SELECT
      count(*)::int AS cnt,
      md5(coalesce(string_agg(p.id::text, ',' ORDER BY p.id), '')) AS hash
    FROM "Purchase" p
    WHERE ${notDeleted("p")}
      ${excludeId ? sql`AND p.id <> ${excludeId}::uuid` : sql.empty()}
  `);
  const row = result.rows[0];
  return { cnt: Number(row?.cnt ?? 0), hash: row?.hash ?? "" };
}

async function loadShopCopyExtras(
  q: RepositoryQueryClient,
  paidRow: typeof purchase.$inferSelect,
  copyRow: typeof purchase.$inferSelect,
  allLineIds: readonly ExpenseId[],
  shopOrderTotal: bigint | null,
): Promise<ShopRestatementCopyExtras> {
  const copyId = copyRow.id;
  const [
    copyAttachments,
    copyInventory,
    copyUtilityBills,
    copyEntityLinks,
    copyExceptions,
    lineInventory,
    lineOffsets,
    lineExceptions,
    lineMetaRows,
    copyDefaultTradeDecisions,
  ] = await Promise.all([
    q
      .select({ id: entityAttachment.id })
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, copyId),
          notDeleted(entityAttachment),
        ),
      )
      .limit(1),
    q
      .select({ id: inventoryEntry.id })
      .from(inventoryEntry)
      .where(
        and(
          eq(inventoryEntry.sourcePurchaseId, copyId),
          notDeleted(inventoryEntry),
        ),
      )
      .limit(1),
    q
      .select({ id: utilityBill.id })
      .from(utilityBill)
      .where(and(eq(utilityBill.purchaseId, copyId), notDeleted(utilityBill)))
      .limit(1),
    q
      .select({ id: entityLink.id })
      .from(entityLink)
      .where(
        and(
          or(
            eq(entityLink.fromEntityId, copyId),
            eq(entityLink.toEntityId, copyId),
          ),
          notDeleted(entityLink),
        ),
      )
      .limit(1),
    q
      .select({ id: dataExceptionRecord.id })
      .from(dataExceptionRecord)
      .where(eq(dataExceptionRecord.entityId, copyId))
      .limit(1),
    allLineIds.length > 0
      ? q
          .select({ expenseId: inventoryEntry.sourceExpenseId })
          .from(inventoryEntry)
          .where(
            and(
              inArray(inventoryEntry.sourceExpenseId, [...allLineIds]),
              notDeleted(inventoryEntry),
            ),
          )
      : [],
    allLineIds.length > 0
      ? q
          .select({
            id: expense.id,
            offsetsExpenseId: expense.offsetsExpenseId,
          })
          .from(expense)
          .where(
            and(
              or(
                and(
                  inArray(expense.id, [...allLineIds]),
                  isNotNull(expense.offsetsExpenseId),
                ),
                inArray(expense.offsetsExpenseId, [...allLineIds]),
              ),
              notDeleted(expense),
            ),
          )
      : [],
    allLineIds.length > 0
      ? q
          .select({ entityId: dataExceptionRecord.entityId })
          .from(dataExceptionRecord)
          .where(inArray(dataExceptionRecord.entityId, [...allLineIds]))
      : [],
    allLineIds.length > 0
      ? q
          .select({
            id: expense.id,
            outingId: expense.outingId,
            effectiveTrade: effectiveExpenseTradeSql(),
          })
          .from(expense)
          .where(inArray(expense.id, [...allLineIds]))
      : [],
    q
      .select({ actorKind: decisionCurrentState.actorKind })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.subject, `purchase:${copyId}`),
          eq(decisionCurrentState.channel, "assignment"),
          eq(decisionCurrentState.slot, "defaultTrade"),
          sql`${decisionCurrentState.kind} <> ${"release"}`,
        ),
      )
      .limit(1),
  ]);

  const offsetExpenseIds = new Set<ExpenseId>();
  for (const row of lineOffsets) {
    offsetExpenseIds.add(row.id);
    if (row.offsetsExpenseId) offsetExpenseIds.add(row.offsetsExpenseId);
  }

  return {
    vendorAccountConflict:
      paidRow.vendorAccountId !== null &&
      copyRow.vendorAccountId !== null &&
      paidRow.vendorAccountId !== copyRow.vendorAccountId,
    copyHasMemberDefaultTrade:
      copyDefaultTradeDecisions[0]?.actorKind === "member",
    hasAttachmentsOnCopy: copyAttachments.length > 0,
    hasInventoryOnCopy: copyInventory.length > 0,
    hasUtilityBillsOnCopy: copyUtilityBills.length > 0,
    hasEntityLinksOnCopy: copyEntityLinks.length > 0,
    hasExceptionsOnCopy: copyExceptions.length > 0,
    inventoryExpenseIds: new Set(
      lineInventory.flatMap((row) => (row.expenseId ? [row.expenseId] : [])),
    ),
    offsetExpenseIds,
    exceptionExpenseIds: new Set(
      lineExceptions.map((row) => parseEntityId("expense", row.entityId)),
    ),
    lineOutings: new Map<ExpenseId, OutingId | null>(
      lineMetaRows.map((row) => [row.id, row.outingId]),
    ),
    effectiveTrades: new Map<ExpenseId, Trade | null>(
      lineMetaRows.map((row) => [row.id, row.effectiveTrade]),
    ),
    shopOrderTotal,
  };
}

type ValidatedShopPlan = Extract<
  ReturnType<typeof planShopRestatement>,
  { ok: true }
>;

type PlannedSourceDecisions = {
  sources: Awaited<ReturnType<typeof readFoldSources>>;
  allSourceSubjects: string[];
  sourceDecisions: DecisionInsertSpec[];
  expectedAcceptedLines: Array<{
    sourceOrderId: string;
    lineIndex: number;
    lineKey: string;
    expectedExpenseId: ExpenseId | null;
    expectedProductId: ProductId | null;
  }>;
};

async function planAcceptedSourceRebinding(
  database: Database,
  q: RepositoryQueryClient,
  input: {
    paidId: PurchaseId;
    copyId: PurchaseId;
    paidShortcode: string;
    copyShortcode: string;
    plan: ValidatedShopPlan;
    actor: ActorContext;
    observationId?: string;
  },
): Promise<PlannedSourceDecisions> {
  const {
    paidId,
    copyId,
    paidShortcode,
    copyShortcode,
    plan,
    actor,
    observationId,
  } = input;
  const sources = await readFoldSources(database, [paidId, copyId]);
  if (observationId && !sources.some((source) => source.id === observationId)) {
    throw shopRestatementRefusal(paidShortcode, copyShortcode, [
      "An unbound order observation was passed to a Shop copy restatement merge.",
    ]);
  }

  const sourceIds = sources.map((source) => source.id);
  const lineOwnersRes =
    sourceIds.length > 0
      ? await q.execute<{
          sourceOrderId: string;
          lineIndex: number;
          lineKey: string;
          expenseId: string | null;
        }>(sql`
          SELECT "sourceOrderId", "lineIndex", "lineKey", "expenseId"
          FROM ${acceptedOrderLinesSql} lines
          WHERE lines."sourceOrderId" = ANY(${textArrayParam(sourceIds)}::uuid[])
        `)
      : { rows: [] };
  const lineOwners = lineOwnersRes.rows;

  const eventKeysBySourceId = new Map(
    sources.map((source) => [source.id, orderEventKey(source)]),
  );
  const allSourceSubjects = uniq(
    sources.flatMap((source) => {
      const key = eventKeysBySourceId.get(source.id)!;
      return [key, `purchaseEvent:${key}`];
    }),
  );

  const existingSourceDecisions =
    allSourceSubjects.length > 0
      ? await q
          .select()
          .from(decisionCurrentState)
          .where(
            and(
              inArray(decisionCurrentState.subject, allSourceSubjects),
              eq(decisionCurrentState.channel, "assignment"),
            ),
          )
      : [];

  const activeSourceDecision = (subjects: readonly string[], slot: string) =>
    existingSourceDecisions.find(
      (row) =>
        subjects.includes(row.subject) &&
        row.slot === slot &&
        row.kind !== "release",
    );

  const paidLineIds = new Set(plan.paid.lines.map((line) => line.id));
  const copyLineIds = new Set(plan.copy.lines.map((line) => line.id));
  const retiredSet = new Set(plan.retiredExpenseIds);
  const pairByCopyId =
    plan.mode === "pair"
      ? new Map(plan.pairs.map((pair) => [pair.copy.id, pair]))
      : new Map<ExpenseId, never>();
  const expectedProductByExpenseId = new Map(
    plan.expectedSurvivingLines.map((line) => [line.id, line.productId]),
  );

  const mapOwnerExpense = (
    currentExpenseId: string | null,
  ): { ok: true; target: ExpenseId | null } | { ok: false } => {
    if (currentExpenseId === null) return { ok: true, target: null };
    const id = parseEntityId("expense", currentExpenseId);
    if (plan.mode === "pair") {
      if (paidLineIds.has(id)) return { ok: true, target: id };
      const paired = pairByCopyId.get(id);
      if (paired) return { ok: true, target: paired.paid.id };
      if (copyLineIds.has(id)) return { ok: true, target: null };
      return { ok: false };
    }
    if (copyLineIds.has(id)) return { ok: true, target: id };
    if (id === plan.retiredPaidLine.id) return { ok: true, target: null };
    return { ok: false };
  };

  const sourceDecisions: DecisionInsertSpec[] = [];
  const claimedSlots = new Map<string, string | null>();
  const actorInfo = decisionActor(actor);
  const expectedAcceptedLines: PlannedSourceDecisions["expectedAcceptedLines"] =
    [];

  /** Returns false when an earlier version of the source made this choice. */
  const claimLine = (
    subject: string,
    slot: string,
    source: string,
    target: ExpenseId | null,
  ) => {
    const key = `${subject}\0${slot}`;
    const choice = `${source}\0${target ?? ""}`;
    const claimed = claimedSlots.get(key);
    if (claimed === undefined) {
      claimedSlots.set(key, choice);
      return true;
    }
    if (claimed !== choice) {
      throw shopRestatementRefusal(paidShortcode, copyShortcode, [
        `Accepted sources collide on line binding (${slot}).`,
      ]);
    }
    return false;
  };

  // One source read more than once keeps every version. The newest is the
  // head and supersedes the rest, unless a review already chose the head.
  for (const versions of Object.values(
    groupBy(
      sources,
      (source) =>
        `${eventKeysBySourceId.get(source.id)!}\0${orderSourceHeadField(source)}`,
    ),
  )) {
    const newest = maxBy(versions, (source) => source.createdAt.getTime())!;
    const eventKey = eventKeysBySourceId.get(newest.id)!;
    const headField = orderSourceHeadField(newest);
    const existingHead = activeSourceDecision(
      [eventKey, `purchaseEvent:${eventKey}`],
      headField,
    );
    const reviewed =
      existingHead?.kind === "set"
        ? reviewedOrderHead.safeParse(existingHead.value).data
        : undefined;
    const others = versions.filter(
      (source) => source.id !== (reviewed?.observationId ?? newest.id),
    );
    if (existingHead) {
      if (
        !reviewed ||
        others.length === versions.length ||
        others.some((source) => !reviewed.supersedes.includes(source.id))
      ) {
        throw shopRestatementRefusal(paidShortcode, copyShortcode, [
          "An accepted source has an incompatible existing source-head decision.",
        ]);
      }
      continue;
    }
    sourceDecisions.push({
      channel: "assignment",
      subject: eventKey,
      slot: headField,
      field: headField,
      kind: "set",
      value: {
        observationId: newest.id,
        supersedes: others.map((source) => source.id).sort(),
      },
      other: null,
      actorKind: actorInfo.actorKind,
      actorId: actorInfo.actorId,
    });
  }

  for (const capture of sources) {
    const eventKey = eventKeysBySourceId.get(capture.id)!;
    const eventSubject = `purchaseEvent:${eventKey}`;
    const headField = orderSourceHeadField(capture);

    const handledLineSlots = new Set<string>();
    for (const binding of capture.productBindings) {
      const lineKey = binding.stableLineId ?? String(binding.lineIndex);
      const slot = `line-record:${lineKey}`;
      handledLineSlots.add(slot);
      const ownerRow = lineOwners.find(
        (row) =>
          row.sourceOrderId === capture.id &&
          row.lineIndex === binding.lineIndex,
      );
      const mapped = mapOwnerExpense(ownerRow?.expenseId ?? null);
      if (!mapped.ok) {
        throw shopRestatementRefusal(paidShortcode, copyShortcode, [
          "An accepted receipt line belongs to an Expense outside this pair.",
        ]);
      }
      const target = mapped.target;
      if (target === null && binding.legacyExpenseId != null) {
        throw shopRestatementRefusal(paidShortcode, copyShortcode, [
          "A retired accepted receipt line carries a legacyExpenseId that cannot be cleared with none.",
        ]);
      }

      const claimed = claimLine(eventSubject, slot, headField, target);
      const existingLineChoice = activeSourceDecision(
        [eventSubject, eventKey],
        slot,
      );
      if (target !== null) {
        if (
          claimed &&
          !(
            existingLineChoice?.subject === eventSubject &&
            existingLineChoice.kind === "set" &&
            existingLineChoice.value === target
          )
        ) {
          sourceDecisions.push({
            channel: "assignment",
            subject: eventSubject,
            slot,
            field: slot,
            kind: "set",
            value: target,
            other: null,
            actorKind: actorInfo.actorKind,
            actorId: actorInfo.actorId,
          });
        }
        expectedAcceptedLines.push({
          sourceOrderId: capture.id,
          lineIndex: binding.lineIndex,
          lineKey,
          expectedExpenseId: target,
          expectedProductId: expectedProductByExpenseId.get(target) ?? null,
        });
      } else {
        if (
          claimed &&
          !(
            existingLineChoice?.subject === eventSubject &&
            existingLineChoice.kind === "none"
          )
        ) {
          sourceDecisions.push({
            channel: "assignment",
            subject: eventSubject,
            slot,
            field: slot,
            kind: "none",
            value: null,
            other: null,
            actorKind: actorInfo.actorKind,
            actorId: actorInfo.actorId,
          });
        }
        expectedAcceptedLines.push({
          sourceOrderId: capture.id,
          lineIndex: binding.lineIndex,
          lineKey,
          expectedExpenseId: null,
          expectedProductId: null,
        });
      }
    }

    for (const existing of existingSourceDecisions) {
      if (
        (existing.subject !== eventSubject && existing.subject !== eventKey) ||
        existing.kind !== "set" ||
        !existing.slot.startsWith("line-record:") ||
        handledLineSlots.has(existing.slot) ||
        typeof existing.value !== "string"
      ) {
        continue;
      }
      const currentExpId = parseEntityId("expense", existing.value);
      if (!retiredSet.has(currentExpId)) continue;
      const mapped = mapOwnerExpense(currentExpId);
      if (!mapped.ok) {
        throw shopRestatementRefusal(paidShortcode, copyShortcode, [
          "An accepted receipt line decision belongs to an Expense outside this pair.",
        ]);
      }
      if (!claimLine(eventSubject, existing.slot, headField, mapped.target))
        continue;
      sourceDecisions.push({
        channel: "assignment",
        subject: eventSubject,
        slot: existing.slot,
        field: existing.slot,
        kind: mapped.target ? "set" : "none",
        value: mapped.target,
        other: null,
        actorKind: actorInfo.actorKind,
        actorId: actorInfo.actorId,
      });
    }
  }

  return {
    sources,
    allSourceSubjects,
    sourceDecisions,
    expectedAcceptedLines,
  };
}

async function assertPostSettleInvariants(
  q: RepositoryQueryClient,
  input: {
    paidId: PurchaseId;
    copyId: PurchaseId;
    paidShortcode: string;
    copyShortcode: string;
    plan: ValidatedShopPlan;
    sourceIds: readonly string[];
    expectedAcceptedLines: PlannedSourceDecisions["expectedAcceptedLines"];
    allocationsBefore: readonly unknown[];
    livePurchasesBeforeWithoutCopy: { cnt: number; hash: string };
  },
): Promise<void> {
  const {
    paidId,
    copyId,
    paidShortcode,
    copyShortcode,
    plan,
    sourceIds,
    expectedAcceptedLines,
    allocationsBefore,
    livePurchasesBeforeWithoutCopy,
  } = input;

  const livePurchasesAfter = await livePurchasesFingerprint(q);
  if (
    livePurchasesAfter.cnt !== livePurchasesBeforeWithoutCopy.cnt ||
    livePurchasesAfter.hash !== livePurchasesBeforeWithoutCopy.hash
  ) {
    throw shopRestatementRefusal(paidShortcode, copyShortcode, [
      "Settling accepted sources unexpectedly changed another live Purchase.",
    ]);
  }

  const [
    paidExpensesAfter,
    copyExpensesAfter,
    allocationsAfter,
    lineOwnersAfterRes,
  ] = await Promise.all([
    q
      .select({
        id: expense.id,
        cost: expense.cost,
        productId: expense.productId,
      })
      .from(expense)
      .where(and(eq(expense.purchaseId, paidId), notDeleted(expense)))
      .orderBy(asc(expense.id)),
    q
      .select({ id: expense.id })
      .from(expense)
      .where(and(eq(expense.purchaseId, copyId), notDeleted(expense)))
      .limit(1),
    q
      .select({
        id: financialTransactionAllocation.id,
        transactionId: financialTransactionAllocation.transactionId,
        purchaseId: financialTransactionAllocation.purchaseId,
        amountMinor: financialTransactionAllocation.amountMinor,
        confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.purchaseId, [paidId, copyId]),
          notDeleted(financialTransactionAllocation),
        ),
      )
      .orderBy(asc(financialTransactionAllocation.id)),
    sourceIds.length > 0
      ? q.execute<{
          sourceOrderId: string;
          lineIndex: number;
          purchaseId: string | null;
          expenseId: string | null;
        }>(sql`
          SELECT "sourceOrderId", "lineIndex", "purchaseId", "expenseId"
          FROM ${acceptedOrderLinesSql} lines
          WHERE lines."sourceOrderId" = ANY(${textArrayParam(sourceIds)}::uuid[])
        `)
      : { rows: [] },
  ]);

  if (copyExpensesAfter.length > 0) {
    throw shopRestatementRefusal(paidShortcode, copyShortcode, [
      "The Shop copy still holds live Expenses after folding.",
    ]);
  }

  const expectedSorted = [...plan.expectedSurvivingLines].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  const actualSum = paidExpensesAfter.reduce(
    (sum, row) => sum + (row.cost ?? 0n),
    0n,
  );
  if (
    actualSum !== plan.totalMinor ||
    paidExpensesAfter.length !== expectedSorted.length ||
    paidExpensesAfter.some(
      (row, idx) =>
        row.id !== expectedSorted[idx]!.id ||
        row.cost !== expectedSorted[idx]!.cost ||
        row.productId !== expectedSorted[idx]!.productId,
    )
  ) {
    throw shopRestatementRefusal(paidShortcode, copyShortcode, [
      "Post-merge Expense lines or total did not preserve the paid Purchase spending.",
    ]);
  }

  if (!isEqual(allocationsAfter, allocationsBefore)) {
    throw shopRestatementRefusal(paidShortcode, copyShortcode, [
      "Settlement allocations changed during Shop copy restatement merge.",
    ]);
  }

  const paidExpenseAfterById = new Map(
    paidExpensesAfter.map((row) => [row.id, row]),
  );
  for (const expectedLine of expectedAcceptedLines) {
    const actual = lineOwnersAfterRes.rows.find(
      (row) =>
        row.sourceOrderId === expectedLine.sourceOrderId &&
        row.lineIndex === expectedLine.lineIndex,
    );
    if (!actual || actual.purchaseId !== paidId) {
      throw shopRestatementRefusal(paidShortcode, copyShortcode, [
        "An accepted receipt line did not stay bound to the surviving paid Purchase.",
      ]);
    }
    if (actual.expenseId !== expectedLine.expectedExpenseId) {
      throw shopRestatementRefusal(paidShortcode, copyShortcode, [
        "An accepted receipt line did not resolve to its planned owner Expense.",
      ]);
    }
    if (expectedLine.expectedExpenseId !== null) {
      const ownerExpense = paidExpenseAfterById.get(
        expectedLine.expectedExpenseId,
      );
      if (
        !ownerExpense ||
        ownerExpense.productId !== expectedLine.expectedProductId
      ) {
        throw shopRestatementRefusal(paidShortcode, copyShortcode, [
          "An accepted receipt line's owner Expense or Product drifted during settlement.",
        ]);
      }
    }
  }
}

/**
 * Execute the specialized Shop copy restatement merge INSIDE `mergePurchases`'s
 * transaction. Always survives `paidId`, folds `copyId` into it,
 * settles accepted receipts on both sides, asserts money/ownership invariants,
 * and records a dependency-tested undo receipt.
 */
export async function executeShopRestatementMerge(
  tx: DrizzleTransaction,
  input: {
    paidId: PurchaseId;
    copyId: PurchaseId;
    actor: ActorContext;
    observationId?: string;
  },
): Promise<PurchaseShortcode> {
  const database = databaseForTransaction(tx);
  const q = repositoryQueries(database);
  const { paidId, copyId, actor, observationId } = input;

  const pairRows = await q
    .select()
    .from(purchase)
    .where(and(inArray(purchase.id, [paidId, copyId]), notDeleted(purchase)))
    .orderBy(asc(purchase.id));
  const paidRow = pairRows.find((row) => row.id === paidId);
  const copyRow = pairRows.find((row) => row.id === copyId);
  if (!paidRow || !copyRow) {
    throw new Error(
      "Both Purchases must remain live during Shop copy restatement.",
    );
  }

  const paidCode = paidRow.shortcode;
  const copyCode = copyRow.shortcode;

  try {
    // 1. Lock and verify ShopOrder on copy.
    const copyShopOrders = await q
      .select()
      .from(shopOrder)
      .where(and(eq(shopOrder.linkedPurchaseId, copyId), notDeleted(shopOrder)))
      .orderBy(asc(shopOrder.id))
      .for("update");
    // Shop can also track the same parcel as its own shipment order. Those
    // carry no money, so they move with the copy.
    const [so, ...otherShopifyOrders] = copyShopOrders.filter(
      (row) => row.source === "shopify",
    );
    if (!so || otherShopifyOrders.length > 0) {
      throw shopRestatementRefusal(paidCode, copyCode, [
        "The Shop copy must be linked from exactly one live Shopify ShopOrder.",
      ]);
    }
    const checksum = so.financialChecksum;
    if (!checksum) {
      throw shopRestatementRefusal(paidCode, copyCode, [
        "The Shop order has no financial checksum.",
      ]);
    }
    if (
      await hasHeldShopFinancialReview(
        q,
        so.ledgerPartyId,
        so.shopOrderId,
        [paidId, copyId],
        checksum,
      )
    ) {
      throw shopRestatementRefusal(paidCode, copyCode, [
        "The Shop order has an active financial review hold.",
      ]);
    }
    const acceptance = await verifyShopOrderAcceptance(q, so, {
      id: copyId,
      shortcode: copyCode,
    });
    if (!acceptance.ok) {
      throw shopRestatementRefusal(paidCode, copyCode, [acceptance.reason]);
    }

    // 2. Read bookings and extra guards, then run pure planner.
    const bookings = await readPurchaseBookings(tx, [paidId, copyId]);
    const paidBooking = bookings.get(paidId);
    const copyBooking = bookings.get(copyId);
    if (!paidBooking || !copyBooking) {
      throw new Error("Both Purchase bookings must be readable.");
    }

    const allLineIds = [
      ...paidBooking.lines.map((line) => line.id),
      ...copyBooking.lines.map((line) => line.id),
    ];
    const extras = await loadShopCopyExtras(
      q,
      paidRow,
      copyRow,
      allLineIds,
      so.total,
    );

    const plan = planShopRestatement(paidBooking, copyBooking, extras);
    if (!plan.ok) {
      throw shopRestatementRefusal(paidCode, copyCode, plan.reasons);
    }

    // 3. Check ImportSourceProduct, ShipmentItem, and EntityExternalId constraints.
    const [retiredSourceProducts, retiredShipmentItems, liveExternalIds] =
      await Promise.all([
        plan.retiredExpenseIds.length > 0
          ? q
              .select({ id: importSourceProduct.id })
              .from(importSourceProduct)
              .where(
                inArray(importSourceProduct.expenseId, plan.retiredExpenseIds),
              )
              .limit(1)
          : [],
        plan.retiredExpenseIds.length > 0
          ? q
              .select({
                id: shipmentItem.id,
                shipmentId: shipmentItem.shipmentId,
                productId: shipmentItem.productId,
                expenseId: shipmentItem.expenseId,
                shipmentPurchaseId: shipment.purchaseId,
                shipmentDeletedAt: shipment.deletedAt,
              })
              .from(shipmentItem)
              .innerJoin(shipment, eq(shipment.id, shipmentItem.shipmentId))
              .where(inArray(shipmentItem.expenseId, plan.retiredExpenseIds))
              .orderBy(asc(shipmentItem.id))
          : [],
        q
          .select()
          .from(entityExternalId)
          .where(
            and(
              eq(entityExternalId.entityKind, "purchase"),
              inArray(entityExternalId.entityId, [paidId, copyId]),
              notDeleted(entityExternalId),
            ),
          )
          .orderBy(asc(entityExternalId.id)),
      ]);

    if (retiredSourceProducts.length > 0) {
      throw shopRestatementRefusal(paidCode, copyCode, [
        "A retired Expense has a legacy ImportSourceProduct binding that requires review.",
      ]);
    }

    const shipmentItemMoves: Array<{
      id: string;
      shipmentId: ShipmentId;
      fromExpenseId: ExpenseId;
      toExpenseId: ExpenseId;
    }> = [];
    if (retiredShipmentItems.length > 0) {
      if (plan.mode === "split") {
        throw shopRestatementRefusal(paidCode, copyCode, [
          "The retired paid Expense is linked to a ShipmentItem and cannot be split automatically.",
        ]);
      }
      const pairByCopyId = new Map(
        plan.pairs.map((pair) => [pair.copy.id, pair]),
      );
      for (const item of retiredShipmentItems) {
        const fromId = item.expenseId;
        const pair = fromId ? pairByCopyId.get(fromId) : undefined;
        const survivingProductId =
          pair?.carry.values.productId ?? pair?.paid.productId ?? null;
        if (
          !fromId ||
          !pair ||
          item.shipmentDeletedAt !== null ||
          (item.shipmentPurchaseId !== paidId &&
            item.shipmentPurchaseId !== copyId) ||
          survivingProductId === null ||
          survivingProductId !== item.productId
        ) {
          throw shopRestatementRefusal(paidCode, copyCode, [
            "A ShipmentItem on a retired Shop line does not match the paired Expense Product.",
          ]);
        }
        shipmentItemMoves.push({
          id: item.id,
          shipmentId: item.shipmentId,
          fromExpenseId: fromId,
          toExpenseId: pair.paid.id,
        });
      }
    }

    const paidPrimaryExternalKeys = new Set(
      liveExternalIds
        .filter((row) => row.entityId === paidId && row.isPrimary)
        .map((row) => `${row.source}\0${row.kind}`),
    );
    for (const row of liveExternalIds) {
      if (
        row.entityId === copyId &&
        row.isPrimary &&
        paidPrimaryExternalKeys.has(`${row.source}\0${row.kind}`)
      ) {
        throw shopRestatementRefusal(paidCode, copyCode, [
          `Both Purchases hold a primary ${row.source}/${row.kind} external identifier.`,
        ]);
      }
    }

    // 4. Plan accepted receipt rebinding decisions across both sides.
    const {
      sources,
      allSourceSubjects,
      sourceDecisions,
      expectedAcceptedLines,
    } = await planAcceptedSourceRebinding(database, q, {
      paidId,
      copyId,
      paidShortcode: paidCode,
      copyShortcode: copyCode,
      plan,
      actor,
      observationId,
    });
    const sourceIds = sources.map((source) => source.id);
    const actorInfo = decisionActor(actor);

    // 5. Capture complete before-state and beforeDigest before mutating.
    const [
      allExpensesBefore,
      copyShipmentsBefore,
      copyPaymentEvidenceBefore,
      copyImportOrdersBefore,
      emailLinksBefore,
      redirectsBefore,
      allocationsBefore,
      openCopyCardsBefore,
      livePurchasesBeforeWithoutCopy,
      rawObservationsBefore,
    ] = await Promise.all([
      q
        .select()
        .from(expense)
        .where(inArray(expense.purchaseId, [paidId, copyId]))
        .orderBy(asc(expense.id)),
      q
        .select({ id: shipment.id })
        .from(shipment)
        .where(and(eq(shipment.purchaseId, copyId), notDeleted(shipment)))
        .orderBy(asc(shipment.id)),
      q
        .select({ id: purchasePaymentEvidence.id })
        .from(purchasePaymentEvidence)
        .where(eq(purchasePaymentEvidence.purchaseId, copyId))
        .orderBy(asc(purchasePaymentEvidence.id)),
      q
        .select({ id: importSourceOrder.id })
        .from(importSourceOrder)
        .where(eq(importSourceOrder.purchaseId, copyId))
        .orderBy(asc(importSourceOrder.id)),
      q
        .select({
          id: emailPurchaseLink.id,
          purchaseId: emailPurchaseLink.purchaseId,
        })
        .from(emailPurchaseLink)
        .where(inArray(emailPurchaseLink.purchaseId, [paidId, copyId]))
        .orderBy(asc(emailPurchaseLink.id)),
      q
        .select({
          entityId: entityIdentity.id,
          priorMergedIntoId: entityIdentity.mergedIntoId,
        })
        .from(entityIdentity)
        .where(eq(entityIdentity.mergedIntoId, copyId))
        .orderBy(asc(entityIdentity.id)),
      q
        .select({
          id: financialTransactionAllocation.id,
          transactionId: financialTransactionAllocation.transactionId,
          purchaseId: financialTransactionAllocation.purchaseId,
          amountMinor: financialTransactionAllocation.amountMinor,
          confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
        })
        .from(financialTransactionAllocation)
        .where(
          and(
            inArray(financialTransactionAllocation.purchaseId, [
              paidId,
              copyId,
            ]),
            notDeleted(financialTransactionAllocation),
          ),
        )
        .orderBy(asc(financialTransactionAllocation.id)),
      q
        .select({ id: needsYouQuestion.id })
        .from(needsYouQuestion)
        .where(
          and(
            eq(needsYouQuestion.status, "open"),
            or(
              and(
                eq(needsYouQuestion.primaryEntity, "purchase"),
                eq(needsYouQuestion.primaryEntityId, copyId),
              ),
              and(
                eq(needsYouQuestion.secondaryEntity, "purchase"),
                eq(needsYouQuestion.secondaryEntityId, copyId),
              ),
            ),
          ),
        )
        .orderBy(asc(needsYouQuestion.id)),
      livePurchasesFingerprint(q, copyId),
      sourceIds.length > 0
        ? q
            .select({
              id: sourceOrderObservation.id,
              purchaseId: sourceOrderObservation.purchaseId,
              factKeys: sourceOrderObservation.factKeys,
            })
            .from(sourceOrderObservation)
            .where(inArray(sourceOrderObservation.id, sourceIds))
            .orderBy(asc(sourceOrderObservation.id))
        : [],
    ]);

    const movedExternalIdIds = liveExternalIds
      .filter((row) => row.entityId === copyId)
      .map((row) => row.id);
    const existingExternalIdSet = new Set(liveExternalIds.map((row) => row.id));
    const movedEmailLinkIds = emailLinksBefore
      .filter((row) => row.purchaseId === copyId)
      .map((row) => row.id);
    const existingEmailLinkSet = new Set(emailLinksBefore.map((row) => row.id));
    const dismissedCardIds = openCopyCardsBefore.map((row) => row.id);
    const decisionSubjects = uniq([
      `purchase:${paidId}`,
      `purchase:${copyId}`,
      ...allExpensesBefore.map((row) => `expense:${row.id}`),
      ...allSourceSubjects,
    ]).sort();

    const decisionsBefore = await readActiveScopeDecisions(
      q,
      decisionSubjects,
      paidId,
      copyId,
    );

    const digestScope: DigestScope = {
      paidId,
      copyId,
      shopOrderId: so.id,
      expenseIds: allExpensesBefore.map((row) => row.id),
      externalIdIds: liveExternalIds.map((row) => row.id),
      shipmentIds: uniq([
        ...copyShipmentsBefore.map((row) => row.id),
        ...shipmentItemMoves.map((move) => move.shipmentId),
      ]).sort(),
      emailLinkIds: emailLinksBefore.map((row) => row.id),
      paymentEvidenceIds: copyPaymentEvidenceBefore.map((row) => row.id),
      importOrderIds: copyImportOrdersBefore.map((row) => row.id),
      allocationIds: allocationsBefore.map((row) => row.id),
      redirectedEntityIds: redirectsBefore.map((row) => row.entityId),
      observationIds: sources.map((source) => source.id),
      dismissedCardIds,
      decisionSubjects,
    };

    const beforeDigest = await computeShopRestatementDigest(
      database,
      digestScope,
    );

    const affectedProductIds = uniq(
      allExpensesBefore.flatMap((row) =>
        row.productId ? [row.productId] : [],
      ),
    );
    const pricesBefore = await snapshotEffectivePrices(tx, affectedProductIds);

    // 6. Execute writes.
    const notes = mergeNotes(paidRow.notes, copyRow.notes);
    if (plan.mode === "pair") {
      if (plan.unmatchedRetiredCopyLines.length > 0) {
        await rejectPurchaseEventWhere(
          tx,
          "expense",
          inArray(
            expense.id,
            plan.unmatchedRetiredCopyLines.map((line) => line.id),
          ),
          actor,
        );
      }
      await foldChargeInto(tx, copyId, paidId, actor, {
        notes,
        lineCarries: plan.pairs.map((pair) => pair.carry),
        carriedDefaults: plan.carriedDefaults,
      });
      for (const move of shipmentItemMoves) {
        await q
          .update(shipmentItem)
          .set({ expenseId: move.toExpenseId })
          .where(eq(shipmentItem.id, move.id));
      }
    } else {
      await foldChargeInto(tx, copyId, paidId, actor, {
        notes,
        lineCarries: plan.carries,
        carriedDefaults: plan.carriedDefaults,
      });
    }

    await appendDecisionsDeterministically(q, sourceDecisions);

    await dismissNeedsYouForRecord(database, "purchase", copyId, {
      includeAlerts: true,
      includeMissingFacts: true,
    });

    await validateProductPolicy(tx, { purchaseId: paidId });
    await validateLiveEffectiveTrades(tx, {
      kind: "purchase",
      ids: [paidId],
    });

    const paidShipmentsAfter = await q
      .select({ id: shipment.id })
      .from(shipment)
      .where(and(eq(shipment.purchaseId, paidId), notDeleted(shipment)));
    const parcelProblems = await parcelItemProblems(
      database,
      paidShipmentsAfter.map((row) => row.id),
    );
    if (parcelProblems.size > 0) {
      throw shopRestatementRefusal(paidCode, copyCode, [
        ...parcelProblems.values(),
      ]);
    }

    await settleFoldSources(database, sources, actor, paidId);

    // 7. Post-settle invariants (money, allocations, live purchases, accepted lines).
    await assertPostSettleInvariants(q, {
      paidId,
      copyId,
      paidShortcode: paidCode,
      copyShortcode: copyCode,
      plan,
      sourceIds,
      expectedAcceptedLines,
      allocationsBefore,
      livePurchasesBeforeWithoutCopy,
    });

    // 8. Record ShopOrder acceptedBooking audit entry when not already covered by
    // an active intakeShopOrder.
    if (acceptance.shouldWriteAcceptedBooking) {
      await logAuditEntry(tx, actor, {
        entityKind: "shopOrder",
        entityId: so.id,
        action: "update",
        changes: {
          acceptedBooking: {
            from: null,
            to: { purchaseId: paidId, checksum },
          },
        },
      });
    }

    // 9. Detect any newly created aliases or email links from settleFoldSources.
    const [externalIdsAfter, emailLinksAfter] = await Promise.all([
      q
        .select({ id: entityExternalId.id })
        .from(entityExternalId)
        .where(
          and(
            eq(entityExternalId.entityKind, "purchase"),
            inArray(entityExternalId.entityId, [paidId, copyId]),
            notDeleted(entityExternalId),
          ),
        ),
      q
        .select({ id: emailPurchaseLink.id })
        .from(emailPurchaseLink)
        .where(inArray(emailPurchaseLink.purchaseId, [paidId, copyId])),
    ]);
    const createdExternalIdIds = externalIdsAfter
      .map((row) => row.id)
      .filter((id) => !existingExternalIdSet.has(id));
    const createdEmailLinkIds = emailLinksAfter
      .map((row) => row.id)
      .filter((id) => !existingEmailLinkSet.has(id));

    // 10. Register live duplicate fold receipt marker & digest after.
    const reconcileId = randomUUID();
    await appendDecisionsDeterministically(q, [
      {
        channel: "assignment",
        subject: `purchase:${paidId}`,
        slot: `${DUPLICATE_FOLD_FIELD}:${reconcileId}`,
        field: DUPLICATE_FOLD_FIELD,
        kind: "set",
        value: {
          reconcileId,
          shopRestatement: true,
          copyPurchaseId: copyId,
        },
        other: null,
        actorKind: actorInfo.actorKind,
        actorId: actorInfo.actorId,
      },
    ]);

    const afterDigest = await computeShopRestatementDigest(
      database,
      digestScope,
    );

    const receipt: ShopCopyFoldReceipt = {
      reconcileId,
      mode: plan.mode,
      paidPurchaseId: paidId,
      paidShortcode: paidRow.shortcode,
      copyPurchaseId: copyId,
      copyShortcode: copyRow.shortcode,
      shopOrderId: so.id,
      shopOrderChecksum: checksum,
      movedShopOrderIds: copyShopOrders.map((row) => row.id),
      paidBefore: serializePurchaseRow(paidRow),
      copyBefore: serializePurchaseRow(copyRow),
      expensesBefore: allExpensesBefore.map(serializeExpenseRow),
      retiredExpenseIds: plan.retiredExpenseIds,
      movedExternalIdIds,
      createdExternalIdIds,
      movedShipmentIds: copyShipmentsBefore.map((row) => row.id),
      shipmentItemMoves,
      movedPaymentEvidenceIds: copyPaymentEvidenceBefore.map((row) => row.id),
      movedImportOrderIds: copyImportOrdersBefore.map((row) => row.id),
      movedEmailLinkIds,
      createdEmailLinkIds,
      redirects: redirectsBefore.flatMap((row) =>
        row.priorMergedIntoId
          ? [
              {
                entityId: row.entityId,
                priorMergedIntoId: row.priorMergedIntoId,
              },
            ]
          : [],
      ),
      observationsBefore: rawObservationsBefore.map((source) => ({
        id: source.id,
        purchaseId: source.purchaseId,
        factKeys: [...source.factKeys],
      })),
      dismissedCardIds,
      decisionsBefore,
      digestScope,
      beforeDigest,
      afterDigest,
    };

    await logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: paidId,
      action: "update",
      changes: {
        mergedFrom: { from: null, to: [copyId] },
        shopCopyFold: { from: null, to: receipt },
      },
    });

    await syncChangedEffectivePrices(tx, pricesBefore);
    await refreshPurchaseReadSnapshots(tx, [paidId, copyId]);

    return parseShortcodeFor("purchase", copyRow.shortcode);
  } catch (error) {
    // Normalize expected refusals of this path into the reviewable
    // CONSTRAINT_VIOLATION prefix so sweep/import treat them uniformly.
    const appError = appErrorFromUnknown(error);
    if (
      appError &&
      isExpectedAppError(appError) &&
      !(
        appError.reason === "CONSTRAINT_VIOLATION" &&
        appError.message.startsWith(
          "Purchase bookings require review before merging:\n",
        )
      )
    ) {
      throw shopRestatementRefusal(paidCode, copyCode, [appError.message]);
    }
    throw error;
  }
}

/**
 * Dependency-tested undo for a Shop copy restatement merge. Returns `null` when
 * `reconcileId` does not belong to a Shop copy fold (so `undoDuplicateFold` can
 * fall through to grouped duplicate-settlement undo).
 */
export async function undoShopCopyFold(
  db: Database,
  actor: ActorContext,
  input: { orderPurchaseId: PurchaseId; reconcileId: string },
): Promise<{
  restoredBankPurchaseIds: string[];
  replayed: boolean;
} | null> {
  return withMoneyLock(db, (lockDb) =>
    withTransaction(lockDb, async (tx) => {
      const database = databaseForTransaction(tx);
      const q = repositoryQueries(database);
      const { orderPurchaseId: paidId, reconcileId } = input;

      const [entry] = await q
        .select({ changes: auditLog.changes })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityKind, "purchase"),
            eq(auditLog.entityId, paidId),
            sql`(${auditLog.changes}->'shopCopyFold'->'to'->>'reconcileId' = ${reconcileId}
              OR ${auditLog.changes}->'undoShopCopyFold'->'to'->>'reconcileId' = ${reconcileId})`,
          ),
        )
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(1);

      if (!entry) return null;

      const undone = shopCopyFoldUndoneSchema.safeParse(
        entry.changes?.undoShopCopyFold?.to,
      );
      if (undone.success) {
        return {
          restoredBankPurchaseIds: [undone.data.copyShortcode],
          replayed: true,
        };
      }

      const parsedReceipt = shopCopyFoldReceiptSchema.safeParse(
        entry.changes?.shopCopyFold?.to,
      );
      if (!parsedReceipt.success) return null;
      const receipt = parsedReceipt.data;
      const copyId = parseEntityId("purchase", receipt.copyPurchaseId);
      const shopOrderId = parseEntityId("shopOrder", receipt.shopOrderId);
      const movedShopOrderIds = receipt.movedShopOrderIds.map((id) =>
        parseEntityId("shopOrder", id),
      );

      // Lock both Purchases and the ShopOrders before verifying the digest.
      await q
        .select({ id: purchase.id })
        .from(purchase)
        .where(inArray(purchase.id, [paidId, copyId]))
        .orderBy(asc(purchase.id))
        .for("update");
      await q
        .select({ id: shopOrder.id })
        .from(shopOrder)
        .where(inArray(shopOrder.id, movedShopOrderIds))
        .orderBy(asc(shopOrder.id))
        .for("update");

      const currentDigest = await computeShopRestatementDigest(
        database,
        receipt.digestScope,
      );
      if (currentDigest !== receipt.afterDigest) {
        throw createAppError(
          "RECORD_WORK_STALE",
          "This Shop merge cannot be undone because the order, its items, or linked evidence changed afterward.",
        );
      }

      const allExpenseIds = receipt.expensesBefore.map((row) =>
        parseEntityId("expense", row.id),
      );
      const affectedProductIds = uniq(
        receipt.expensesBefore.flatMap((row) =>
          row.productId ? [parseEntityId("product", row.productId)] : [],
        ),
      );
      const pricesBefore = await snapshotEffectivePrices(
        tx,
        affectedProductIds,
      );

      const now = new Date();
      // 1. Restore copy Purchase, retired Expenses, Entity identities, redirects,
      // and SearchDocuments.
      await restoreFoldedPurchases(database, {
        purchaseIds: [copyId],
        redirects: receipt.redirects,
        expenseIds: receipt.retiredExpenseIds.map((id) =>
          parseEntityId("expense", id),
        ),
        now,
      });

      // 2. Restore both Purchase headers through guarded order-identity writer.
      const toPurchasePatch = (saved: SavedPurchaseRow) => ({
        vendorId: parseEntityId("vendor", saved.vendorId),
        vendorAccountId: saved.vendorAccountId
          ? parseEntityId("vendorAccount", saved.vendorAccountId)
          : null,
        purchaserOverrideId: saved.purchaserOverrideId
          ? parseEntityId("ledgerParty", saved.purchaserOverrideId)
          : null,
        defaultProjectId: saved.defaultProjectId
          ? parseEntityId("project", saved.defaultProjectId)
          : null,
        defaultOutingId: saved.defaultOutingId
          ? parseEntityId("outing", saved.defaultOutingId)
          : null,
        defaultTrade: saved.defaultTrade as Trade | null,
        spendingCategoryId: saved.spendingCategoryId
          ? parseEntityId("spendingCategory", saved.spendingCategoryId)
          : null,
        spendingCategoryOrigin: saved.spendingCategoryOrigin,
        itemizationExpectation: saved.itemizationExpectation,
        orderId: saved.orderId,
        statedTotal:
          saved.statedTotalMinor === null
            ? null
            : BigInt(saved.statedTotalMinor),
        displayLabel: saved.displayLabel,
        notes: saved.notes,
        date: saved.date,
        sourceCurrency: saved.sourceCurrency,
        sourceStatedTotalMinor: saved.sourceStatedTotalMinor,
        fxStatus: saved.fxStatus,
        fxRate: saved.fxRate,
        fxRateDate: saved.fxRateDate,
        pointsAccountId: saved.pointsAccountId
          ? parseEntityId("financialAccount", saved.pointsAccountId)
          : null,
        pointsUsed: saved.pointsUsed,
        lifecycleDisposition: saved.lifecycleDisposition,
        updatedAt: now,
      });
      await updatePurchaseRowWithOrderIdentity(
        tx,
        paidId,
        toPurchasePatch(receipt.paidBefore),
      );
      await updatePurchaseRowWithOrderIdentity(tx, copyId, {
        ...toPurchasePatch(receipt.copyBefore),
        deletedAt: null,
      });

      // 3. Restore every Expense row on the pair.
      for (const saved of receipt.expensesBefore) {
        const expId = parseEntityId("expense", saved.id);
        await q
          .update(expense)
          .set({
            purchaseId: saved.purchaseId
              ? parseEntityId("purchase", saved.purchaseId)
              : null,
            name: saved.name,
            cost: saved.costMinor === null ? null : BigInt(saved.costMinor),
            date: saved.date,
            costType: saved.costType as typeof expense.$inferInsert.costType,
            trade: saved.trade as Trade | null,
            lineKind: saved.lineKind as typeof expense.$inferInsert.lineKind,
            lineBasis: saved.lineBasis as typeof expense.$inferInsert.lineBasis,
            economicRole:
              saved.economicRole as typeof expense.$inferInsert.economicRole,
            future: saved.future,
            projectId: saved.projectId
              ? parseEntityId("project", saved.projectId)
              : null,
            outingId: saved.outingId
              ? parseEntityId("outing", saved.outingId)
              : null,
            spendingCategoryId: saved.spendingCategoryId
              ? parseEntityId("spendingCategory", saved.spendingCategoryId)
              : null,
            productId: saved.productId
              ? parseEntityId("product", saved.productId)
              : null,
            productQuantity: saved.productQuantity,
            productQuantityUnit: saved.productQuantityUnit,
            bookingTransactionCode: saved.bookingTransactionCode,
            notes: saved.notes,
            url: saved.url,
            deletedAt: saved.deleted ? now : null,
            updatedAt: now,
          })
          .where(eq(expense.id, expId));
      }

      // 4. Restore ShopOrder, Shipments, ShipmentItems, external IDs, payment
      // evidence, import orders, observations, email links, and dismissed cards.
      await q
        .update(shopOrder)
        .set({ linkedPurchaseId: copyId, updatedAt: now })
        .where(inArray(shopOrder.id, movedShopOrderIds));

      if (receipt.movedShipmentIds.length > 0) {
        await q
          .update(shipment)
          .set({ purchaseId: copyId, updatedAt: now })
          .where(
            inArray(
              shipment.id,
              receipt.movedShipmentIds.map((id) =>
                parseEntityId("shipment", id),
              ),
            ),
          );
      }

      for (const move of receipt.shipmentItemMoves) {
        await q
          .update(shipmentItem)
          .set({ expenseId: parseEntityId("expense", move.fromExpenseId) })
          .where(eq(shipmentItem.id, move.id));
      }

      if (receipt.movedExternalIdIds.length > 0) {
        await q
          .update(entityExternalId)
          .set({ entityId: copyId, updatedAt: now })
          .where(inArray(entityExternalId.id, receipt.movedExternalIdIds));
      }
      if (receipt.createdExternalIdIds.length > 0) {
        await q
          .update(entityExternalId)
          .set({ deletedAt: now, updatedAt: now })
          .where(inArray(entityExternalId.id, receipt.createdExternalIdIds));
      }

      if (receipt.movedPaymentEvidenceIds.length > 0) {
        await q
          .update(purchasePaymentEvidence)
          .set({ purchaseId: copyId, updatedAt: now })
          .where(
            inArray(
              purchasePaymentEvidence.id,
              receipt.movedPaymentEvidenceIds,
            ),
          );
      }

      if (receipt.movedImportOrderIds.length > 0) {
        await q
          .update(importSourceOrder)
          .set({ purchaseId: copyId, updatedAt: now })
          .where(inArray(importSourceOrder.id, receipt.movedImportOrderIds));
      }

      for (const obs of receipt.observationsBefore) {
        await q
          .update(sourceOrderObservation)
          .set({
            purchaseId: obs.purchaseId
              ? parseEntityId("purchase", obs.purchaseId)
              : null,
            factKeys: obs.factKeys,
          })
          .where(eq(sourceOrderObservation.id, obs.id));
      }

      if (receipt.movedEmailLinkIds.length > 0) {
        await q
          .update(emailPurchaseLink)
          .set({ purchaseId: copyId, updatedAt: now })
          .where(inArray(emailPurchaseLink.id, receipt.movedEmailLinkIds));
      }
      if (receipt.createdEmailLinkIds.length > 0) {
        await q
          .delete(emailPurchaseLink)
          .where(inArray(emailPurchaseLink.id, receipt.createdEmailLinkIds));
      }

      if (receipt.dismissedCardIds.length > 0) {
        await q
          .update(needsYouQuestion)
          .set({ status: "open", updatedAt: now })
          .where(inArray(needsYouQuestion.id, receipt.dismissedCardIds));
      }

      // 5. Append restoring decisions + mark pair distinct.
      const activeNow = await readActiveScopeDecisions(
        q,
        receipt.digestScope.decisionSubjects,
        paidId,
        copyId,
      );
      const beforeByKey = new Map(
        receipt.decisionsBefore.map((row) => [
          `${row.subject}\0${row.channel}\0${row.slot}`,
          row,
        ]),
      );
      const nowByKey = new Map(
        activeNow.map((row) => [
          `${row.subject}\0${row.channel}\0${row.slot}`,
          row,
        ]),
      );
      const [distinctSubject, distinctOther] = [
        `purchase:${paidId}`,
        `purchase:${copyId}`,
      ].sort() as [string, string];
      const distinctKey = `${distinctSubject}\0identity\0${distinctOther}`;

      const actorInfo = decisionActor(actor);
      const restoreDecisions: DecisionInsertSpec[] = [];
      const touchedEmailIds = new Set<string>();

      for (const [key, cur] of nowByKey) {
        if (key === distinctKey) continue;
        const prev = beforeByKey.get(key);
        if (!prev) {
          restoreDecisions.push({
            channel: cur.channel,
            subject: cur.subject,
            slot: cur.slot,
            field: cur.field,
            kind: "release",
            value: null,
            other: cur.other,
            actorKind: actorInfo.actorKind,
            actorId: actorInfo.actorId,
          });
          if (cur.subject.startsWith("email:")) {
            touchedEmailIds.add(cur.subject.slice("email:".length));
          }
        } else if (
          prev.kind !== cur.kind ||
          prev.field !== cur.field ||
          prev.other !== cur.other ||
          prev.actorKind !== cur.actorKind ||
          !isEqual(prev.value, cur.value)
        ) {
          restoreDecisions.push({
            channel: prev.channel,
            subject: prev.subject,
            slot: prev.slot,
            field: prev.field,
            kind: prev.kind,
            value: prev.value,
            other: prev.other,
            actorKind: prev.actorKind,
            actorId: prev.actorId,
          });
          if (prev.subject.startsWith("email:")) {
            touchedEmailIds.add(prev.subject.slice("email:".length));
          }
        }
      }

      for (const [key, prev] of beforeByKey) {
        if (key === distinctKey || nowByKey.has(key)) continue;
        restoreDecisions.push({
          channel: prev.channel,
          subject: prev.subject,
          slot: prev.slot,
          field: prev.field,
          kind: prev.kind,
          value: prev.value,
          other: prev.other,
          actorKind: prev.actorKind,
          actorId: prev.actorId,
        });
      }

      restoreDecisions.push({
        channel: "identity",
        subject: distinctSubject,
        slot: distinctOther,
        field: distinctOther,
        kind: "distinct",
        value: null,
        other: distinctOther,
        actorKind: actorInfo.actorKind,
        actorId: actorInfo.actorId,
      });

      await appendDecisionsDeterministically(q, restoreDecisions);

      for (const emailId of touchedEmailIds) {
        await reconcileEmail(database, parseEntityId("email", emailId));
      }

      // 6. Log acceptedBooking back to the copy on ShopOrder.
      await logAuditEntry(tx, actor, {
        entityKind: "shopOrder",
        entityId: shopOrderId,
        action: "update",
        changes: {
          acceptedBooking: {
            from: null,
            to: {
              purchaseId: copyId,
              checksum: receipt.shopOrderChecksum,
            },
          },
        },
      });

      // 7. Recompute digest and assert exact restoration (rolling back on drift).
      const restoredDigest = await computeShopRestatementDigest(
        database,
        receipt.digestScope,
        { ignoreDistinctPair: [paidId, copyId] },
      );
      if (restoredDigest !== receipt.beforeDigest) {
        throw new Error(
          "Shop copy merge undo did not match the pre-merge state and was rolled back.",
        );
      }

      // 8. Refresh inheritance validation, predictions, effective prices, snapshots.
      await validateLiveInheritedPolicies(tx, {
        kind: "purchase",
        ids: [paidId, copyId],
      });
      await refreshPaidPurchases(tx, [paidId, copyId]);
      await enqueueSpendingPredictions(tx, "purchase", {
        id: paidId,
        vendorId: parseEntityId("vendor", receipt.paidBefore.vendorId),
      });
      await enqueueSpendingPredictions(tx, "purchase", {
        id: copyId,
        vendorId: parseEntityId("vendor", receipt.copyBefore.vendorId),
      });
      await refreshPriorExpenseMatches(tx, allExpenseIds);
      await touchUpdatedAt(tx, purchase, [paidId, copyId]);
      await touchUpdatedAt(tx, product, affectedProductIds);
      await syncChangedEffectivePrices(tx, pricesBefore);
      await refreshPurchaseReadSnapshots(tx, [paidId, copyId]);

      await logAuditEntry(tx, actor, {
        entityKind: "purchase",
        entityId: paidId,
        action: "update",
        changes: {
          undoShopCopyFold: {
            from: null,
            to: {
              reconcileId: receipt.reconcileId,
              copyPurchaseId: receipt.copyPurchaseId,
              copyShortcode: receipt.copyShortcode,
            },
          },
        },
      });

      return {
        restoredBankPurchaseIds: [receipt.copyShortcode],
        replayed: false,
      };
    }),
  );
}
