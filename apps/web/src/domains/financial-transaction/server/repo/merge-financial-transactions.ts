import { systemActor, type ActorContext } from "@cubby/schemas/context";
import type {
  FinancialTransactionMergePreviewOut,
  MergeFinancialTransactionsInput,
  MergeFinancialTransactionsOut,
} from "@cubby/schemas/financial-transaction";
import {
  type FinancialTransactionId,
  type FinancialTransactionShortcode,
  type LedgerTransferId,
  type PurchaseId,
  type PurchaseShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { minorToMoney } from "@cubby/schemas/values/money";
import { and, eq, inArray, sql } from "drizzle-orm";

import { validateTwinTransactionMerge } from "~/domains/financial-transaction/server/policy/bank-identity";
import { commitSettlementAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import {
  mergeTwinFinancialTransactions,
  runDownstreamConvergence,
  snapAllocatedForeignPurchasesAfterCommit,
} from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import {
  collectForeignPurchaseFxSnaps,
  withInTransactionForeignPurchaseFx,
} from "~/domains/fx/server/repo/fx-snap";
import { checkPurchaseMergeSet } from "~/domains/purchase-money/server/policy/order-identity";
import { retireMatchingBankLumpBeforeFold } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { pointsConflict } from "~/domains/purchase/server/policy/purchase-points";
import { mergePurchases } from "~/domains/purchase/server/repo/purchase";
import { plainDateDaysBetween } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import { touchUpdatedAt } from "~/server/db/helpers/crud";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
  repositoryTryEnrollBeforeCommitValidation,
} from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  ledgerTransfer,
  purchase,
} from "~/server/db/schema";
import { withWriteReceipt } from "~/server/db/write-recorder";
import {
  appErrorFromUnknown,
  createAppError,
  isExpectedAppError,
} from "~/server/errors/app-error";
import { translateDatabaseError } from "~/server/errors/db-errors";
import {
  type AuditEntryInput,
  logAuditEntries,
} from "~/server/generic/audit-log/repo/audit-log";
import { withAuditReceipts } from "~/server/generic/audit-log/repo/audit-receipts";
import { resolveMergeTargets } from "~/server/generic/merge/repo/core";

/**
 * Member-confirmed duplicate merges allow up to 7 calendar days between
 * effective dates (e.g. pending auth vs posted settlement or CSV vs provider
 * timezone drift) while preventing accidental merges of distinct recurring
 * charges on the same account for the same amount.
 */
const MEMBER_MERGE_MAX_DATE_GAP_DAYS = 7;

type TransactionRow = typeof financialTransaction.$inferSelect;
type AllocationDbRow = typeof financialTransactionAllocation.$inferSelect;

type PairValidationFailure = {
  ok: false;
  code:
    | "MERGE_SELF_REFERENCE"
    | "CONSTRAINT_VIOLATION"
    | "PURCHASE_MERGE_ORDER_COLLISION";
  message: string;
};

type PairValidationResult = { ok: true } | PairValidationFailure;

const effectiveDate = (
  row: Pick<TransactionRow, "transactionDate" | "postedDate">,
): string | null => row.transactionDate ?? row.postedDate ?? null;

/**
 * Validates one (keeper, loser) pair for a member-confirmed merge.
 *
 * Reuses `validateTwinTransactionMerge` with two deliberate relaxations:
 * - `allowBothAllocated`: member-confirmed merge reconciles dual allocations
 *   (same-Purchase dedupe or safe Purchase fold) inside the same money-locked
 *   transaction before delegating to the twin merge core.
 * - `allowTransferEvidence`: member-confirmed merge repoints compatible
 *   LedgerTransfer evidence onto the keeper in the same transaction, refusing
 *   only when keeper and loser evidence different transfers.
 *
 * Adds member-merge safety checks:
 * - compatible status (a `void` row cannot merge with a non-`void` row);
 * - bounded date window (effective dates within 7 days of each other).
 */
