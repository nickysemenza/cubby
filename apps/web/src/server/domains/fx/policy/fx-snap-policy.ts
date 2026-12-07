import { allocateProportionalMinor, sourceMinorToMajor } from "@cubby/shared";

/**
 * How a foreign-currency Purchase's USD figures follow its money: the posted
 * charge settles them, a pending charge estimates them, and otherwise the ECB
 * reference rate estimates them. Pure and deterministic; the repo applies it.
 */

type FxStatus = "estimated" | "settled" | "manual";

export interface FxSnapPurchase {
  sourceCurrency: string | null;
  sourceStatedTotalMinor: number | null;
  statedTotalMinor: bigint | null;
  fxStatus: FxStatus | null;
  fxRate: number | null;
  fxRateDate: string | null;
}

export interface FxSnapExpense {
  id: string;
  sourceCurrency: string | null;
  sourceCostMinor: number | null;
  costMinor: bigint | null;
  lineKind: string;
  lineBasis: string;
  productId: string | null;
  /**
   * A USD `allocation` lump nothing else holds onto (no source claim, no
   * attachment): itemized foreign lines may replace it.
   */
  canRetireLump: boolean;
}

export interface FxSnapAllocation {
  amountMinor: bigint;
  transactionStatus: string;
  transactionKind: string;
}

export interface FxSnapInput {
  purchase: FxSnapPurchase;
  expenses: readonly FxSnapExpense[];
  allocations: readonly FxSnapAllocation[];
  ecbReference: { rate: number; rateDate: string } | null;
}

export interface FxSnapPlan {
  statedTotalMinor: bigint;
  fxStatus: Exclude<FxStatus, "manual">;
  fxRate: number;
  fxRateDate: string | null;
  expenseUpdates: { id: string; costMinor: bigint }[];
  /** Redundant USD lumps the priced foreign lines replace. */
  retireExpenseIds: string[];
}

/** Charge kinds whose amount is the foreign principal (refunds and fees are not). */
const PRINCIPAL_KINDS = new Set(["purchase", "adjustment"]);
const PENDING_STATUSES = new Set(["pending", "observed"]);

const abs = (value: bigint) => (value < 0n ? -value : value);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

/**
 * A partial settlement (a test transfer, one installment) is not the whole
 * price: an actual charge only snaps when it lands within ±15% (at least
 * $1.00) of the reference estimate.
 */
export const isWithinSanityBand = (actual: bigint, estimated: bigint) =>
  estimated > 0n &&
  abs(actual - estimated) <= max(100n, (estimated * 15n + 50n) / 100n);

const sumAllocations = (
  allocations: readonly FxSnapAllocation[],
  statuses: (status: string) => boolean,
  kinds: (kind: string) => boolean,
) =>
  allocations
    .filter(
      (row) => statuses(row.transactionStatus) && kinds(row.transactionKind),
    )
    .reduce((sum, row) => sum + row.amountMinor, 0n);

/** The settled principal in `allocations` matching `statuses`, net of USD-native fees. */
const principalFor = (
  allocations: readonly FxSnapAllocation[],
  statuses: (status: string) => boolean,
  usdNativeFeeMinor: bigint,
) => {
  const principal = sumAllocations(allocations, statuses, (kind) =>
    PRINCIPAL_KINDS.has(kind),
  );
  // A USD fee Expense is inside the principal charge unless a separate `fee`
  // transaction already carries it; only the uncovered part comes off.
  const separateFees = sumAllocations(
    allocations,
    statuses,
    (kind) => kind === "fee",
  );
  return principal - max(0n, usdNativeFeeMinor - max(0n, separateFees));
};

/** An auto-booked USD aggregate standing in for the whole order's principal. */
const isUsdLump = (expense: FxSnapExpense) =>
  expense.lineBasis === "allocation" &&
  expense.lineKind === "principal" &&
  expense.sourceCostMinor === null &&
  expense.productId === null &&
  expense.costMinor !== null;

const sameRate = (a: number | null, b: number) =>
  a !== null && Math.abs(a - b) <= Math.abs(b) * 1e-12;

