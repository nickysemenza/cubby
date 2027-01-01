import type { ActorContext } from "@cubby/schemas/context";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import {
  parseEntityId,
  type ExpenseId,
  type FinancialTransactionId,
  type PurchaseId,
  type ShipmentId,
} from "@cubby/schemas/identifiers";
import { fxStatusSchema } from "@cubby/schemas/money";
import { tradeSchema } from "@cubby/schemas/task-fields";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  like,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import { expenseReceiptRow } from "~/domains/expense/server/repo/helpers";
import {
  applyAllocationChanges,
  assertAllocationSetValid,
  readAllocations,
  restoreSettlementAllocations,
} from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import { collectForeignPurchaseFxSnaps } from "~/domains/fx/server/repo/fx-snap";
import { purchaseDigestRow } from "~/domains/purchase/server/policy/purchase-points";
import { restorePurchasesWithOrderIdentity } from "~/domains/purchase/server/repo/purchase-order-identity";
import { refreshPurchaseReadSnapshots } from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { parcelItemProblems } from "~/domains/shipment/server/repo/item-integrity";
import { lockShipmentWrites } from "~/domains/shipment/server/repo/shipment-identity-writer";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  boundTransaction,
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { columnArrayParam, textArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { entityIdentity } from "~/server/db/retained-tables";
import {
  auditLog,
  emailPurchaseLink,
  entityAttachment,
  expense,
  expenseAttribution,
  financialTransaction,
  financialTransactionAllocation,
  needsYouQuestion,
  purchase,
  searchDocument,
  shipment,
  shipmentItem,
} from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import { needsYouQuestionStatus } from "~/server/db/tables/needs-you";
import {
  readWriteReceiptHeader,
  type UndoWriteReceiptResult,
  WriteReceiptUndoConflictError,
} from "~/server/db/write-recorder";
import {
  writeReceipt,
  writeReceiptEntry,
} from "~/server/db/write-recorder-schema";
import {
  repointEntityMergeRedirects,
  restoreEntityIdentities,
} from "~/server/entity-kernel/repo/entity-identity-writer";
import { AppError, createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { undoMergeWriteReceipt } from "~/server/generic/merge/repo/write-recorder-invariants";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import { decisionActor, DUPLICATE_FOLD_FIELD } from "./itemization-undo";

export const GROUPED_DUPLICATE_SECTION = "grouped-duplicate-settlement";
export const GROUPED_DUPLICATE_RECONCILE_SLOT_PREFIX = `${DUPLICATE_FOLD_FIELD}:`;
export const GROUPED_DUPLICATE_DEDUPE_PREFIX = "settlement:order-duplicates:";

export function openGroupedReviewForOrder(orderPurchaseId: string) {
  const legacyKey = `${GROUPED_DUPLICATE_DEDUPE_PREFIX}${orderPurchaseId}`;
  return and(
    eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
    or(
      eq(needsYouQuestion.dedupeKey, legacyKey),
      like(needsYouQuestion.dedupeKey, `${legacyKey}:%`),
    ),
  );
}

export async function dismissOpenGroupedDuplicateReviewsForOrder(
  tx: Database,
  orderPurchaseId: string,
  keepDedupeKey?: string,
): Promise<void> {
  await repositoryQueries(tx)
    .update(needsYouQuestion)
    .set({
      status: needsYouQuestionStatus.enum.dismissed,
      updatedAt: new Date(),
    })
    .where(
      and(
        openGroupedReviewForOrder(orderPurchaseId),
        keepDedupeKey
          ? ne(needsYouQuestion.dedupeKey, keepDedupeKey)
          : undefined,
      ),
    );
}

/** The program a fold receipt recorded for its survivor; undefined on an older receipt. */
export const restoredPointsAccountId = (id: string | null | undefined) =>
  id ? parseEntityId("financialAccount", id) : id === null ? null : undefined;

export const groupedReconcileUndoReceiptSchema = z.object({
  reconcileId: z.uuid(),
  mergeReceiptId: z.uuid().optional(),
  orderPurchaseId: z.uuid(),
  orderShortcode: z.string().min(1),
  afterDigest: z.hash("sha256"),
  orderBefore: z.object({
    vendorAccountId: z.string().nullable(),
    purchaserOverrideId: z.string().nullable(),
    defaultProjectId: z.string().nullable(),
    defaultTrade: tradeSchema.nullable(),
    spendingCategoryId: z.string().nullable(),
    spendingCategoryOrigin: z.enum(["legacy", "manual", "source"]),
    itemizationExpectation: z
      .enum(["required", "not_expected", "unknown"])
      .nullable(),
    statedTotalMinor: z.string().nullable(),
    displayLabel: z.string().nullable(),
    notes: z.string().nullable(),
    date: z.string().nullable(),
    sourceCurrency: z.string().nullable(),
    sourceStatedTotalMinor: z.number().int().nullable(),
    fxStatus: fxStatusSchema.nullable(),
    fxRate: z.number().nullable(),
    fxRateDate: z.string().nullable(),
    // Absent on receipts from before Purchases recorded points.
    pointsAccountId: z.string().nullable().optional(),
    pointsUsed: z.number().int().nullable().optional(),
  }),
  orderExpensesBefore: z
    .array(
      z.object({
        id: z.uuid(),
        costMinor: z.string().nullable(),
        retiredByFxSnap: z.boolean().optional(),
        attributionIds: z.array(z.string()).optional(),
      }),
    )
    .optional(),
  survivorExistingImageIds: z.array(z.string()),
  /** What the fold may write on the line that an empty order takes over. */
  joinedLineBefore: z
    .object({
      projectId: z
        .uuid()
        .transform((id) => parseEntityId("project", id))
        .nullable(),
      outingId: z
        .uuid()
        .transform((id) => parseEntityId("outing", id))
        .nullable(),
      trade: tradeSchema.nullable(),
    })
    .optional(),
  donors: z
    .array(
      z.object({
        lumpId: z.uuid(),
        lumpShortcode: z.string().min(1),
        expenseId: z.uuid(),
        expenseAttributionIds: z.array(z.uuid()).default([]),
        allocationId: z.uuid(),
        transactionId: z.uuid(),
        originalConfirmsMerchant: z.boolean(),
        nextConfirmsMerchant: z.boolean(),
        amountMinor: z.string(),
        attachmentIds: z.array(z.string()),
        attachmentImageIds: z.array(z.string()),
        emailLinkIds: z.array(z.string()),
        shipmentIds: z.array(z.uuid()).optional(),
        redirectedEntityIds: z.array(z.uuid()).default([]),
        identityDecisionId: z.uuid().optional(),
      }),
    )
    .min(1),
});

const groupedReconcileUndoneResultSchema = z.object({
  reconcileId: z.uuid(),
  orderPurchaseId: z.uuid(),
  orderShortcode: z.string().min(1),
  restoredBankPurchaseIds: z.array(z.string()),
  restoredAllocations: z.number().int().nonnegative(),
});

const groupedReconcileUndoneReceiptSchema = z.object({
  reconcileId: z.uuid(),
  undone: z.literal(true),
  result: groupedReconcileUndoneResultSchema,
});

type PreFoldSurvivorExpense = NonNullable<
  z.infer<typeof groupedReconcileUndoReceiptSchema>["orderExpensesBefore"]
>[number];

/**
 * Diff pre-fold survivor/order Expenses against post-FX-snap state so undo
 * receipts record ONLY expenses whose cost changed or that were retired by
 * the inline FX snap — never touching unaffected expenses or resurrecting
 * superseded attributions on live expenses.
 */
export async function captureFxAffectedSurvivorExpenses(
  q: ReturnType<typeof repositoryQueries>,
  preExpenses: readonly { id: ExpenseId; cost: bigint | null }[],
  preAttributions: readonly { id: string; expenseId: ExpenseId }[],
): Promise<PreFoldSurvivorExpense[]> {
  if (preExpenses.length === 0) return [];
  const ids = preExpenses.map((row) => row.id);
  const postRows = await q
    .select({
      id: expense.id,
      cost: expense.cost,
      deletedAt: expense.deletedAt,
    })
    .from(expense)
    .where(inArray(expense.id, ids));
  const postById = new Map(postRows.map((row) => [row.id, row]));
  const result: PreFoldSurvivorExpense[] = [];
  for (const pre of preExpenses) {
    const post = postById.get(pre.id);
    if (!post) continue;
    const retiredByFxSnap = post.deletedAt !== null;
    const costChanged = post.cost !== pre.cost;
    if (!retiredByFxSnap && !costChanged) continue;
    result.push({
      id: pre.id,
      costMinor: pre.cost === null ? null : pre.cost.toString(),
      ...(retiredByFxSnap
        ? {
            retiredByFxSnap: true,
            attributionIds: preAttributions
              .filter((attr) => attr.expenseId === pre.id)
              .map((attr) => attr.id),
          }
        : {}),
    });
  }
  return result;
}

/**
 * Restore pre-fold survivor/order Expenses after undoing a fold whose inline
 * FX snap re-priced foreign lines or retired redundant USD lump lines.
 * Only rows explicitly flagged `retiredByFxSnap` are un-retired (`Expense`,
 * `Entity`, `SearchDocument`, and `ExpenseAttribution`); non-retired expenses
 * only have their `cost` restored so post-fold attribution edits on live
 * expenses are never resurrected.
 */
export async function restorePreFoldSurvivorExpenses(
  tx: RepositoryQueryInput,
  priorExpenses: readonly PreFoldSurvivorExpense[],
  now: Date,
): Promise<void> {
  if (priorExpenses.length === 0) return;
  const q = repositoryQueries(tx);
  const retiredIds: ExpenseId[] = [];
  const retiredAttributionIds: string[] = [];
  for (const prior of priorExpenses) {
    const expenseId = parseEntityId("expense", prior.id);
    if (prior.retiredByFxSnap) {
      retiredIds.push(expenseId);
      if (prior.attributionIds?.length) {
        retiredAttributionIds.push(...prior.attributionIds);
      }
    }
    await q
      .update(expense)
      .set({
        cost: prior.costMinor === null ? null : BigInt(prior.costMinor),
        updatedAt: now,
        ...(prior.retiredByFxSnap ? { deletedAt: null } : {}),
      })
      .where(eq(expense.id, expenseId));
  }
  if (retiredIds.length > 0) {
    await restoreEntityIdentities(tx, retiredIds);
    await q
      .update(searchDocument)
      .set({ deletedAt: null })
      .where(
        and(
          eq(searchDocument.entityKind, "expense"),
          inArray(searchDocument.entityId, retiredIds),
        ),
      );
  }
  if (retiredAttributionIds.length > 0) {
    await q
      .update(expenseAttribution)
      .set({ deletedAt: null, updatedAt: now })
      .where(
        sql`${expenseAttribution.id} = ANY(${columnArrayParam(retiredAttributionIds)})`,
      );
  }
}

type GroupedReconcileReceipt = z.infer<
  typeof groupedReconcileUndoReceiptSchema
>;

function excludeUnrelatedSeparationDecisions(
  orderId: PurchaseId,
  relatedIds: readonly string[],
  foldReceiptSeq: number,
) {
  const {
    subject,
    slot,
    other,
    channel,
    decisionId,
    kind,
    at,
    field,
    value,
    proposalHash,
  } = decisionCurrentState;
  const orderSubject = `purchase:${orderId}`;
  const counterpart = sql`CASE WHEN ${subject} = ${orderSubject} THEN ${slot} ELSE ${subject} END`;
  const otherId = sql`split_part(${counterpart}, ':', 2)`;
  // Undo appends a distinct decision for each declared merge pair. An empty
  // sealed slot and a single row in its history identify that append. Keep any
  // pairs with prior or subsequent decisions in the dependency check.
  return sql`(
    ${kind} = ${decisionKind.enum.distinct}
    AND ${other} = ${slot}
    AND ${field} IS NULL AND ${value} IS NULL AND ${proposalHash} IS NULL
    AND (${subject} = ${orderSubject} OR ${slot} = ${orderSubject})
    AND ${counterpart} LIKE 'purchase:%'
    AND ${otherId} <> ALL(${textArrayParam(relatedIds)})
    AND EXISTS (
      SELECT 1 FROM ${writeReceipt}
      WHERE ${eq(writeReceipt.entityKind, "purchase")}
        AND (
          (${writeReceipt.survivorId} = ${orderId} AND ${writeReceipt.donorIds} ? ${otherId})
          OR (${writeReceipt.survivorId}::text = ${otherId} AND ${writeReceipt.donorIds} ? ${orderId}::text)
        )
        AND ${writeReceipt.seq} > ${foldReceiptSeq}
        AND ${writeReceipt.sealedAt} IS NOT NULL
        AND ${writeReceipt.undoneAt} <= ${at}
        AND ${writeReceipt.sealedDecisions} @> jsonb_build_array(jsonb_build_object(
          'subject', ${subject}, 'channel', ${channel}, 'slot', ${slot}, 'sealedWinnerId', NULL
        ))
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${decision}
      WHERE ${decision.subject} = ${subject}
        AND ${decision.channel} = ${channel}
        AND ${decision.slot} = ${slot}
        AND ${decision.id} <> ${decisionId}
    )
  ) IS NOT TRUE`;
}

export async function computeGroupedReconcileUndoDigest(
  tx: Database,
  ids: {
    orderId: PurchaseId;
    lumpIds: readonly PurchaseId[];
    expenseIds: readonly ExpenseId[];
    allocationIds: readonly string[];
    transactionIds: readonly FinancialTransactionId[];
    emailLinkIds: readonly string[];
    shipmentIds?: readonly ShipmentId[];
    redirectedEntityIds: readonly string[];
    shared?: { retiredSurvivorExpenseIds: readonly ExpenseId[] };
    foldReceiptSeq?: number;
    historicalSurvivor?: Pick<
      typeof purchase.$inferSelect,
      "displayLabel" | "updatedAt"
    >;
  },
): Promise<string> {
  const q = repositoryQueries(tx);
  const allPurchaseIds = [ids.orderId, ...ids.lumpIds];
  const shipmentIds = ids.shipmentIds ?? [];
  const allEntityIds = [
    ...new Set([
      ...allPurchaseIds,
      ...ids.expenseIds,
      ...ids.redirectedEntityIds,
      ...shipmentIds,
    ]),
  ];
  const identitySubjects = [
    `purchase:${ids.orderId}`,
    ...ids.lumpIds.map((id) => `purchase:${id}`),
    ...ids.transactionIds.map((id) => `financialTransaction:${id}`),
  ];
  const shipmentSubjects = shipmentIds.map((id) => `shipment:${id}`);
  const attributionExpenseIds = [
    ...ids.expenseIds,
    ...(ids.shared?.retiredSurvivorExpenseIds ?? []),
  ];
  const [
    purchaseRows,
    orderExpenses,
    donorExpenses,
    donorExpenseAttributions,
    orderAllocs,
    movedTransactions,
    orderAttachments,
    donorAttachments,
    emailLinks,
    entityRows,
    identityDecisions,
    movedShipments,
    movedShipmentItems,
    movedShipmentDecisions,
    returningExpenseDecisions,
  ] = await Promise.all([
    q
      .select()
      .from(purchase)
      .where(inArray(purchase.id, allPurchaseIds))
      .orderBy(asc(purchase.id)),
    q
      .select()
      .from(expense)
      .where(eq(expense.purchaseId, ids.orderId))
      .orderBy(asc(expense.id)),
    ids.expenseIds.length > 0
      ? q
          .select()
          .from(expense)
          .where(inArray(expense.id, [...ids.expenseIds]))
          .orderBy(asc(expense.id))
      : [],
    attributionExpenseIds.length > 0
      ? q
          .select()
          .from(expenseAttribution)
          .where(inArray(expenseAttribution.expenseId, attributionExpenseIds))
          .orderBy(asc(expenseAttribution.id))
      : [],
    q
      .select()
      .from(financialTransactionAllocation)
      .where(
        or(
          eq(financialTransactionAllocation.purchaseId, ids.orderId),
          ids.allocationIds.length > 0
            ? inArray(financialTransactionAllocation.id, [...ids.allocationIds])
            : sql`false`,
          ids.transactionIds.length > 0
            ? inArray(financialTransactionAllocation.transactionId, [
                ...ids.transactionIds,
              ])
            : sql`false`,
        ),
      )
      .orderBy(asc(financialTransactionAllocation.id)),
    ids.transactionIds.length > 0
      ? q
          .select({
            id: financialTransaction.id,
            status: financialTransaction.status,
            kind: financialTransaction.kind,
            amountMinor: financialTransaction.amount,
            accountId: financialTransaction.accountId,
            ledgerTransferId: financialTransaction.ledgerTransferId,
            deletedAt: financialTransaction.deletedAt,
            updatedAt: financialTransaction.updatedAt,
            ...(ids.shared && {
              transactionDate: financialTransaction.transactionDate,
              postedDate: financialTransaction.postedDate,
              merchant: financialTransaction.merchant,
              rawDescription: financialTransaction.rawDescription,
            }),
          })
          .from(financialTransaction)
          .where(inArray(financialTransaction.id, [...ids.transactionIds]))
          .orderBy(asc(financialTransaction.id))
      : [],
    q
      .select()
      .from(entityAttachment)
      .where(eq(entityAttachment.entityId, ids.orderId))
      .orderBy(asc(entityAttachment.id)),
    q
      .select()
      .from(entityAttachment)
      .where(inArray(entityAttachment.entityId, [...ids.lumpIds]))
      .orderBy(asc(entityAttachment.id)),
    ids.emailLinkIds.length > 0
      ? q
          .select()
          .from(emailPurchaseLink)
          .where(inArray(emailPurchaseLink.id, [...ids.emailLinkIds]))
          .orderBy(asc(emailPurchaseLink.id))
      : [],
    q
      .select({
        id: entityIdentity.id,
        deletedAt: entityIdentity.deletedAt,
        mergedIntoId: entityIdentity.mergedIntoId,
      })
      .from(entityIdentity)
      .where(inArray(entityIdentity.id, allEntityIds))
      .orderBy(asc(entityIdentity.id)),
    q
      .select({
        subject: decisionCurrentState.subject,
        slot: decisionCurrentState.slot,
        decisionId: decisionCurrentState.decisionId,
        field: decisionCurrentState.field,
        kind: decisionCurrentState.kind,
        other: decisionCurrentState.other,
        actorKind: decisionCurrentState.actorKind,
        actorId: decisionCurrentState.actorId,
        at: decisionCurrentState.at,
      })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "identity"),
          or(
            inArray(decisionCurrentState.subject, identitySubjects),
            inArray(decisionCurrentState.other, identitySubjects),
          ),
          ids.foldReceiptSeq === undefined
            ? undefined
            : excludeUnrelatedSeparationDecisions(
                ids.orderId,
                allEntityIds,
                ids.foldReceiptSeq,
              ),
        ),
      )
      .orderBy(
        asc(decisionCurrentState.subject),
        asc(decisionCurrentState.slot),
      ),
    shipmentIds.length > 0
      ? q
          .select({
            id: shipment.id,
            purchaseId: shipment.purchaseId,
            orderId: shipment.orderId,
            purpose: shipment.purpose,
            purchaseAssociationReviewed: shipment.purchaseAssociationReviewed,
            deletedAt: shipment.deletedAt,
            updatedAt: shipment.updatedAt,
          })
          .from(shipment)
          .where(inArray(shipment.id, [...shipmentIds]))
          .orderBy(asc(shipment.id))
      : [],
    shipmentIds.length > 0
      ? q
          .select({
            id: shipmentItem.id,
            shipmentId: shipmentItem.shipmentId,
            productId: shipmentItem.productId,
            expenseId: shipmentItem.expenseId,
            quantity: shipmentItem.quantity,
          })
          .from(shipmentItem)
          .where(inArray(shipmentItem.shipmentId, [...shipmentIds]))
          .orderBy(asc(shipmentItem.id))
      : [],
    shipmentSubjects.length > 0
      ? q
          .select({
            subject: decisionCurrentState.subject,
            channel: decisionCurrentState.channel,
            slot: decisionCurrentState.slot,
            decisionId: decisionCurrentState.decisionId,
            kind: decisionCurrentState.kind,
            value: decisionCurrentState.value,
            at: decisionCurrentState.at,
          })
          .from(decisionCurrentState)
          .where(inArray(decisionCurrentState.subject, shipmentSubjects))
          .orderBy(
            asc(decisionCurrentState.subject),
            asc(decisionCurrentState.channel),
            asc(decisionCurrentState.slot),
          )
      : [],
    ids.shared && attributionExpenseIds.length > 0
      ? q
          .select({ decisionId: decisionCurrentState.decisionId })
          .from(decisionCurrentState)
          .where(
            inArray(
              decisionCurrentState.subject,
              attributionExpenseIds.map((id) => `expense:${id}`),
            ),
          )
          .orderBy(asc(decisionCurrentState.decisionId))
      : [],
  ]);

  return sha256CanonicalJson(
    jsonSnapshot.parse({
      purchaseRows: purchaseRows.map((row) => {
        if (ids.historicalSurvivor && row.id === ids.orderId)
          return purchaseDigestRow({ ...row, ...ids.historicalSurvivor });
        if (!ids.shared) return purchaseDigestRow(row);
        const { displayLabel: _label, updatedAt: _updatedAt, ...fields } = row;
        return purchaseDigestRow(fields);
      }),
      orderExpenses: orderExpenses.map(expenseReceiptRow),
      donorExpenses: donorExpenses.map(expenseReceiptRow),
      donorExpenseAttributions,
      orderAllocs,
      movedTransactions,
      orderAttachments,
      donorAttachments,
      emailLinks,
      entityRows,
      identityDecisions,
      ...(ids.shared && { returningExpenseDecisions }),
      ...(shipmentIds.length > 0
        ? { movedShipments, movedShipmentItems, movedShipmentDecisions }
        : {}),
    }),
  );
}