function validateMemberFinancialTransactionPair(input: {
  keeper: TransactionRow;
  loser: TransactionRow;
  keeperAllocationCount: number;
  loserAllocationCount: number;
  keeperHasBookedExpenses: boolean;
  loserHasBookedExpenses: boolean;
  transferShortcodes?: ReadonlyMap<LedgerTransferId, string>;
}): PairValidationResult {
  const { keeper, loser } = input;
  const twinCheck = validateTwinTransactionMerge(
    {
      keeper,
      loser,
      keeperAllocationCount: input.keeperAllocationCount,
      loserAllocationCount: input.loserAllocationCount,
    },
    {
      allowBothAllocated: true,
      allowTransferEvidence: true,
    },
  );
  if (!twinCheck.ok) return twinCheck;

  if ((keeper.status === "void") !== (loser.status === "void")) {
    return {
      ok: false,
      code: "CONSTRAINT_VIOLATION",
      message: `Cannot merge ${loser.shortcode} (${loser.status}) into ${keeper.shortcode} (${keeper.status}): void transactions cannot merge with active transactions.`,
    };
  }

  const keeperDate = effectiveDate(keeper);
  const loserDate = effectiveDate(loser);
  if (keeperDate !== null && loserDate !== null) {
    const gap = Math.abs(plainDateDaysBetween(keeperDate, loserDate));
    if (gap > MEMBER_MERGE_MAX_DATE_GAP_DAYS) {
      return {
        ok: false,
        code: "CONSTRAINT_VIOLATION",
        message: `Cannot merge ${loser.shortcode} (${loserDate}) into ${keeper.shortcode} (${keeperDate}): transactions are ${gap} days apart (maximum ${MEMBER_MERGE_MAX_DATE_GAP_DAYS} days).`,
      };
    }
  }

  if (
    keeper.ledgerTransferId !== null &&
    loser.ledgerTransferId !== null &&
    keeper.ledgerTransferId !== loser.ledgerTransferId
  ) {
    const keeperTransfer =
      input.transferShortcodes?.get(keeper.ledgerTransferId) ??
      keeper.ledgerTransferId;
    const loserTransfer =
      input.transferShortcodes?.get(loser.ledgerTransferId) ??
      loser.ledgerTransferId;
    return {
      ok: false,
      code: "CONSTRAINT_VIOLATION",
      message: `Cannot merge ${loser.shortcode} into ${keeper.shortcode}: they evidence different ledger transfers (${loserTransfer} vs ${keeperTransfer}).`,
    };
  }

  const survivorTransferId = keeper.ledgerTransferId ?? loser.ledgerTransferId;
  const survivorHasAllocation =
    input.keeperAllocationCount > 0 || input.loserAllocationCount > 0;
  const survivorHasBookedExpenses =
    input.keeperHasBookedExpenses || input.loserHasBookedExpenses;
  if (
    survivorTransferId !== null &&
    (survivorHasAllocation || survivorHasBookedExpenses)
  ) {
    const transferLabel =
      input.transferShortcodes?.get(survivorTransferId) ?? survivorTransferId;
    return {
      ok: false,
      code: "CONSTRAINT_VIOLATION",
      message: `Cannot merge ${loser.shortcode} into ${keeper.shortcode}: the surviving transaction cannot both evidence ledger transfer ${transferLabel} and hold Purchase allocations or live booked Expenses. Unlink the transfer or resolve recorded spending first.`,
    };
  }

  return { ok: true };
}

type PurchaseForFold = {
  id: PurchaseId;
  shortcode: PurchaseShortcode;
  vendorId: string;
  orderId: string | null;
  itemized: boolean;
} & Parameters<typeof pointsConflict>[0];

type AllocationFoldPlan =
  | { kind: "none" }
  | { kind: "move_to_keeper" }
  | { kind: "same_purchase_dedupe" }
  | {
      kind: "fold_purchases";
      survivingPurchase: PurchaseForFold;
      foldedPurchase: PurchaseForFold;
    }
  | {
      kind: "refuse";
      code: "CONSTRAINT_VIOLATION" | "PURCHASE_MERGE_ORDER_COLLISION";
      message: string;
    };

