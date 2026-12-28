import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import type {
  ProposedImportFix,
  SourceOrderReconciliationResolution,
} from "@cubby/schemas/purchase-import";
import {
  minorToMoney,
  nullableMinorToMoney,
} from "@cubby/schemas/values/money";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";

import { expenseReceiptRow } from "~/domains/expense/server/repo/helpers";
import { allocationDollars } from "~/domains/financial-transaction/server/repo/allocation-money";
import { transactionDollars } from "~/domains/financial-transaction/server/repo/transaction-money";
import { paymentEvidenceDollars } from "~/domains/purchase-import/server/repo/payment-evidence";
import { acceptedOrderLinesBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { lockPartySettlement } from "~/domains/purchase-money/server/repo/settlement-lock";
import {
  isLiveSourceOrder,
  readImportSourceClaimFamily,
  readSourceFamilyOrder,
} from "~/domains/purchase-money/server/repo/source-claim-family";
import { sourceObservationIdentitySql } from "~/domains/purchase-money/server/repo/source-observation-identity";
import { unpricedForeignExpenseSql } from "~/domains/purchase-money/server/repo/writer-policy";
import { purchaseDigestRow } from "~/domains/purchase/server/policy/purchase-points";
import { lockImportReview } from "~/domains/run/server/repo/import-review-gaps";
import { importReviewHistory as runFinding } from "~/domains/run/server/repo/import-review-read";
import { normalizeEvidenceText } from "~/lib/evidence-text";
import type { DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import {
  entityAttachment,
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  importSourceOrder,
  importSourceProduct,
  inventoryEntry,
  ledgerParty,
  ledgerSourceClaim,
  product,
  purchase,
  purchasePaymentEvidence,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  acceptedSourceExtraction,
  reconciliationFingerprint,
  recordedEvidenceRoute,
  sourceObservationOwnsPurchase,
} from "./reconciliation-observations";
import {
  reconciliationRows,
  readHistoricalPreparation,
} from "./reconciliation-original-review";

export type ReconciliationFix = ProposedImportFix & {
  currentOriginalReview?: boolean;
};

/** Settlement precedes finding/source/Purchase locks on both write paths. */
export async function lockFindingSettlement(
  tx: DrizzleTransaction,
  id: string,
  actor: ActorContext,
) {
  const [owner] = await tx
    .select({ ledgerPartyId: runFinding.ledgerPartyId })
    .from(runFinding)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, runFinding.ledgerPartyId),
        eq(ledgerParty.userId, actor.userId),
        notDeleted(ledgerParty),
      ),
    )
    .where(eq(runFinding.id, id));
  if (!owner) throw new Error("Import finding not found for this member.");
  await lockPartySettlement(
    tx,
    parseEntityId("ledgerParty", owner.ledgerPartyId),
  );
  await lockImportReview(tx, id);
}

async function reviewedProductIds(
  tx: DrizzleTransaction,
  resolution: SourceOrderReconciliationResolution | undefined,
) {
  return new Set<string>(
    await resolveAllOrThrow(
      tx,
      "product",
      (resolution?.lines ?? []).flatMap((binding) => [
        ...(binding.productId ? [binding.productId] : []),
        ...(binding.newProduct?.distinctFrom ?? []).map(
          ({ productId }) => productId,
        ),
      ]),
    ),
  );
}