/**
 * Throws if any moved shipment fails item-quantity or expense-purchase integrity.
 */
export async function assertMovedShipmentItemsValid(
  db: Database,
  shipmentIds: readonly ShipmentId[],
): Promise<void> {
  if (shipmentIds.length === 0) return;
  const itemIssues = await parcelItemProblems(db, shipmentIds);
  if (itemIssues.size > 0) {
    throw createAppError("CONSTRAINT_VIOLATION", [...itemIssues.values()][0]!);
  }
}

async function assertNoReturningExpenseParcelConflicts(
  q: ReturnType<typeof repositoryQueries>,
  receipt: z.infer<typeof groupedReconcileUndoReceiptSchema>,
  expenseIds: readonly ExpenseId[],
): Promise<void> {
  if (expenseIds.length === 0) return;
  const expectedDonorByExpense = new Map<ExpenseId, PurchaseId>();
  const expectedDonorByShipment = new Map<ShipmentId, PurchaseId>();
  for (const donor of receipt.donors) {
    const donorLumpId = parseEntityId("purchase", donor.lumpId);
    expectedDonorByExpense.set(
      parseEntityId("expense", donor.expenseId),
      donorLumpId,
    );
    for (const rawShipmentId of donor.shipmentIds ?? []) {
      expectedDonorByShipment.set(
        parseEntityId("shipment", rawShipmentId),
        donorLumpId,
      );
    }
  }
  const referencingParcelItems = await q
    .select({
      shipmentId: shipmentItem.shipmentId,
      expenseId: shipmentItem.expenseId,
    })
    .from(shipmentItem)
    .innerJoin(
      shipment,
      and(eq(shipment.id, shipmentItem.shipmentId), notDeleted(shipment)),
    )
    .where(inArray(shipmentItem.expenseId, [...expenseIds]));
  const hasConflict = referencingParcelItems.some((row) => {
    const returningOwner = expectedDonorByExpense.get(row.expenseId!);
    const shipmentReturningOwner = expectedDonorByShipment.get(row.shipmentId);
    return (
      !returningOwner ||
      !shipmentReturningOwner ||
      returningOwner !== shipmentReturningOwner
    );
  });
  if (hasConflict) {
    throw createAppError(
      "RECORD_WORK_STALE",
      "This duplicate-settlement reconciliation cannot be undone because a shipment parcel now references one of the folded expenses.",
    );
  }
}