function samePurchaseSet(
  keeperAllocs: readonly { purchaseId: PurchaseId }[],
  loserAllocs: readonly { purchaseId: PurchaseId }[],
): boolean {
  if (keeperAllocs.length !== loserAllocs.length) return false;
  const keeperIds = new Set(keeperAllocs.map((a) => a.purchaseId));
  return loserAllocs.every((a) => keeperIds.has(a.purchaseId));
}

function planAllocationReconciliation(input: {
  keeperShortcode: string;
  loserShortcode: string;
  keeperAllocs: readonly { purchaseId: PurchaseId }[];
  loserAllocs: readonly { purchaseId: PurchaseId }[];
  purchasesById: ReadonlyMap<PurchaseId, PurchaseForFold>;
}): AllocationFoldPlan {
  const { keeperShortcode, loserShortcode, keeperAllocs, loserAllocs } = input;
  if (loserAllocs.length === 0) return { kind: "none" };
  if (keeperAllocs.length === 0) return { kind: "move_to_keeper" };

  if (samePurchaseSet(keeperAllocs, loserAllocs)) {
    return { kind: "same_purchase_dedupe" };
  }

  if (keeperAllocs.length !== 1 || loserAllocs.length !== 1) {
    return {
      kind: "refuse",
      code: "CONSTRAINT_VIOLATION",
      message: `Cannot merge ${loserShortcode} into ${keeperShortcode}: both transactions have split allocations across different purchases; reconcile allocations first.`,
    };
  }

  const keeperPurchase = input.purchasesById.get(keeperAllocs[0]!.purchaseId);
  const loserPurchase = input.purchasesById.get(loserAllocs[0]!.purchaseId);
  if (!keeperPurchase || !loserPurchase) {
    return {
      kind: "refuse",
      code: "CONSTRAINT_VIOLATION",
      message: `Cannot merge ${loserShortcode} into ${keeperShortcode}: one or both allocated purchases are missing or deleted.`,
    };
  }

  if (keeperPurchase.vendorId !== loserPurchase.vendorId) {
    return {
      kind: "refuse",
      code: "CONSTRAINT_VIOLATION",
      message: `Cannot merge ${loserShortcode} into ${keeperShortcode}: allocated purchases ${keeperPurchase.shortcode} and ${loserPurchase.shortcode} belong to different vendors.`,
    };
  }

  if (keeperPurchase.itemized && loserPurchase.itemized) {
    return {
      kind: "refuse",
      code: "CONSTRAINT_VIOLATION",
      message: `Cannot merge ${loserShortcode} into ${keeperShortcode}: both allocated purchases (${keeperPurchase.shortcode} and ${loserPurchase.shortcode}) are itemized; reconcile them manually first.`,
    };
  }

  const survivingPurchase =
    !keeperPurchase.itemized && loserPurchase.itemized
      ? loserPurchase
      : keeperPurchase;
  const foldedPurchase =
    survivingPurchase.id === keeperPurchase.id ? loserPurchase : keeperPurchase;

  const violation = checkPurchaseMergeSet(
    [keeperPurchase, loserPurchase],
    survivingPurchase,
  ).find((issue) => issue.kind === "order-collision");
  if (violation) {
    return {
      kind: "refuse",
      code: "PURCHASE_MERGE_ORDER_COLLISION",
      message: `Cannot merge ${loserShortcode} into ${keeperShortcode}: allocated purchases ${keeperPurchase.shortcode} and ${loserPurchase.shortcode} carry distinct order ids (${violation.orderIds.join(", ")}).`,
    };
  }

  const pointsReason = pointsConflict(survivingPurchase, foldedPurchase);
  if (pointsReason)
    return {
      kind: "refuse",
      code: "CONSTRAINT_VIOLATION",
      message: `Cannot merge ${loserShortcode} into ${keeperShortcode} (${keeperPurchase.shortcode} and ${loserPurchase.shortcode}): ${pointsReason}`,
    };

  return {
    kind: "fold_purchases",
    survivingPurchase,
    foldedPurchase,
  };
}