async function loadReconciliationSource(
  tx: DrizzleTransaction,
  fix: ReconciliationFix,
  ownerId: typeof ledgerParty.$inferSelect.id,
  actor?: ActorContext,
  lock = true,
) {
  if (fix.retainedPreparation && !actor)
    throw new Error("Historical source review requires its member.");
  const historical =
    fix.retainedPreparation && actor
      ? await readHistoricalPreparation(
          tx,
          fix.retainedPreparation.sourceOrderId,
          fix.retainedPreparation,
          actor,
          lock,
        )
      : null;
  const family =
    historical?.family ??
    (await readImportSourceClaimFamily(
      tx,
      {
        ledgerPartyId: ownerId,
        kind: fix.source.kind,
        externalKey: fix.source.externalKey,
      },
      { lock: lock ? "update" : undefined, writable: true },
    ));
  if (!family || family.root.ledgerPartyId !== ownerId)
    throw new Error("Source ownership changed; prepare reconciliation again.");
  const retained = await readSourceFamilyOrder(
    tx,
    family,
    fix.orderKey,
    lock ? "update" : undefined,
  );
  const association = retained?.association ?? null;
  if (
    (association?.checksum ?? null) !== fix.acceptedChecksum ||
    (association && association.purchaseId !== fix.purchaseId)
  )
    throw new Error("Accepted source changed; prepare reconciliation again.");
  const [target] = await reconciliationRows(
    tx
      .select()
      .from(purchase)
      .where(
        and(
          eq(purchase.id, parseEntityId("purchase", fix.purchaseId)),
          notDeleted(purchase),
        ),
      ),
    lock ? "update" : undefined,
  );
  if (!target) throw new Error("The accepted Purchase changed or was removed.");
  const accountIds = family.members.flatMap((claim) =>
    claim.vendorAccountId
      ? [parseEntityId("vendorAccount", claim.vendorAccountId)]
      : [],
  );
  const vendorAccounts = accountIds.length
    ? await reconciliationRows(
        tx
          .select()
          .from(vendorAccount)
          .where(inArray(vendorAccount.id, accountIds))
          .orderBy(asc(vendorAccount.id)),
        lock ? "share" : undefined,
      )
    : [];
  if (
    vendorAccounts.length !== new Set(accountIds).size ||
    vendorAccounts.some(
      (account) =>
        account.deletedAt ||
        account.ledgerPartyId !== ownerId ||
        account.vendorId !== target.vendorId,
    )
  )
    throw new Error(
      "Source account ownership changed; prepare reconciliation again.",
    );
  const [observed] = fix.observationId
    ? await tx
        .select({
          observation: sourceOrderObservation,
          sameVendor: sourceObservationIdentitySql(
            "vendor",
            sourceOrderObservation.vendorId,
            sql`${target.vendorId}`,
          ),
        })
        .from(sourceOrderObservation)
        .where(eq(sourceOrderObservation.id, fix.observationId))
    : [];
  // A retained preparation supplies the preview facts. Its id identifies the
  // preparation until approval appends the independently validated observation.
  const observation: typeof sourceOrderObservation.$inferSelect | undefined =
    historical
      ? {
          id: historical.order.id,
          sourceClaimId: historical.association.sourceClaimId,
          orderKey: historical.association.orderKey,
          orderScopeKey: null,
          ledgerPartyId: ownerId,
          emailId: null,
          sourceKind: historical.source.kind,
          sourceExternalKey: historical.source.externalKey,
          answerHash: null,
          purchaseId: historical.target.id,
          vendorId: historical.target.vendorId,
          runId: historical.order.runId,
          checksum: historical.source.checksum,
          extraction: historical.extraction,
          productBindings: historical.extraction.candidate.lines.map(
            (_, lineIndex) => ({ lineIndex, productId: null }),
          ),
          primaryDocumentImageId: historical.order.primaryDocumentImageId,
          screenshotImageId: historical.order.screenshotImageId,
          contentFingerprint: await reconciliationFingerprint({
            preparation: historical.order.evidenceFingerprint,
            content: historical.originalContent,
          }),
          route: await recordedEvidenceRoute(tx, {
            ledgerPartyId: ownerId,
            orderKey: historical.association.orderKey,
            sourceKind: historical.source.kind,
            sourceExternalKey: historical.source.externalKey,
            checksum: historical.source.checksum,
          }),
          factKeys: [],
          createdAt: historical.order.createdAt,
        }
      : observed?.observation;
  if (
    !observation ||
    !(observation.sourceClaimId
      ? family.members.some((claim) => claim.id === observation.sourceClaimId)
      : observation.ledgerPartyId === family.root.ledgerPartyId &&
        family.members.some(
          (claim) =>
            claim.kind === observation.sourceKind &&
            claim.externalKey === observation.sourceExternalKey,
        )) ||
    !(await sourceObservationOwnsPurchase(tx, observation, target.id)) ||
    (!historical && !observed?.sameVendor) ||
    (historical && historical.source.externalKey !== fix.source.externalKey) ||
    observation.orderKey !== fix.orderKey ||
    observation.checksum !== fix.source.checksum ||
    (await reconciliationFingerprint(observation.extraction)) !==
      (await reconciliationFingerprint(fix.proposedExtraction))
  )
    throw new Error(
      "Reconciliation requires the unchanged immutable source observation.",
    );
  return { family, association, target, observation, vendorAccounts };
}