async function restoreLegacyGroupedFold(
  innerDb: Database,
  innerTx: DrizzleTransaction,
  actor: ActorContext,
  receipt: GroupedReconcileReceipt,
  ids: ReturnType<typeof groupedSeparationDependencies>,
) {
  const { orderId, lumpIds, expenseIds, shipmentIds } = ids;
  const expenseAttributionIds = receipt.donors.flatMap(
    (donor) => donor.expenseAttributionIds,
  );
  const innerQ = repositoryQueries(innerDb);
  const slot = groupedFoldSlot(receipt.reconcileId);

  const now = new Date();
  // 1. Restore retired donor Purchases, clear their merge redirects, and
  // restore any transitive merge redirects that previously targeted each donor.
  await restorePurchasesWithOrderIdentity(innerTx, lumpIds, now);
  await restoreEntityIdentities(innerTx, lumpIds, {
    clearMergedIntoId: true,
  });
  for (const donor of receipt.donors) {
    if (donor.redirectedEntityIds.length === 0) continue;
    await repointEntityMergeRedirects(
      innerTx,
      donor.redirectedEntityIds,
      donor.lumpId,
    );
  }

  // 2. Restore retired donor bank-lump Expenses and their ExpenseAttribution children.
  // A line that an empty order took over goes back as it was.
  const line = receipt.joinedLineBefore;
  await innerQ
    .update(expense)
    .set({
      deletedAt: null,
      updatedAt: now,
      ...(line && {
        purchaseId: lumpIds[0]!,
        ...line,
      }),
    })
    .where(inArray(expense.id, expenseIds));
  await restoreEntityIdentities(innerTx, expenseIds);
  if (expenseAttributionIds.length > 0) {
    await innerQ
      .update(expenseAttribution)
      .set({ deletedAt: null, updatedAt: now })
      .where(
        sql`${expenseAttribution.id} = ANY(${columnArrayParam(expenseAttributionIds)})`,
      );
  }

  // 3. Move each allocation back to its donor Purchase with original confirmsMerchant.
  // Suppress post-commit FX snap so restoring `orderBefore` / `orderExpensesBefore`
  // is authoritative and never overwritten after commit.
  await collectForeignPurchaseFxSnaps(() =>
    restoreSettlementAllocations(
      innerTx,
      {
        updates: receipt.donors.map((donor) => ({
          allocationId: donor.allocationId,
          purchaseId: parseEntityId("purchase", donor.lumpId),
          confirmsMerchant: donor.originalConfirmsMerchant,
        })),
      },
      actor,
    ),
  );
  const existingSurvivorImages = new Set(receipt.survivorExistingImageIds);
  const addedImageIdsToRemove = new Set<string>();
  for (const donor of receipt.donors) {
    const donorLumpId = parseEntityId("purchase", donor.lumpId);

    // 4. Restore moved donor attachments & email links.
    if (donor.attachmentIds.length > 0) {
      await innerQ
        .update(entityAttachment)
        .set({ deletedAt: null })
        .where(inArray(entityAttachment.id, donor.attachmentIds));
    }
    for (const imageId of donor.attachmentImageIds) {
      if (!existingSurvivorImages.has(imageId)) {
        addedImageIdsToRemove.add(imageId);
      }
    }
    if (donor.emailLinkIds.length > 0) {
      await innerQ
        .update(emailPurchaseLink)
        .set({ purchaseId: donorLumpId, updatedAt: now })
        .where(inArray(emailPurchaseLink.id, donor.emailLinkIds));
    }
    if (donor.shipmentIds?.length) {
      await innerQ
        .update(shipment)
        .set({ purchaseId: donorLumpId, updatedAt: now })
        .where(
          inArray(
            shipment.id,
            donor.shipmentIds.map((id) => parseEntityId("shipment", id)),
          ),
        );
    }
  }

  if (addedImageIdsToRemove.size > 0) {
    await innerQ
      .update(entityAttachment)
      .set({ deletedAt: now })
      .where(
        and(
          eq(entityAttachment.entityId, orderId),
          inArray(
            entityAttachment.imageId,
            [...addedImageIdsToRemove].map((id) => parseEntityId("image", id)),
          ),
          notDeleted(entityAttachment),
        ),
      );
  }

  // 6. Restore survivor Purchase header metadata (including merged notes).
  const { orderBefore } = receipt;
  await innerQ
    .update(purchase)
    .set({
      vendorAccountId: orderBefore.vendorAccountId
        ? parseEntityId("vendorAccount", orderBefore.vendorAccountId)
        : null,
      purchaserOverrideId: orderBefore.purchaserOverrideId
        ? parseEntityId("ledgerParty", orderBefore.purchaserOverrideId)
        : null,
      defaultProjectId: orderBefore.defaultProjectId
        ? parseEntityId("project", orderBefore.defaultProjectId)
        : null,
      defaultTrade: orderBefore.defaultTrade,
      spendingCategoryId: orderBefore.spendingCategoryId
        ? parseEntityId("spendingCategory", orderBefore.spendingCategoryId)
        : null,
      spendingCategoryOrigin: orderBefore.spendingCategoryOrigin,
      itemizationExpectation: orderBefore.itemizationExpectation,
      statedTotal:
        orderBefore.statedTotalMinor === null
          ? null
          : BigInt(orderBefore.statedTotalMinor),
      displayLabel: orderBefore.displayLabel,
      notes: orderBefore.notes,
      date: orderBefore.date,
      sourceCurrency: orderBefore.sourceCurrency,
      sourceStatedTotalMinor: orderBefore.sourceStatedTotalMinor,
      fxStatus: orderBefore.fxStatus,
      fxRate: orderBefore.fxRate,
      fxRateDate: orderBefore.fxRateDate,
      pointsAccountId: restoredPointsAccountId(orderBefore.pointsAccountId),
      pointsUsed: orderBefore.pointsUsed,
      updatedAt: now,
    })
    .where(eq(purchase.id, orderId));

  if (receipt.orderExpensesBefore?.length) {
    await restorePreFoldSurvivorExpenses(
      innerTx,
      receipt.orderExpensesBefore,
      now,
    );
  }

  await assertMovedShipmentItemsValid(innerDb, shipmentIds);
  await refreshPurchaseReadSnapshots(innerTx, [orderId, ...lumpIds]);
  await dismissOpenGroupedDuplicateReviewsForOrder(innerDb, orderId);

  const restoredBankPurchaseIds = receipt.donors.map((d) => d.lumpShortcode);
  await logAuditEntry(innerDb, actor, {
    entityKind: "purchase",
    entityId: orderId,
    action: "update",
    changes: {
      undoGroupedDuplicateReconcile: {
        from: null,
        to: {
          reconcileId: receipt.reconcileId,
          restoredBankPurchaseIds,
        },
      },
    },
  });

  const result = groupedSeparationResult(receipt);
  await innerQ.insert(decision).values([
    ...lumpIds.map((lumpId) => {
      const [subject, other] = [
        `purchase:${orderId}`,
        `purchase:${lumpId}`,
      ].sort();
      return {
        ...decisionActor(actor),
        channel: "identity" as const,
        subject: subject!,
        slot: other!,
        field: other!,
        kind: "distinct" as const,
        other: other!,
      };
    }),
    {
      ...decisionActor(actor),
      channel: "assignment",
      subject: `purchase:${orderId}`,
      slot,
      field: DUPLICATE_FOLD_FIELD,
      kind: "none",
      value: {
        reconcileId: receipt.reconcileId,
        undone: true,
        result,
      },
    },
  ]);

  return { ...result, replayed: false };
}