async function loadPurchasesForFold(
  db: Database,
  purchaseIds: readonly PurchaseId[],
): Promise<Map<PurchaseId, PurchaseForFold>> {
  const uniqueIds = [...new Set(purchaseIds)];
  const map = new Map<PurchaseId, PurchaseForFold>();
  if (uniqueIds.length === 0) return map;
  const q = repositoryQueries(db);
  const [purchaseRows, expenseRows] = await Promise.all([
    q
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        vendorId: purchase.vendorId,
        orderId: purchase.orderId,
        pointsAccountId: purchase.pointsAccountId,
        pointsUsed: purchase.pointsUsed,
        lifecycleDisposition: purchase.lifecycleDisposition,
      })
      .from(purchase)
      .where(and(inArray(purchase.id, uniqueIds), notDeleted(purchase))),
    q
      .select({
        purchaseId: expense.purchaseId,
        lineBasis: expense.lineBasis,
      })
      .from(expense)
      .where(and(inArray(expense.purchaseId, uniqueIds), notDeleted(expense))),
  ]);
  const itemizedPurchaseIds = new Set(
    expenseRows
      .filter((row) => row.lineBasis === "item_line" && row.purchaseId !== null)
      .map((row) => row.purchaseId!),
  );
  for (const row of purchaseRows) {
    map.set(row.id, {
      ...row,
      shortcode: parseShortcodeFor("purchase", row.shortcode),
      itemized: itemizedPurchaseIds.has(row.id),
    });
  }
  return map;
}

async function loadTransferShortcodes(
  db: Database,
  transferIds: readonly (LedgerTransferId | null)[],
): Promise<Map<LedgerTransferId, string>> {
  const uniqueIds = [
    ...new Set(transferIds.filter((id): id is LedgerTransferId => id !== null)),
  ];
  const map = new Map<LedgerTransferId, string>();
  if (uniqueIds.length === 0) return map;
  const rows = await repositoryQueries(db)
    .select({ id: ledgerTransfer.id, shortcode: ledgerTransfer.shortcode })
    .from(ledgerTransfer)
    .where(inArray(ledgerTransfer.id, uniqueIds));
  for (const row of rows) map.set(row.id, row.shortcode);
  return map;
}

const absBigInt = (n: bigint): bigint => (n < 0n ? -n : n);

/**
 * The copy's allocation can only go when removing it does not leave its
 * Purchase further from its lines than before the merge. Two real charges on
 * one order (two tickets, each charged separately) look like copies by account,
 * amount and date; the Purchase whose lines add up to both is the proof that
 * they are not. A pre-existing shortfall (e.g. a deliberate 1¢ gap) still
 * allows removing a duplicate when the copy made the Purchase over-funded by
 * more than the shortfall without it.
 */
async function copyAllocationStillNeeded(
  db: Database,
  loserId: FinancialTransactionId,
  loserShortcode: string,
  keeperShortcode: string,
): Promise<string | null> {
  const rows = await repositoryQueries(db).execute<{
    shortcode: string;
    lines: string;
    funded: string;
    copy: string;
  }>(sql`
    SELECT p.shortcode,
      coalesce((SELECT sum(e."costMinor") FROM "Expense" e
        WHERE e."purchaseId" = p.id AND ${notDeleted("e")}
          AND ${sql.raw(actualExpenseSql("e"))}), 0) AS lines,
      coalesce((SELECT sum(a."amountMinor") FROM "FinancialTransactionAllocation" a
        WHERE a."purchaseId" = p.id AND ${notDeleted("a")}), 0) AS funded,
      sum(l."amountMinor") AS copy
    FROM "FinancialTransactionAllocation" l
    JOIN "Purchase" p ON p.id = l."purchaseId"
    WHERE l."transactionId" = ${loserId} AND ${notDeleted("l")}
    GROUP BY p.id, p.shortcode
  `);
  for (const row of rows.rows) {
    const lines = BigInt(row.lines);
    const funded = BigInt(row.funded);
    const remaining = funded - BigInt(row.copy);
    if (absBigInt(remaining - lines) > absBigInt(funded - lines)) {
      return `Cannot merge ${loserShortcode} into ${keeperShortcode}: ${row.shortcode}'s lines total ${formatCurrency(minorToMoney(lines))}, and without ${loserShortcode} it would be funded ${formatCurrency(minorToMoney(remaining))}. Both charges look real.`;
    }
  }
  return null;
}