// One locked snapshot covers source ownership, ledger and Product dependencies.
export async function loadSourceReconciliationState(
  tx: DrizzleTransaction,
  fix: ReconciliationFix,
  ownerId: typeof ledgerParty.$inferSelect.id,
  resolution: SourceOrderReconciliationResolution | undefined = fix.review
    ?.resolution,
  currentOriginalReview = fix.currentOriginalReview ?? false,
  actor?: ActorContext,
  lock = true,
) {
  const { family, association, target, observation, vendorAccounts } =
    await loadReconciliationSource(tx, fix, ownerId, actor, lock);
  const explicitExpenseIds = await resolveAllOrThrow(tx, "expense", [
    ...(resolution?.lines ?? []).flatMap((binding) =>
      binding.expenseId ? [binding.expenseId] : [],
    ),
    ...(resolution?.kind === "replace_lines" ? resolution.expenseIds : []),
  ]);
  const lockedExpenses = await reconciliationRows(
    tx
      .select()
      .from(expense)
      .where(
        and(
          or(
            eq(expense.purchaseId, target.id),
            explicitExpenseIds.length
              ? inArray(expense.id, explicitExpenseIds)
              : undefined,
          ),
          notDeleted(expense),
        ),
      )
      .orderBy(asc(expense.id)),
    lock ? "update" : undefined,
  );
  // Reconciliation fingerprints and comparisons keep the dollar-number shape.
  const expenses = lockedExpenses.map((row) => ({
    ...row,
    cost: nullableMinorToMoney(row.cost),
  }));
  if (
    expenses.some(
      (row) => row.purchaseId !== null && row.purchaseId !== target.id,
    )
  )
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      "A selected Expense belongs to a different Purchase.",
    );
  const expenseIds = expenses.map((row) => row.id);
  const attributions = expenseIds.length
    ? await reconciliationRows(
        tx
          .select()
          .from(expenseAttribution)
          .where(
            and(
              inArray(expenseAttribution.expenseId, expenseIds),
              notDeleted(expenseAttribution),
            ),
          )
          .orderBy(asc(expenseAttribution.id)),
        lock ? "update" : undefined,
      )
    : [];
  const ledgerClaims = expenseIds.length
    ? await reconciliationRows(
        tx
          .select()
          .from(ledgerSourceClaim)
          .where(
            and(
              inArray(ledgerSourceClaim.expenseId, expenseIds),
              notDeleted(ledgerSourceClaim),
            ),
          )
          .orderBy(asc(ledgerSourceClaim.id)),
        lock ? "update" : undefined,
      )
    : [];
  const payments = await reconciliationRows(
    tx
      .select()
      .from(purchasePaymentEvidence)
      .where(eq(purchasePaymentEvidence.purchaseId, target.id))
      .orderBy(asc(purchasePaymentEvidence.id)),
    lock ? "update" : undefined,
  );
  const allocations = await reconciliationRows(
    tx
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, target.id),
          notDeleted(financialTransactionAllocation),
        ),
      )
      .orderBy(asc(financialTransactionAllocation.id)),
    lock ? "update" : undefined,
  ).then((rows) => rows.map(allocationDollars));
  const transactionIds = allocations.map((row) => row.transactionId);
  const transactions = transactionIds.length
    ? await reconciliationRows(
        tx
          .select()
          .from(financialTransaction)
          .where(inArray(financialTransaction.id, transactionIds))
          .orderBy(asc(financialTransaction.id)),
        lock ? "share" : undefined,
      ).then((rows) => rows.map(transactionDollars))
    : [];
  const financialAccountIds = transactions.map((row) => row.accountId);
  const financialAccounts = financialAccountIds.length
    ? await reconciliationRows(
        tx
          .select()
          .from(financialAccount)
          .where(inArray(financialAccount.id, financialAccountIds))
          .orderBy(asc(financialAccount.id)),
        lock ? "share" : undefined,
      )
    : [];
  const sourceOrders = (
    await reconciliationRows(
      tx
        .select()
        .from(importSourceOrder)
        .where(eq(importSourceOrder.purchaseId, target.id))
        .orderBy(asc(importSourceOrder.id)),
      lock ? "update" : undefined,
    )
  ).filter(isLiveSourceOrder);
  const productBindings = sourceOrders.length
    ? await reconciliationRows(
        tx
          .select()
          .from(importSourceProduct)
          .where(
            inArray(
              importSourceProduct.sourceOrderId,
              sourceOrders.map((row) => row.id),
            ),
          )
          .orderBy(
            asc(importSourceProduct.sourceOrderId),
            asc(importSourceProduct.lineIndex),
          ),
        lock ? "update" : undefined,
      )
    : [];
  const originalItemQuantities = await tx.execute<{
    expenseId: string;
    quantity: number | null;
  }>(sql`
    SELECT accepted."expenseId", (accepted.extraction#>'{candidate,lines}')->accepted."lineIndex"->'quantity' AS quantity
    FROM ${acceptedOrderLinesBoundToSql((id) => sql`${id}=${target.id}`)} accepted
    WHERE accepted."expenseId" IS NOT NULL
      AND accepted.extraction#>>'{candidate,currency}' <> 'USD'`);
  const allProductIds = new Set(
    expenses.flatMap((row) => (row.productId ? [row.productId] : [])),
  );
  for (const binding of observation.productBindings)
    if (binding.productId)
      allProductIds.add(parseEntityId("product", binding.productId));
  for (const id of await reviewedProductIds(tx, resolution))
    allProductIds.add(parseEntityId("product", id));
  const products = allProductIds.size
    ? await reconciliationRows(
        tx
          .select()
          .from(product)
          .where(inArray(product.id, [...allProductIds]))
          .orderBy(asc(product.id)),
        lock ? "share" : undefined,
      )
    : [];
  const inventory = allProductIds.size
    ? await reconciliationRows(
        tx
          .select()
          .from(inventoryEntry)
          .where(
            and(
              inArray(inventoryEntry.productId, [...allProductIds]),
              notDeleted(inventoryEntry),
            ),
          )
          .orderBy(asc(inventoryEntry.id)),
        lock ? "share" : undefined,
      )
    : [];
  const parties = await reconciliationRows(
    tx
      .select()
      .from(ledgerParty)
      .where(notDeleted(ledgerParty))
      .orderBy(asc(ledgerParty.id)),
    lock ? "share" : undefined,
  );
  const attachments = await reconciliationRows(
    tx
      .select()
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityKind, "purchase"),
          eq(entityAttachment.entityId, target.id),
          notDeleted(entityAttachment),
        ),
      )
      .orderBy(asc(entityAttachment.id)),
    lock ? "update" : undefined,
  );
  const accepted = association
    ? await acceptedSourceExtraction(tx, association)
    : sourceOrders[0]
      ? await acceptedSourceExtraction(tx, sourceOrders[0])
      : null;
  const unpricedForeignExpenses = await tx
    .select({ id: expense.id })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, target.id),
        notDeleted(expense),
        unpricedForeignExpenseSql({
          id: outer(expense.id),
          purchaseId: outer(expense.purchaseId),
          lineKind: outer(expense.lineKind),
          cost: outer(expense.cost),
        }),
      ),
    );
  return {
    unpricedForeignExpenses,
    family,
    association,
    target: {
      ...target,
      statedTotal:
        target.statedTotal === null ? null : minorToMoney(target.statedTotal),
    },
    observation,
    currentOriginalReview,
    accepted,
    expenses,
    attributions,
    ledgerClaims,
    payments: payments.map(paymentEvidenceDollars),
    allocations,
    transactions,
    financialAccounts,
    sourceOrders,
    productBindings,
    originalItemQuantities: originalItemQuantities.rows,
    products,
    inventory,
    parties,
    vendorAccounts,
    attachments,
  };
}