const groupedFoldSlot = (reconcileId: string) =>
  `${GROUPED_DUPLICATE_RECONCILE_SLOT_PREFIX}${reconcileId}`;

function groupedSeparationResult(receipt: GroupedReconcileReceipt) {
  return {
    reconcileId: receipt.reconcileId,
    orderPurchaseId: parseEntityId("purchase", receipt.orderPurchaseId),
    orderShortcode: receipt.orderShortcode,
    restoredBankPurchaseIds: receipt.donors.map((donor) => donor.lumpShortcode),
    restoredAllocations: receipt.donors.length,
  };
}

function groupedSeparationDependencies(receipt: GroupedReconcileReceipt) {
  return {
    orderId: parseEntityId("purchase", receipt.orderPurchaseId),
    lumpIds: receipt.donors.map((donor) =>
      parseEntityId("purchase", donor.lumpId),
    ),
    expenseIds: receipt.donors.map((donor) =>
      parseEntityId("expense", donor.expenseId),
    ),
    allocationIds: receipt.donors.map((donor) => donor.allocationId),
    transactionIds: receipt.donors.map((donor) =>
      parseEntityId("financialTransaction", donor.transactionId),
    ),
    emailLinkIds: receipt.donors.flatMap((donor) => donor.emailLinkIds),
    shipmentIds: receipt.donors.flatMap((donor) =>
      (donor.shipmentIds ?? []).map((id) => parseEntityId("shipment", id)),
    ),
    redirectedEntityIds: receipt.donors.flatMap(
      (donor) => donor.redirectedEntityIds,
    ),
    shared: receipt.mergeReceiptId
      ? {
          retiredSurvivorExpenseIds: (receipt.orderExpensesBefore ?? [])
            .filter((line) => line.retiredByFxSnap)
            .map((line) => parseEntityId("expense", line.id)),
        }
      : undefined,
  };
}