async function dedupeDuplicateAllocationsOnKeeper(
  tx: Database,
  keepId: FinancialTransactionId,
  loserId: FinancialTransactionId,
  keeperAllocs: readonly AllocationDbRow[],
  loserAllocs: readonly AllocationDbRow[],
  actor: ActorContext,
): Promise<void> {
  const loserByPurchase = new Map(
    loserAllocs.map((row) => [row.purchaseId, row]),
  );
  await commitSettlementAllocations(
    tx,
    [
      {
        transactionId: keepId,
        next: keeperAllocs.map((keeperAlloc) => ({
          purchaseId: keeperAlloc.purchaseId,
          amountMinor: keeperAlloc.amountMinor,
          confirmsMerchant:
            keeperAlloc.confirmsMerchant ||
            (loserByPurchase.get(keeperAlloc.purchaseId)?.confirmsMerchant ??
              false),
        })),
      },
      {
        transactionId: loserId,
        next: [],
      },
    ],
    actor,
    {
      merchantConfirmation: "explicit",
      acknowledgeSettlementConflicts: true,
    },
  );
}

/**
 * Member-facing merge of duplicate FinancialTransactions under `withMoneyLock`.
 *
 * All-or-nothing in a single transaction:
 * 1. Validates each (keeper, loser) pair with twin rules + status + ≤7-day window.
 * 2. Reconciles allocations (moves unallocated keeper's, dedupes same-Purchase,
 *    or safely folds different Purchases via `mergePurchases` preferring the
 *    itemized Purchase and refusing cross-vendor or both-itemized pairs).
 * 3. Repoints compatible LedgerTransfer evidence (clearing loser first to honor
 *    the partial unique index) or refuses conflicting transfers.
 * 4. Delegates to `mergeTwinFinancialTransactions` for soft-delete, redirect,
 *    STR/Expense repointing, NeedsYou dismissal, and audit trail.
 */
