import { type EntityId, type LedgerPartyId } from "@cubby/schemas/identifiers";

import { sameLineTitle } from "~/domains/purchase-money/server/policy/import-lines";
import { canonicalOrderId } from "~/domains/purchase-money/server/policy/order-identity";

export type PurchaseEnrichmentExisting = {
  orderId: string | null;
  statedTotal: bigint | null;
  vendorAccountId: EntityId<"vendorAccount"> | null;
  date: string | null;
  purchaserOverrideId: LedgerPartyId | null;
  sourceCurrency: string | null;
  sourceStatedTotalMinor: number | null;
};

export type PurchaseEnrichmentIncoming = {
  authority: "bank" | "order";
  orderId?: string | null;
  statedTotal?: bigint | null;
  vendorAccountId?: EntityId<"vendorAccount"> | null;
  date?: string | null;
  purchaserOverrideId?: LedgerPartyId | null;
  sourceCurrency?: string | null;
  sourceStatedTotalMinor?: number | null;
};

export type PurchaseEnrichmentPatch = {
  orderId?: string;
  statedTotal?: bigint;
  vendorAccountId?: EntityId<"vendorAccount">;
  date?: string;
  purchaserOverrideId?: LedgerPartyId;
  sourceCurrency?: string;
  sourceStatedTotalMinor?: number | null;
  fxStatus?: "estimated";
};

/**
 * Computes the additive-only enrichment patch for an existing Purchase.
 * Enforces ADR 0036 immutable accepted history:
 * - Bank-authority updates NEVER modify `orderId`, `statedTotal`, or `vendorAccountId`.
 * - Non-null `orderId`, `statedTotal`, `vendorAccountId`, `date`, or `purchaserOverrideId`
 *   are NEVER overwritten with null or lower-authority values.
 */
export function planPurchaseEnrichment(
  existing: PurchaseEnrichmentExisting,
  incoming: PurchaseEnrichmentIncoming,
): PurchaseEnrichmentPatch {
  const patch: PurchaseEnrichmentPatch = {};
  if (incoming.authority === "order") {
    const cleanOrderId = canonicalOrderId(incoming.orderId ?? null);
    if (existing.orderId === null && cleanOrderId !== null) {
      patch.orderId = cleanOrderId;
    }
    if (
      existing.statedTotal === null &&
      incoming.statedTotal !== null &&
      incoming.statedTotal !== undefined
    ) {
      patch.statedTotal = incoming.statedTotal;
    }
    if (
      existing.vendorAccountId === null &&
      incoming.vendorAccountId !== null &&
      incoming.vendorAccountId !== undefined
    ) {
      patch.vendorAccountId = incoming.vendorAccountId;
    }
    if (
      existing.sourceCurrency === null &&
      incoming.sourceCurrency !== null &&
      incoming.sourceCurrency !== undefined
    ) {
      patch.sourceCurrency = incoming.sourceCurrency;
      patch.sourceStatedTotalMinor = incoming.sourceStatedTotalMinor ?? null;
      patch.fxStatus = "estimated";
    }
  }
  if (
    existing.date === null &&
    incoming.date !== null &&
    incoming.date !== undefined
  ) {
    patch.date = incoming.date;
  }
  if (
    existing.purchaserOverrideId === null &&
    incoming.purchaserOverrideId !== null &&
    incoming.purchaserOverrideId !== undefined
  ) {
    patch.purchaserOverrideId = incoming.purchaserOverrideId;
  }
  return patch;
}

/**
 * Structural guard: NEVER insert a lump `lineBasis = 'allocation'` Expense
 * onto a Purchase that already has live `lineBasis = 'item_line'` Expenses.
 */
export function canInsertAllocationExpense(
  liveExpenses: readonly { lineBasis: string }[],
): boolean {
  return !liveExpenses.some((line) => line.lineBasis === "item_line");
}

/**
 * Reconciles recorded adjustment Expenses (tax, shipping, discounts) against
 * a refined source's adjustment lines. A recorded line with the same kind,
 * title and amount is kept as is, so re-running a refinement never deletes
 * and recreates an identical line (and never drops its booking code).
 */
export function planAdjustmentRefinement<
  Id extends string,
  Line extends { title: string; amountMinor: bigint | null; lineKind: string },