function sameIds(left: readonly string[], right: readonly string[]) {
  const expected = new Set(right);
  return (
    left.length === right.length &&
    expected.size === right.length &&
    new Set(left).size === left.length &&
    left.every((id) => expected.has(id))
  );
}

const UNVERIFIED_RECEIPT =
  "This duplicate-settlement reconciliation cannot be undone because its receipt could not be verified.";
const unverifiedReceipt = () =>
  createAppError("RECORD_WORK_STALE", UNVERIFIED_RECEIPT);

const groupedFoldAuditSchema = z.object({
  reconcileId: z.object({ from: z.null(), to: z.uuid() }),
  reconciledBankLumpIds: z.object({
    from: z.null(),
    to: z.array(z.string()).min(1),
  }),
  mergeReceiptId: z.object({ from: z.null(), to: z.uuid() }).optional(),
  mergedFrom: z
    .object({ from: z.null(), to: z.array(z.uuid()).min(1) })
    .optional(),
});

async function readGroupedFoldAudit(
  db: Database,
  orderId: PurchaseId,
  filter: SQL,
) {
  const rows = await repositoryQueries(db)
    .select({ changes: auditLog.changes })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "purchase"),
        eq(auditLog.entityId, orderId),
        eq(auditLog.action, "update"),
        filter,
      ),
    )
    .limit(2);
  const audit = groupedFoldAuditSchema.safeParse(rows[0]?.changes);
  if (rows.length !== 1 || !audit.success) throw unverifiedReceipt();
  return audit.data;
}