export type ReconciliationState = Awaited<
  ReturnType<typeof loadSourceReconciliationState>
>;

export async function sourceReconciliationStateFingerprint(
  state: ReconciliationState,
  proposal: Pick<
    ReconciliationFix,
    "source" | "orderKey" | "proposedExtraction" | "observationId"
  >,
  resolution?: SourceOrderReconciliationResolution,
) {
  return reconciliationFingerprint({
    ...state,
    target: purchaseDigestRow(state.target),
    expenses: state.expenses.map(expenseReceiptRow),
    proposal: {
      source: proposal.source,
      orderKey: proposal.orderKey,
      proposedExtraction: proposal.proposedExtraction,
      observationId: proposal.observationId,
    },
    resolution,
  });
}

/** Distinct documents can ask the same question about the same current item roster. */
export function historicalDiscrepancyFingerprint(state: ReconciliationState) {
  const candidate = state.observation.extraction.candidate;
  if (!candidate) throw new Error("Missing retained line evidence.");
  const titleKey = (title: string) =>
    normalizeEvidenceText(title).toLowerCase();
  return reconciliationFingerprint({
    purchase: state.target.id,
    lines: candidate.lines
      .map((line) =>
        JSON.stringify([
          titleKey(line.title),
          line.amount,
          line.lineKind,
          line.quantity ?? null,
          ...(line.quantityUnit ? [line.quantityUnit] : []),
        ]),
      )
      .sort(),

    expenses: state.expenses
      .filter(
        (row) => row.lineBasis === "item_line" && row.economicRole === "vendor",
      )
      .map((row) => ({
        id: row.id,
        title: titleKey(row.name),
        cost: row.cost,
        lineKind: row.lineKind,
        productQuantity: row.productQuantity,
        ...(row.productQuantityUnit
          ? { productQuantityUnit: row.productQuantityUnit }
          : {}),
      })),
  });
}