>(
  existing: readonly {
    id: Id;
    name: string;
    cost: bigint | null;
    lineKind: string;
  }[],
  refined: readonly Line[],
) {
  const used = new Set<Id>();
  const kept: Array<{ expenseId: Id; line: Line }> = [];
  const inserted: Line[] = [];
  for (const line of refined) {
    const match = existing.find(
      (e) =>
        !used.has(e.id) &&
        e.lineKind === line.lineKind &&
        e.cost === line.amountMinor &&
        sameLineTitle(e.name, line.title),
    );
    if (match) {
      used.add(match.id);
      kept.push({ expenseId: match.id, line });
    } else {
      inserted.push(line);
    }
  }
  return {
    kept,
    removedIds: existing.filter((e) => !used.has(e.id)).map((e) => e.id),
    inserted,
  };
}

export type BankLumpExpenseCheck = {
  id: string;
  cost: bigint | null;
  lineBasis: string;
  lineKind: string;
  economicRole: string;
  productId: string | null;
  projectId: string | null;
};

/**
 * Whether a Purchase holds only a single un-edited lump bank allocation Expense
 * that may be replaced cleanly when an itemized order observation arrives.
 */
export function isReplaceableBankLumpPurchase(
  expenses: readonly BankLumpExpenseCheck[],
  memberEditedExpenseIds: ReadonlySet<string>,
): boolean {
  if (expenses.length !== 1) return false;
  const [lump] = expenses;
  if (!lump) return false;
  return (
    lump.lineBasis === "allocation" &&
    (lump.economicRole === "vendor" || lump.economicRole === "reimbursement") &&
    lump.lineKind === "principal" &&
    lump.productId === null &&
    lump.projectId === null &&
    !memberEditedExpenseIds.has(lump.id)
  );
}

/**
 * Verifies exact money conservation before replacing a bank lump Expense with
 * itemized order Expenses. Hard contradictions return `{ ok: false }` so callers
 * surface them to Problems instead of silently overwriting accepted money.
 */
export function checkLumpReplacementConservation(input: {
  lumpCostMinor: bigint | null;
  settledAllocationsMinor: bigint;
  orderTotalMinor: bigint | null;
  newLineAmountsMinor: readonly (bigint | null)[];
  /**
   * Positive stored-value tender on a split-tender receipt whose card residual
   * matches the bank lump (`lump + storedValue === orderTotal`).
   */
  storedValueMinor?: bigint;
}):
  | { ok: true; totalMinor: bigint | null }
  | {
      ok: false;
      reason: string;
      expectedMinor: bigint | null;
      actualMinor: bigint | null;
    } {
  if (input.newLineAmountsMinor.length === 0) {
    return {
      ok: false,
      reason: "no_itemized_lines",
      expectedMinor: input.lumpCostMinor,
      actualMinor: null,
    };
  }
  const allPriced = input.newLineAmountsMinor.every((amt) => amt !== null);
  if (!allPriced) {
    return {
      ok: false,
      reason: "unpriced_itemized_lines",
      expectedMinor: input.lumpCostMinor,
      actualMinor: null,
    };
  }
  const linesSum = input.newLineAmountsMinor.reduce<bigint>(
    (sum, amt) => sum + (amt ?? 0n),
    0n,
  );
  const storedValueMinor = input.storedValueMinor ?? 0n;
  if (input.orderTotalMinor !== null && linesSum !== input.orderTotalMinor) {
    return {
      ok: false,
      reason: "lines_sum_differs_from_order_total",
      expectedMinor: input.orderTotalMinor,
      actualMinor: linesSum,
    };
  }
  if (
    input.lumpCostMinor !== null &&
    linesSum !== input.lumpCostMinor + storedValueMinor
  ) {
    return {
      ok: false,
      reason: "lines_sum_differs_from_lump_expense",
      expectedMinor: input.lumpCostMinor + storedValueMinor,
      actualMinor: linesSum,
    };
  }
  if (
    input.settledAllocationsMinor !== 0n &&
    linesSum !== input.settledAllocationsMinor + storedValueMinor
  ) {
    return {
      ok: false,
      reason: "lines_sum_differs_from_settled_bank_charge",
      expectedMinor: input.settledAllocationsMinor + storedValueMinor,
      actualMinor: linesSum,
    };
  }
  return { ok: true, totalMinor: linesSum };
}