async function resolveGroupedFoldReceipt(
  db: Database,
  orderId: PurchaseId,
  audit: z.infer<typeof groupedFoldAuditSchema>,
) {
  const q = repositoryQueries(db);
  const reconcileId = audit.reconcileId.to;
  const slot = groupedFoldSlot(reconcileId);
  const originals = await q
    .select({ id: decision.id, value: decision.value })
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        eq(decision.subject, `purchase:${orderId}`),
        eq(decision.slot, slot),
        eq(decision.field, DUPLICATE_FOLD_FIELD),
        eq(decision.kind, "set"),
      ),
    )
    .limit(2);
  const original = originals[0];
  const parsed = groupedReconcileUndoReceiptSchema.safeParse(original?.value);
  if (originals.length !== 1 || !original || !parsed.success)
    throw unverifiedReceipt();

  const receipt = parsed.data;
  const ids = groupedSeparationDependencies(receipt);
  if (
    receipt.orderPurchaseId !== orderId ||
    receipt.reconcileId !== reconcileId ||
    ids.lumpIds.includes(orderId) ||
    new Set(ids.lumpIds).size !== ids.lumpIds.length ||
    new Set(ids.transactionIds).size !== ids.transactionIds.length ||
    new Set(ids.allocationIds).size !== ids.allocationIds.length ||
    new Set(ids.expenseIds).size !== ids.expenseIds.length ||
    !sameIds(
      audit.reconciledBankLumpIds.to,
      receipt.donors.map((donor) => donor.lumpShortcode),
    )
  )
    throw unverifiedReceipt();

  const recorded = await q
    .select({
      receiptId: writeReceiptEntry.receiptId,
      isOriginal: sql<boolean>`
        ${writeReceiptEntry.op} = 'INSERT'
        AND ${writeReceiptEntry.after}->>'subject' = ${`purchase:${orderId}`}
        AND ${writeReceiptEntry.after}->>'channel' = ${decisionChannel.enum.assignment}
        AND ${writeReceiptEntry.after}->>'slot' = ${slot}
        AND ${writeReceiptEntry.after}->>'field' = ${DUPLICATE_FOLD_FIELD}
        AND ${writeReceiptEntry.after}->>'kind' = ${decisionKind.enum.set}
        AND ${writeReceiptEntry.after}->'value' = ${JSON.stringify(original.value)}::jsonb`,
    })
    .from(writeReceiptEntry)
    .where(
      and(
        eq(writeReceiptEntry.tableName, "Decision"),
        sql`md5(${writeReceiptEntry.pk}::text) = md5(jsonb_build_object('id', ${original.id}::text)::text)
        AND ${writeReceiptEntry.pk} = jsonb_build_object('id', ${original.id}::text)`,
      ),
    );

  const mergeReceiptId = audit.mergeReceiptId?.to;
  if (!mergeReceiptId) {
    // The pre-recorder writer logged the reconcile ID and the donor shortcodes.
    // Any shared receipt evidence makes this ineligible for the legacy inverse.
    if (audit.mergedFrom || receipt.mergeReceiptId || recorded.length > 0)
      throw unverifiedReceipt();
    return { receipt, ids, originalId: original.id, header: null };
  }
  const header = await readWriteReceiptHeader(db, mergeReceiptId);
  if (
    !header?.sealedAt ||
    header.section !== GROUPED_DUPLICATE_SECTION ||
    header.entityKind !== "purchase" ||
    header.survivorId !== orderId ||
    !Array.isArray(header.donorIds) ||
    !sameIds(header.donorIds, ids.lumpIds) ||
    !audit.mergedFrom ||
    !sameIds(audit.mergedFrom.to, ids.lumpIds) ||
    (receipt.mergeReceiptId && receipt.mergeReceiptId !== mergeReceiptId) ||
    recorded.filter((row) => row.receiptId === mergeReceiptId && row.isOriginal)
      .length !== 1
  )
    throw unverifiedReceipt();

  return { receipt, ids, originalId: original.id, header };
}