export async function mergeFinancialTransactionsCore(
  db: Database,
  input: MergeFinancialTransactionsInput,
  actor: ActorContext,
  options?: { preserveLikelyDuplicates?: boolean },
): Promise<{
  keepEntityId: FinancialTransactionId;
  mergeSummary: MergeFinancialTransactionsOut["mergeSummary"];
  receiptId: string;
}> {
  return withMoneyLock(db, async (tx) => {
    const { keepId, loserIds } = await resolveMergeTargets(tx, {
      entity: "financialTransaction",
      keepId: input.keepId,
      mergeIds: input.mergeIds,
    });

    const { receiptId, value } = await withWriteReceipt(
      tx,
      {
        entityKind: "financialTransaction",
        survivorId: keepId,
        donorIds: loserIds,
        actor,
      },
      () =>
        withInTransactionForeignPurchaseFx(tx, actor, async () => {
          const q = repositoryQueries(tx);
          const deletedIds: FinancialTransactionShortcode[] = [];
          const foldedPurchases: Array<{
            keepId: PurchaseShortcode;
            deletedId: PurchaseShortcode;
          }> = [];
          let repointedAllocations = 0;
          let repointedSourceRecords = 0;
          let repointedExpenses = 0;
          let repointedTransfers = 0;
          let postedKeeperKind: TransactionRow["kind"] | undefined;

          for (const loserId of loserIds) {
            // Re-read keeper each iteration so multi-loser merges see updated
            // allocations, ledgerTransferId, and enriched metadata.
            // includes-deleted: explicit live check reports missing vs deleted cleanly.
            const rows = await q
              .select()
              .from(financialTransaction)
              .where(inArray(financialTransaction.id, [keepId, loserId]));

            const keeper = rows.find((r) => r.id === keepId);
            const loser = rows.find((r) => r.id === loserId);
            if (!keeper || !loser) {
              throw createAppError(
                "REFERENCED_RECORD_MISSING",
                "One or both financial transactions were not found.",
              );
            }

            const [allocations, transferShortcodes, bookedExpenses] =
              await Promise.all([
                q
                  .select()
                  .from(financialTransactionAllocation)
                  .where(
                    and(
                      inArray(financialTransactionAllocation.transactionId, [
                        keepId,
                        loserId,
                      ]),
                      notDeleted(financialTransactionAllocation),
                    ),
                  ),
                loadTransferShortcodes(tx, [
                  keeper.ledgerTransferId,
                  loser.ledgerTransferId,
                ]),
                q
                  .selectDistinct({ code: expense.bookingTransactionCode })
                  .from(expense)
                  .where(
                    and(
                      inArray(expense.bookingTransactionCode, [
                        keeper.shortcode,
                        loser.shortcode,
                      ]),
                      notDeleted(expense),
                    ),
                  ),
              ]);

            const keeperAllocs = allocations.filter(
              (a) => a.transactionId === keepId,
            );
            const loserAllocs = allocations.filter(
              (a) => a.transactionId === loserId,
            );
            const bookedCodes = new Set(
              bookedExpenses.flatMap((row) => (row.code ? [row.code] : [])),
            );

            const validation = validateMemberFinancialTransactionPair({
              keeper,
              loser,
              keeperAllocationCount: keeperAllocs.length,
              loserAllocationCount: loserAllocs.length,
              keeperHasBookedExpenses: bookedCodes.has(keeper.shortcode),
              loserHasBookedExpenses: bookedCodes.has(loser.shortcode),
              transferShortcodes,
            });
            if (!validation.ok) {
              throw createAppError(validation.code, validation.message);
            }

            const now = new Date();

            // Reconcile allocations when both sides are allocated.
            const movedPurchaseIdsToTouch: PurchaseId[] = [];
            if (keeperAllocs.length === 0 && loserAllocs.length > 0) {
              movedPurchaseIdsToTouch.push(
                ...loserAllocs.map((a) => a.purchaseId),
              );
            } else if (keeperAllocs.length > 0 && loserAllocs.length > 0) {
              const purchasesById = await loadPurchasesForFold(tx, [
                ...keeperAllocs.map((a) => a.purchaseId),
                ...loserAllocs.map((a) => a.purchaseId),
              ]);
              const plan = planAllocationReconciliation({
                keeperShortcode: keeper.shortcode,
                loserShortcode: loser.shortcode,
                keeperAllocs,
                loserAllocs,
                purchasesById,
              });

              if (plan.kind === "refuse") {
                throw createAppError(plan.code, plan.message);
              }

              if (plan.kind === "same_purchase_dedupe") {
                const needed = await copyAllocationStillNeeded(
                  tx,
                  loserId,
                  loser.shortcode,
                  keeper.shortcode,
                );
                if (needed)
                  throw createAppError("CONSTRAINT_VIOLATION", needed);
                await dedupeDuplicateAllocationsOnKeeper(
                  tx,
                  keepId,
                  loserId,
                  keeperAllocs,
                  loserAllocs,
                  actor,
                );
              } else if (plan.kind === "fold_purchases") {
                const { survivingPurchase, foldedPurchase } = plan;
                // A replaceable bank lump on the folded Purchase that holds just this
                // charge (or the survivor's whole total) is money the survivor
                // already counts through the twin: retire it before folding.
                const foldedChargeMinor = [...keeperAllocs, ...loserAllocs]
                  .filter((a) => a.purchaseId === foldedPurchase.id)
                  .reduce((sum, a) => sum + a.amountMinor, 0n);
                await retireMatchingBankLumpBeforeFold(
                  tx,
                  survivingPurchase.id,
                  foldedPurchase.id,
                  actor,
                  {
                    allowUnitemizedSurvivor: true,
                    matchTotalMinor: foldedChargeMinor,
                  },
                );

                await mergePurchases(
                  tx,
                  {
                    keepId: survivingPurchase.shortcode,
                    mergeIds: [foldedPurchase.shortcode],
                  },
                  actor,
                );
                foldedPurchases.push({
                  keepId: survivingPurchase.shortcode,
                  deletedId: foldedPurchase.shortcode,
                });

                // Reload live allocations after the fold: both keeper and loser are
                // now allocated to survivingPurchase, so dedupe loser's slice.
                const postFoldAllocs = await q
                  .select()
                  .from(financialTransactionAllocation)
                  .where(
                    and(
                      inArray(financialTransactionAllocation.transactionId, [
                        keepId,
                        loserId,
                      ]),
                      notDeleted(financialTransactionAllocation),
                    ),
                  );
                const needed = await copyAllocationStillNeeded(
                  tx,
                  loserId,
                  loser.shortcode,
                  keeper.shortcode,
                );
                if (needed)
                  throw createAppError("CONSTRAINT_VIOLATION", needed);
                await dedupeDuplicateAllocationsOnKeeper(
                  tx,
                  keepId,
                  loserId,
                  postFoldAllocs.filter((a) => a.transactionId === keepId),
                  postFoldAllocs.filter((a) => a.transactionId === loserId),
                  actor,
                );
              }
            }

            // Repoint compatible LedgerTransfer evidence before twin merge.
            // Clear loser.ledgerTransferId first to vacate the partial unique index
            // (FinancialTransaction_ledgerTransferId_{positive,negative}_evidence_key)
            // before setting keeper.ledgerTransferId.
            if (loser.ledgerTransferId !== null) {
              const transferId = loser.ledgerTransferId;
              await q
                .update(financialTransaction)
                .set({ ledgerTransferId: null, updatedAt: now })
                .where(eq(financialTransaction.id, loserId));

              const transferAudits: AuditEntryInput[] = [
                {
                  entityKind: "financialTransaction",
                  entityId: loserId,
                  action: "update",
                  changes: {
                    ledgerTransferId: { from: transferId, to: null },
                  },
                },
              ];

              if (keeper.ledgerTransferId === null) {
                await q
                  .update(financialTransaction)
                  .set({ ledgerTransferId: transferId, updatedAt: now })
                  .where(eq(financialTransaction.id, keepId));
                transferAudits.push({
                  entityKind: "financialTransaction",
                  entityId: keepId,
                  action: "update",
                  changes: {
                    ledgerTransferId: { from: null, to: transferId },
                  },
                });
                await touchUpdatedAt(tx, ledgerTransfer, [transferId]);
                repointedTransfers += 1;
              }

              await logAuditEntries(tx, actor, transferAudits);
            }

            const twinResult = await mergeTwinFinancialTransactions(
              tx,
              keepId,
              loserId,
              actor,
              {
                allowKeeperTransferEvidence: true,
                skipDownstream: true,
                preserveLikelyDuplicates: options?.preserveLikelyDuplicates,
              },
            );
            if (twinResult.promotedToPosted) postedKeeperKind = keeper.kind;

            if (movedPurchaseIdsToTouch.length > 0) {
              await touchUpdatedAt(tx, purchase, movedPurchaseIdsToTouch);
            }

            deletedIds.push(
              parseShortcodeFor(
                "financialTransaction",
                twinResult.loserShortcode,
              ),
            );
            repointedAllocations += twinResult.repointedAllocations;
            repointedSourceRecords += twinResult.repointedSourceRecords;
            repointedExpenses += twinResult.repointedExpenses;
          }

          // Finish folding every twin before reconciliation can change allocations.
          if (postedKeeperKind) {
            await runDownstreamConvergence(
              tx,
              { id: keepId, kind: postedKeeperKind },
              actor,
            );
            await snapAllocatedForeignPurchasesAfterCommit(tx, keepId);
          }

          return {
            keepEntityId: keepId,
            mergeSummary: {
              keepId: input.keepId,
              deletedIds,
              merged: deletedIds.length,
              foldedPurchases,
              repointedAllocations,
              repointedSourceRecords,
              repointedExpenses,
              repointedTransfers,
            },
          };
        }),
    );
    return { ...value, receiptId };
  });
}

