import type { ActorContext } from "@cubby/schemas/context";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import { inArray } from "drizzle-orm";

import { isReplaceableBankLumpPurchase } from "~/domains/purchase-money/server/policy/order-enrichment";
import { sumMinor } from "~/domains/purchase-money/server/policy/order-match";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense } from "~/server/db/schema";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

import { readExpensesOf, softDeleteEntityRows } from "./reconcile-core";
import { loadProtectedExpenseIds } from "./reconcile-decisions";

type RetireBankLumpOptions = {
  allowUnitemizedSurvivor?: boolean;
  /**
   * Also retire the lump when its total equals this amount: the money of a
   * duplicated charge the keeper already counts.
   */
  matchTotalMinor?: bigint;
};

/**
 * Soft-deletes a matching un-edited bank-lump `allocation` Expense on `loserId`
 * before folding `loserId` into an itemized `keeperId` so merging a bank lump
 * into an itemized Purchase preserves money conservation without double-counting.
 */
export async function retireMatchingBankLumpBeforeFold(
  tx: Database,
  keeperId: PurchaseId,
  loserId: PurchaseId,
  actor: ActorContext,
  options: RetireBankLumpOptions = {},
): Promise<void> {
  const q = repositoryQueries(tx);
  const liveExpenses = await readExpensesOf(q, [keeperId, loserId]);
  const keeperExpenses = liveExpenses.filter((e) => e.purchaseId === keeperId);
  const loserExpenses = liveExpenses.filter((e) => e.purchaseId === loserId);
  await retireMatchingBankLumpFromLoaded(
    tx,
    keeperExpenses,
    loserExpenses,
    actor,
    options,
  );
}

export async function retireMatchingBankLumpFromLoaded(
  tx: Database,
  keeperExpenses: readonly (typeof expense.$inferSelect)[],
  loserExpenses: readonly (typeof expense.$inferSelect)[],
  actor: ActorContext,
  options: RetireBankLumpOptions = {},
): Promise<boolean> {
  const keeperIsItemized = keeperExpenses.some(
    (e) => e.lineBasis === "item_line",
  );
  if (
    (!keeperIsItemized && !options.allowUnitemizedSurvivor) ||
    loserExpenses.length === 0
  )
    return false;

  const memberEditedIds = await loadProtectedExpenseIds(
    tx,
    loserExpenses.map((e) => e.id),
  );
  if (!isReplaceableBankLumpPurchase(loserExpenses, memberEditedIds))
    return false;
  const [loser] = loserExpenses;
  const loserRole = loser!.economicRole;
  const keeperTotal = sumMinor(
    keeperExpenses
      .filter(
        (e) => !e.future && e.economicRole === loserRole && e.cost !== null,
      )
      .map((e) => e.cost!),
  );
  const loserTotal = loser!.cost ?? 0n;
  if (keeperTotal !== loserTotal && loserTotal !== options.matchTotalMinor)
    return false;

  const q = repositoryQueries(tx);
  const now = new Date();
  const lumpIds = loserExpenses.map((e) => e.id);
  await q
    .update(expense)
    .set({ deletedAt: now, updatedAt: now })
    .where(inArray(expense.id, lumpIds));
  await softDeleteEntityRows(tx, "expense", lumpIds, now);
  await Promise.all(
    lumpIds.map((lumpId) =>
      logAuditEntry(tx, actor, {
        entityKind: "expense",
        entityId: lumpId,
        action: "update",
        changes: {
          deletedAt: { from: null, to: now.toISOString() },
        },
      }),
    ),
  );
  return true;
}