export async function readCurrentGroupedFold(
  db: Database,
  orderId: PurchaseId,
  reconcileId: string,
) {
  const [current] = await repositoryQueries(db)
    .select({
      id: decisionCurrentState.decisionId,
      kind: decisionCurrentState.kind,
      value: decisionCurrentState.value,
    })
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.channel, "assignment"),
        eq(decisionCurrentState.subject, `purchase:${orderId}`),
        eq(decisionCurrentState.slot, groupedFoldSlot(reconcileId)),
        eq(decisionCurrentState.field, DUPLICATE_FOLD_FIELD),
      ),
    )
    .limit(1);
  return current;
}

async function assertGroupedSeparationSafe(
  tx: Database,
  fold: Awaited<ReturnType<typeof resolveGroupedFoldReceipt>>,
) {
  const { receipt, ids, originalId } = fold;
  // Parcel intake and parcel item writes share this lock with shipment undo.
  await lockShipmentWrites(tx);
  const current = await readCurrentGroupedFold(
    tx,
    ids.orderId,
    receipt.reconcileId,
  );
  if (
    current?.kind !== "set" ||
    current.id !== originalId ||
    !(await matchesFoldDependencies(tx, fold))
  )
    throw createAppError(
      "RECORD_WORK_STALE",
      "This duplicate-settlement reconciliation cannot be undone because the order, its transactions, allocations, identity decisions, attachments, or folded records changed afterward.",
    );

  const q = repositoryQueries(tx);
  for (const donor of receipt.donors) {
    if (!donor.identityDecisionId) continue;
    const [subject, other] = [
      `purchase:${ids.orderId}`,
      `purchase:${donor.lumpId}`,
    ].sort();
    const [pair] = await q
      .select({
        id: decisionCurrentState.decisionId,
        kind: decisionCurrentState.kind,
      })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "identity"),
          eq(decisionCurrentState.subject, subject!),
          eq(decisionCurrentState.slot, other!),
        ),
      );
    if (pair?.id !== donor.identityDecisionId || pair.kind !== "same")
      throw createAppError(
        "RECORD_WORK_STALE",
        "This duplicate-settlement reconciliation cannot be undone because a newer identity decision supersedes the folded pair.",
      );
  }
  await assertNoReturningExpenseParcelConflicts(q, receipt, ids.expenseIds);
}

async function matchesFoldDependencies(
  tx: Database,
  {
    ids,
    receipt,
    header,
  }: Awaited<ReturnType<typeof resolveGroupedFoldReceipt>>,
) {
  const dependencies = { ...ids, foldReceiptSeq: header?.seq };
  if (
    (await computeGroupedReconcileUndoDigest(tx, dependencies)) ===
    receipt.afterDigest
  )
    return true;
  if (!header || ids.shared) return false;

  // Older shared folds hashed the whole survivor header. Prove that the
  // historical digest still matches after accounting for its label and clock.
  // The recorder separately refuses if the fold itself changed the label.
  const [entry] = await repositoryQueries(tx)
    .select({
      updatedAt: sql`${writeReceiptEntry.after}->>'updatedAt'`.mapWith(
        purchase.updatedAt,
      ),
    })
    .from(writeReceiptEntry)
    .where(
      and(
        eq(writeReceiptEntry.receiptId, header.id),
        eq(writeReceiptEntry.tableName, "Purchase"),
        sql`${writeReceiptEntry.pk}->>'id' = ${ids.orderId}`,
        sql`${writeReceiptEntry.after}->>'updatedAt' IS NOT NULL`,
      ),
    )
    .orderBy(desc(writeReceiptEntry.seq))
    .limit(1);
  if (!entry) return false;
  return (
    (await computeGroupedReconcileUndoDigest(tx, {
      ...dependencies,
      historicalSurvivor: {
        displayLabel: receipt.orderBefore.displayLabel,
        updatedAt: entry.updatedAt,
      },
    })) === receipt.afterDigest
  );
}