/** Ends a merge preview: runs the real merge path, then rolls back. */
class DryRunRollback extends Error {
  constructor(readonly summary: MergeFinancialTransactionsOut["mergeSummary"]) {
    super("Dry-run merge preview rollback");
  }
}

const PREVIEW_ROLLBACK_KEY = "financial-transaction:merge-preview-rollback";

/**
 * Read-only merge preview for `entity_read.preview` and `entity.mergePreview`.
 * Executes `mergeFinancialTransactionsCore` inside a rolled-back transaction so
 * the preview cannot drift from the writer.
 */
export async function previewFinancialTransactionMerge(
  db: Database,
  input: MergeFinancialTransactionsInput,
  actor: ActorContext = systemActor(),
): Promise<FinancialTransactionMergePreviewOut> {
  // A savepoint would leave the commit-time checks and the derived-data wakeup
  // to the caller's transaction, so the preview only runs in its own.
  if ("rollback" in repositoryQueries(db))
    throw new Error("A merge preview must open its own transaction.");
  try {
    await withAuditReceipts(() =>
      collectForeignPurchaseFxSnaps(() =>
        repositoryTransactionDatabase(db, async (txDb) => {
          const { mergeSummary } = await mergeFinancialTransactionsCore(
            txDb,
            input,
            actor,
          );
          // Roll back at the end of the "validation" phase, after deferred
          // checks such as Purchase vendor/order identity have run.
          if (
            !repositoryTryEnrollBeforeCommitValidation(txDb, {
              key: PREVIEW_ROLLBACK_KEY,
              items: [mergeSummary],
              flush: () => Promise.reject(new DryRunRollback(mergeSummary)),
            })
          )
            throw new Error("Merge preview has no commit to stop.");
        }),
      ),
    );
    throw new Error("Financial transaction merge preview failed to roll back.");
  } catch (error) {
    if (error instanceof DryRunRollback) {
      return {
        keepId: input.keepId,
        mergeIds: [...input.mergeIds],
        canProceed: true,
        blockers: [],
        plannedPurchaseFolds: error.summary.foldedPurchases.map(
          ({ keepId, deletedId }) => ({
            keepId,
            mergeId: deletedId,
          }),
        ),
        repointedAllocations: error.summary.repointedAllocations,
        repointedSourceRecords: error.summary.repointedSourceRecords,
        repointedExpenses: error.summary.repointedExpenses,
        repointedTransfers: error.summary.repointedTransfers,
      };
    }

    const refusal = appErrorFromUnknown(error) ?? translateDatabaseError(error);
    if (refusal && isExpectedAppError(refusal)) {
      return {
        keepId: input.keepId,
        mergeIds: [...input.mergeIds],
        canProceed: false,
        blockers: [refusal.message],
        plannedPurchaseFolds: [],
        repointedAllocations: 0,
        repointedSourceRecords: 0,
        repointedExpenses: 0,
        repointedTransfers: 0,
      };
    }

    throw error;
  }
}

/**
 * Advisory blockers for `entity.mergePreview` (`EntityMergePort.blockers`).
 */
export async function previewFinancialTransactionMergeBlockers(
  db: Database,
  input: MergeFinancialTransactionsInput,
  actor: ActorContext = systemActor(),
): Promise<string[]> {
  const preview = await previewFinancialTransactionMerge(db, input, actor);
  return preview.blockers;
}
