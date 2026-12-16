import type { ActorContext } from "@cubby/schemas/context";
import type { FinancialSettlementAllocationInput } from "@cubby/schemas/financial-booking";
import type { FinancialTransactionId } from "@cubby/schemas/identifiers";
import { cents } from "@cubby/schemas/values/money";
import { inArray } from "drizzle-orm";

import { updateFinancialTransaction } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { readAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import { transactionSettlementConflicts } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { convergeFinancialEvidence } from "~/domains/purchase-money/server/repo/financial-convergence";
import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { purchase } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Conflicts on purchases this proposal newly names, before the write. */
async function conflictsToAcknowledge(
  tx: DrizzleTransaction,
  transactionId: FinancialTransactionId,
  allocations: FinancialSettlementAllocationInput["allocations"],
  current: readonly { purchaseId: string }[],
) {
  const held = new Set(current.map((row) => row.purchaseId));
  const named = allocations
    .map((row) => row.purchaseId)
    .filter((code) => !held.has(code));
  if (named.length === 0) return [];
  const rows = await tx
    .select({ id: purchase.id, shortcode: purchase.shortcode })
    .from(purchase)
    .where(inArray(purchase.shortcode, named));
  const conflicts = await transactionSettlementConflicts(tx, {
    transactionId,
    purchaseIds: rows.map((row) => row.id),
  });
  return rows.flatMap((row) =>
    (conflicts.get(row.id) ?? []).map((kind) => ({
      purchaseCode: row.shortcode,
      kind,
    })),
  );
}

const canonicalAllocations = (
  rows: readonly {
    purchaseId: string;
    amount: number;
    confirmsMerchant?: boolean;
  }[],
  includeConfirmation = true,
) =>
  JSON.stringify(
    rows
      .map((row) => [
        row.purchaseId,
        cents(row.amount),
        includeConfirmation ? (row.confirmsMerchant ?? true) : null,
      ])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
  );

/** Compare the exact graph displayed at selection under the ordinary writer's
 * locks. A stale proposal cannot discard a newly accepted split edge. */
export async function applyFinancialSettlementAllocation(
  db: Database,
  input: FinancialSettlementAllocationInput,
  actor: ActorContext,
) {
  return withMoneyLock(db, async (txDb) =>
    withTransaction(txDb, async (tx) => {
      const id = await resolveOrThrow(
        txDb,
        "financialTransaction",
        input.transactionId,
      );

      const readCurrent = async () =>
        ((await readAllocations(tx, [id])).get(id) ?? []).map(
          ({ purchaseShortcode, amount, confirmsMerchant }) => ({
            purchaseId: purchaseShortcode,
            amount,
            confirmsMerchant,
          }),
        );
      const current = await readCurrent();
      if (
        canonicalAllocations(current) !==
        canonicalAllocations(input.priorAllocations)
      )
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Settlement allocations changed after this proposal. Review the current graph before saving; your draft has not been applied.",
        );
      if (actor.agentId?.startsWith("pi:")) {
        const result = await convergeFinancialEvidence(
          txDb,
          { transactionId: input.transactionId },
          actor,
        );
        const allocations = await readCurrent();
        if (
          result.status === "review_required" ||
          allocations.length !== 1 ||
          allocations[0]?.purchaseId !== input.allocations[0]?.purchaseId ||
          allocations[0]?.amount !== input.allocations[0]?.amount
        )
          throw createAppError(
            "MACHINERY_DECISION_NOT_OFFERED",
            "The settlement owner did not verify this allocation.",
          );
        return { transactionId: input.transactionId, allocations };
      }
      const note = input.acknowledgeConflicts?.note;
      const acknowledged = note
        ? await conflictsToAcknowledge(tx, id, input.allocations, current)
        : [];
      await updateFinancialTransaction(
        txDb,
        input.transactionId,
        { allocations: input.allocations },
        actor,
        { acknowledgeSettlementConflicts: note !== undefined },
      );
      if (note)
        for (const { purchaseCode, kind } of acknowledged)
          await setDataException(
            txDb,
            {
              entityId: purchaseCode,
              check:
                kind === "party"
                  ? "settlement_party_conflict"
                  : "settlement_tender_conflict",
              reason:
                kind === "party" ? "confirmed_shared_use" : "confirmed_tender",
              note,
            },
            actor,
          );
      const allocations = await readCurrent();
      if (
        canonicalAllocations(allocations, false) !==
        canonicalAllocations(input.allocations, false)
      )
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "The saved settlement allocations differ from the reviewed correction.",
        );
      return { transactionId: input.transactionId, allocations };
    }),
  );
}