type RestoreGroupedReceipt = (
  tx: Database,
  afterRestore?: (tx: DrizzleTransaction) => Promise<void>,
) => Promise<UndoWriteReceiptResult>;

/** The audit entry and the purchase action both use the same recorder restore. */
export async function undoRecordedGroupedSeparation(
  db: Database,
  receiptId: string,
  orderId: PurchaseId,
  actor: ActorContext,
  restore: RestoreGroupedReceipt,
): Promise<UndoWriteReceiptResult> {
  try {
    return await withMoneyLock(db, async (tx) => {
      const audit = await readGroupedFoldAudit(
        tx,
        orderId,
        sql`${auditLog.changes} #>> '{mergeReceiptId,to}' = ${receiptId}`,
      );
      const fold = await resolveGroupedFoldReceipt(tx, orderId, audit);
      if (fold.header?.id !== receiptId) throw unverifiedReceipt();
      if (fold.header.undoneAt) return restore(tx);
      await assertGroupedSeparationSafe(tx, fold);
      const allocationTx = boundTransaction(tx);
      if (!allocationTx)
        throw new Error("Grouped separation requires a transaction.");
      const before = await readAllocations(
        allocationTx,
        fold.ids.transactionIds,
      );
      return restore(tx, async (restoreTx) => {
        await finishRecordedGroupedSeparation(restoreTx, actor, fold, before);
      });
    });
  } catch (error) {
    if (
      !(error instanceof AppError) ||
      !["RECORD_WORK_STALE", "CONSTRAINT_VIOLATION"].includes(error.reason)
    )
      throw error;
    throw new WriteReceiptUndoConflictError(receiptId, [
      {
        tableName: "WriteReceipt",
        pkKey: JSON.stringify({ id: receiptId }),
        entityId: orderId,
        entityKind: "purchase",
        reason:
          error.message === UNVERIFIED_RECEIPT
            ? "receipt_tampered"
            : error.reason === "RECORD_WORK_STALE"
              ? "reference_changed"
              : "constraint_violation",
      },
    ]);
  }
}

async function finishRecordedGroupedSeparation(
  tx: DrizzleTransaction,
  actor: ActorContext,
  fold: Awaited<ReturnType<typeof resolveGroupedFoldReceipt>>,
  before: Awaited<ReturnType<typeof readAllocations>>,
) {
  const { ids, receipt } = fold;
  const allocations = await readAllocations(tx, ids.transactionIds);
  const transactions = await tx
    .select({
      id: financialTransaction.id,
      amount: financialTransaction.amount,
      kind: financialTransaction.kind,
    })
    .from(financialTransaction)
    .where(
      and(
        inArray(financialTransaction.id, ids.transactionIds),
        notDeleted(financialTransaction),
      ),
    );
  const txById = new Map(transactions.map((row) => [row.id, row]));
  for (const donor of receipt.donors) {
    const txId = parseEntityId("financialTransaction", donor.transactionId);
    const rows = allocations.get(txId) ?? [];
    const restored = rows.find((row) => row.id === donor.allocationId);
    const transaction = txById.get(txId);
    if (
      !transaction ||
      restored?.purchaseId !== donor.lumpId ||
      restored.confirmsMerchant !== donor.originalConfirmsMerchant ||
      restored.amountMinor.toString() !== donor.amountMinor
    )
      throw unverifiedReceipt();
    assertAllocationSetValid({
      transactionAmountMinor: transaction.amount,
      kind: financialTransactionKind.parse(transaction.kind),
      next: rows,
    });
  }
  // The recorder already restored the original FX values and merchant flags.
  // Publish the allocation diff without scheduling a new exchange-rate snap.
  await applyAllocationChanges(tx, {
    transactionIds: ids.transactionIds,
    before,
    actor,
  });
  const db = databaseForTransaction(tx);
  await assertMovedShipmentItemsValid(db, ids.shipmentIds);
  await dismissOpenGroupedDuplicateReviewsForOrder(db, ids.orderId);
}

export async function undoGroupedDuplicateSettlementReconcile(
  db: Database,
  actor: ActorContext,
  input: { orderPurchaseId: string; reconcileId: string },
) {
  const orderId = parseEntityId("purchase", input.orderPurchaseId);
  return withMoneyLock(db, (tx) =>
    withTransaction(tx, async (innerTx) => {
      const innerDb = databaseForTransaction(innerTx);
      const current = await readCurrentGroupedFold(
        innerDb,
        orderId,
        input.reconcileId,
      );
      if (current?.kind === "none") {
        const undone = groupedReconcileUndoneReceiptSchema.safeParse(
          current.value,
        );
        if (
          undone.success &&
          undone.data.reconcileId === input.reconcileId &&
          undone.data.result.reconcileId === input.reconcileId &&
          undone.data.result.orderPurchaseId === orderId
        )
          return {
            ...undone.data.result,
            orderPurchaseId: orderId,
            replayed: true,
          };
      }

      const audit = await readGroupedFoldAudit(
        innerDb,
        orderId,
        sql`${auditLog.changes} #>> '{reconcileId,to}' = ${input.reconcileId}`,
      );
      const fold = await resolveGroupedFoldReceipt(innerDb, orderId, audit);
      if (fold.header) {
        try {
          const undo = await undoMergeWriteReceipt(
            innerDb,
            fold.header.id,
            actor,
          );
          return {
            ...groupedSeparationResult(fold.receipt),
            replayed: undo.alreadyUndone,
          };
        } catch (error) {
          if (!(error instanceof WriteReceiptUndoConflictError)) throw error;
          throw createAppError(
            "RECORD_WORK_STALE",
            `This duplicate-settlement reconciliation cannot be undone. ${error.message}`,
          );
        }
      }

      await assertGroupedSeparationSafe(innerDb, fold);
      return restoreLegacyGroupedFold(
        innerDb,
        innerTx,
        actor,
        fold.receipt,
        fold.ids,
      );
    }),
  );
}