export function planForeignPurchaseFxSnap(
  input: FxSnapInput,
): FxSnapPlan | null {
  const { purchase, expenses, allocations, ecbReference } = input;
  const currency = purchase.sourceCurrency;
  if (currency === null || purchase.fxStatus === "manual") return null;

  const foreignExpenses = expenses.flatMap((expense) =>
    expense.sourceCurrency === currency && expense.sourceCostMinor !== null
      ? [{ ...expense, sourceCostMinor: expense.sourceCostMinor }]
      : [],
  );
  const foreignSourceTotalMinor =
    purchase.sourceStatedTotalMinor ??
    foreignExpenses.reduce((sum, expense) => sum + expense.sourceCostMinor, 0);
  if (foreignSourceTotalMinor <= 0) return null;
  const sourceMajor = sourceMinorToMajor(foreignSourceTotalMinor, currency);

  const usdNativeFeeMinor = expenses
    .filter(
      (expense) =>
        expense.sourceCostMinor === null &&
        expense.lineKind === "fee" &&
        expense.costMinor !== null,
    )
    .reduce((sum, expense) => sum + expense.costMinor!, 0n);

  const postedPrincipalMinor = principalFor(
    allocations,
    (status) => status === "posted",
    usdNativeFeeMinor,
  );
  const pendingPrincipalMinor = principalFor(
    allocations,
    (status) => PENDING_STATUSES.has(status),
    usdNativeFeeMinor,
  );
  const ecbEstimatedMinor = ecbReference
    ? BigInt(Math.round(sourceMajor * ecbReference.rate * 100))
    : null;
  const plausible = (actual: bigint) =>
    actual > 0n &&
    (ecbEstimatedMinor === null ||
      isWithinSanityBand(actual, ecbEstimatedMinor));

  // Pricing foreign item lines beside a USD lump would count the order twice.
  // A lump retires only when it is free to and the lines cover the whole
  // order; otherwise the lines stay unpriced and the lump keeps the spend.
  const usdLumps = foreignExpenses.length ? expenses.filter(isUsdLump) : [];
  const linesCoverOrder =
    foreignExpenses.reduce(
      (sum, expense) => sum + expense.sourceCostMinor,
      0,
    ) === foreignSourceTotalMinor;
  const retireLumps =
    usdLumps.length > 0 &&
    linesCoverOrder &&
    usdLumps.every((expense) => expense.canRetireLump);
  const priceLines = usdLumps.length === 0 || retireLumps;
  const retireExpenseIds = retireLumps
    ? usdLumps.map((expense) => expense.id)
    : [];

  let next: Omit<FxSnapPlan, "expenseUpdates" | "retireExpenseIds">;
  if (plausible(postedPrincipalMinor))
    next = {
      statedTotalMinor: postedPrincipalMinor,
      fxStatus: "settled",
      fxRate: Number(postedPrincipalMinor) / 100 / sourceMajor,
      fxRateDate: null,
    };
  else if (plausible(pendingPrincipalMinor))
    next = {
      statedTotalMinor: pendingPrincipalMinor,
      fxStatus: "estimated",
      fxRate: Number(pendingPrincipalMinor) / 100 / sourceMajor,
      fxRateDate: ecbReference?.rateDate ?? purchase.fxRateDate,
    };
  else if (ecbReference && ecbEstimatedMinor !== null && ecbEstimatedMinor > 0n)
    next = {
      statedTotalMinor: ecbEstimatedMinor,
      fxStatus: "estimated",
      fxRate: ecbReference.rate,
      fxRateDate: ecbReference.rateDate,
    };
  else return null;

  const weights = foreignExpenses.map((expense) =>
    BigInt(expense.sourceCostMinor),
  );
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0n);
  const shares =
    weightTotal === 0n || !priceLines
      ? []
      : allocateProportionalMinor(next.statedTotalMinor, weights);
  const expenseUpdates = shares.flatMap((costMinor, index) => {
    const expense = foreignExpenses[index]!;
    return expense.costMinor === costMinor
      ? []
      : [{ id: expense.id, costMinor }];
  });

  const unchanged =
    purchase.statedTotalMinor === next.statedTotalMinor &&
    purchase.fxStatus === next.fxStatus &&
    sameRate(purchase.fxRate, next.fxRate) &&
    purchase.fxRateDate === next.fxRateDate &&
    expenseUpdates.length === 0 &&
    retireExpenseIds.length === 0;
  return unchanged ? null : { ...next, expenseUpdates, retireExpenseIds };
}
