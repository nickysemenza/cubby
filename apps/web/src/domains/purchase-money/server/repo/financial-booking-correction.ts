import type { ActorContext } from "@cubby/schemas/context";
import {
  financialBookingCorrectionInput,
  financialBookingCorrectionPreview,
  financialBookingCorrectionResult,
  type FinancialBookingCorrectionInput,
  type FinancialBookingCorrectionPreview,
} from "@cubby/schemas/financial-booking";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { cents } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import {
  deleteExpenses,
  updateExpenses,
} from "~/domains/expense/server/repo/crud";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { allocationDollars } from "~/domains/financial-transaction/server/repo/allocation-money";
import { updateFinancialTransaction } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { transactionDollars } from "~/domains/financial-transaction/server/repo/transaction-money";
import {
  readLedgerTransfer,
  updateLedgerTransfer,
} from "~/domains/ledger-transfer/server/repo/ledger-transfer";
import { loadFinancialBookingLineage } from "~/domains/purchase-money/server/repo/financial-booking";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  financialTransaction,
  financialTransactionAllocation,
  project,
  purchase,
  spendingCategory,
} from "~/server/db/schema";
import { constraintViolation } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

async function reimbursementDestination(
  db: Database,
  purchaseCode: Extract<
    FinancialBookingCorrectionInput["action"],
    { kind: "attach_reimbursement" }
  >["purchaseId"],
  amount: number,
  lineage: Awaited<ReturnType<typeof loadFinancialBookingLineage>>,
) {
  let projectName: string | null = null;
  if (
    amount >= 0 ||
    lineage.lines.some((line) => line.economicRole !== "reimbursement")
  )
    return constraintViolation(
      "Only reimbursement credits can move to the original Purchase.",
    );
  const purchaseId = await resolveOrThrow(db, "purchase", purchaseCode);
  const [target] = await getDb(db)
    .select()
    .from(purchase)
    .where(and(eq(purchase.id, purchaseId), notDeleted(purchase)))
    .limit(1);
  if (!target)
    return constraintViolation("The original Purchase is no longer live.");
  const spendingCategoryId = target.spendingCategoryId;
  const category = spendingCategoryId
    ? (
        await getDb(db)
          .select()
          .from(spendingCategory)
          .where(
            and(
              eq(spendingCategory.id, spendingCategoryId),
              notDeleted(spendingCategory),
            ),
          )
          .limit(1)
      )[0]
    : null;
  const categoryName = category?.name ?? null;
  const categoryId = category
    ? parseShortcodeFor("spendingCategory", category.shortcode)
    : null;
  const categoryEmoji = category?.emoji ?? null;
  let trade = target.defaultTrade;
  if (target.defaultProjectId) {
    const [defaultProject] = await getDb(db)
      .select()
      .from(project)
      .where(and(eq(project.id, target.defaultProjectId), notDeleted(project)))
      .limit(1);
    projectName = defaultProject?.name ?? null;
    trade ??= defaultProject?.defaultTrade ?? null;
  }
  const targetName = target.displayLabel ?? target.orderId ?? target.shortcode;
  return {
    target,
    targetName,
    categoryId,
    categoryName,
    categoryEmoji,
    projectName,
    trade,
  };
}
export async function previewFinancialBookingCorrection(
  db: Database,
  raw: FinancialBookingCorrectionInput,
) {
  const input = financialBookingCorrectionInput.parse(raw);
  const id = await resolveOrThrow(
    db,
    "financialTransaction",
    input.transactionId,
  );
  const row = await getDb(db)
    .select()
    .from(financialTransaction)
    .where(
      and(eq(financialTransaction.id, id), notDeleted(financialTransaction)),
    )
    .limit(1)
    .then(([row]) => (row ? transactionDollars(row) : row));
  if (!row || row.status !== "posted" || row.ledgerTransferId)
    return constraintViolation(
      "Choose a live posted booking before correcting it.",
    );
  const lineage = await loadFinancialBookingLineage(db, input.transactionId);
  if (lineage.sourceClaims.length > 0)
    return constraintViolation(
      "This Expense has source claims that require individual review.",
    );
  if (
    !lineage.lines.length ||
    lineage.lines.some(
      (line) =>
        line.future ||
        line.cost === null ||
        line.lineBasis !== "allocation" ||
        line.productId !== null,
    )
  )
    return constraintViolation(
      "Only reviewed aggregate bookings can be corrected here. Review edited or itemized Expenses individually.",
    );
  if (
    lineage.lines.reduce((sum, line) => sum + cents(line.cost ?? 0), 0) !==
    cents(row.amount)
  )
    return constraintViolation(
      "The booked Expense amount no longer matches its transaction.",
    );
  const originalFingerprint = digestValue(lineage);
  if (
    !row.bookingExpenseFingerprint ||
    row.bookingExpenseFingerprint !== originalFingerprint
  )
    return constraintViolation(
      "The original booking was edited. Review its Expense changes before correcting settlement.",
    );
  const allocations = await getDb(db)
    .select()
    .from(financialTransactionAllocation)
    .where(
      and(
        eq(financialTransactionAllocation.transactionId, id),
        notDeleted(financialTransactionAllocation),
      ),
    )
    .then((rows) => rows.map(allocationDollars));
  if (
    allocations.length !== 1 ||
    lineage.lines.some((line) => line.purchaseId !== allocations[0]?.purchaseId)
  )
    return constraintViolation("The original booking allocation changed.");
  let targetName: string;
  let categoryId: FinancialBookingCorrectionPreview["categoryId"] = null;
  let categoryName: string | null = null;
  let categoryEmoji: string | null = null;
  let projectName: string | null = null;
  let trade: FinancialBookingCorrectionPreview["trade"] = null;
  let target;
  if (input.action.kind === "attach_reimbursement") {
    const destination = await reimbursementDestination(
      db,
      input.action.purchaseId,
      row.amount,
      lineage,
    );
    ({
      target,
      targetName,
      categoryId,
      categoryName,
      categoryEmoji,
      projectName,
      trade,
    } = destination);
  } else {
    target = await readLedgerTransfer(db, input.action.transferId);
    if (!target)
      return constraintViolation("The selected transfer is no longer live.");
    if (cents(target.amount) !== cents(Math.abs(row.amount)))
      return constraintViolation(
        "The transfer amount must match the transaction.",
      );
    targetName = `${target.fromPartyName} → ${target.toPartyName}`;
  }
  const snapshot = digestValue({
    input,
    row,
    lineage,
    allocations,
    target,
  });
  return financialBookingCorrectionPreview.parse({
    ...input,
    snapshot,
    targetName,
    categoryId,
    categoryName,
    categoryEmoji,
    projectName,
    trade,
    amount: row.amount,
    lines: lineage.lines.map((line) => ({
      expenseId: parseShortcodeFor("expense", line.shortcode),
      title: line.name,
      amount: line.cost,
      notes: line.notes,
    })),
  });
}
export async function commitFinancialBookingCorrection(
  db: Database,
  review: FinancialBookingCorrectionPreview,
  actor: ActorContext,
) {
  return withMoneyLock(db, async (txDb) => {
    const decisionDigest = digestValue(
      financialBookingCorrectionPreview.parse(review),
    );
    const transactionId = await resolveOrThrow(
      txDb,
      "financialTransaction",
      review.transactionId,
    );
    const current = await getDb(txDb)
      .select()
      .from(financialTransaction)
      .where(
        and(
          eq(financialTransaction.id, transactionId),
          notDeleted(financialTransaction),
        ),
      )
      .limit(1)
      .then(([row]) => (row ? transactionDollars(row) : row));
    if (current?.bookingCorrectionReceipt) {
      const receipt = z
        .object({
          digest: z.string(),
          result: financialBookingCorrectionResult,
        })
        .parse(current.bookingCorrectionReceipt);
      if (receipt.digest === decisionDigest) return receipt.result;
      return constraintViolation(
        "This booking already has a different reviewed correction. Refresh its financial record.",
      );
    }

    const fresh = await previewFinancialBookingCorrection(txDb, review);
    if (
      JSON.stringify(fresh) !==
      JSON.stringify(financialBookingCorrectionPreview.parse(review))
    )
      return constraintViolation(
        "The correction changed after review. Preview it again.",
      );
    const id = await resolveOrThrow(
      txDb,
      "financialTransaction",
      review.transactionId,
    );
    if (review.action.kind === "attach_reimbursement") {
      const { purchaseId } = review.action;
      await updateExpenses(
        txDb,
        review.lines.map((line) => ({
          id: line.expenseId,
          data: { purchaseId },
        })),
        actor,
      );
      await updateFinancialTransaction(
        txDb,
        review.transactionId,
        {
          allocations: [
            { purchaseId: review.action.purchaseId, amount: review.amount },
          ],
        },
        actor,
      );
      await getDb(txDb)
        .update(financialTransaction)
        .set({
          bookingExpenseFingerprint: digestValue(
            await loadFinancialBookingLineage(txDb, review.transactionId),
          ),
        })
        .where(eq(financialTransaction.id, id));
      const result = financialBookingCorrectionResult.parse({
        transactionId: review.transactionId,
        purchaseId: review.action.purchaseId,
        transferId: null,
        retiredExpenseIds: [],
      });
      await getDb(txDb)
        .update(financialTransaction)
        .set({
          bookingDecisionFingerprint: `corrected:${decisionDigest}`,
          bookingCorrectionReceipt: { digest: decisionDigest, result },
        })
        .where(eq(financialTransaction.id, id));
      return result;
    }
    const target = await readLedgerTransfer(txDb, review.action.transferId);
    if (!target)
      return constraintViolation("The selected transfer is no longer live.");
    await deleteExpenses(
      txDb,
      review.lines.map((line) => line.expenseId),
      actor,
    );
    await updateFinancialTransaction(
      txDb,
      review.transactionId,
      { allocations: [], kind: "account_transfer" },
      actor,
    );
    await updateLedgerTransfer(
      txDb,
      review.action.transferId,
      {
        evidenceTransactionIds: [
          ...target.evidenceTransactionIds.filter(
            (code) => code !== review.transactionId,
          ),
          review.transactionId,
        ],
      },
      actor,
    );
    const result = financialBookingCorrectionResult.parse({
      transactionId: review.transactionId,
      purchaseId: null,
      transferId: review.action.transferId,
      retiredExpenseIds: review.lines.map((line) => line.expenseId),
    });
    await getDb(txDb)
      .update(financialTransaction)
      .set({
        bookingDecisionFingerprint: `corrected:${decisionDigest}`,
        bookingCorrectionReceipt: { digest: decisionDigest, result },
      })
      .where(eq(financialTransaction.id, id));
    return result;
  });
}
