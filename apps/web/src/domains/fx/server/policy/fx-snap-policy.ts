import {
  allocateProportionalMinor,
  sourceMinorToMajor,
} from "@cubby/schemas/values/money";

/**
 * How a foreign-currency Purchase's USD figures follow its money: the posted
 * charge settles them, a pending charge estimates them, and otherwise the ECB
 * reference rate estimates them. Pure and deterministic; the repo applies it.
 *
 * Charge-side vs. refund-side split (`partitionExpensesBySide`):
 *   - Non-vendor lines (`economicRole !== "vendor"`, e.g. reimbursements) are
 *     excluded from both sides.
 *   - A line linked to a FinancialTransaction (`bookingTransactionKind`)
 *     follows that transaction's kind (`"refund"` -> refund-side;
 *     `"purchase" | "adjustment" | "fee"` -> charge-side; others excluded).
 *   - Otherwise sign + `lineKind` decides: receipt discounts
 *     (`lineKind === "discount"`) stay charge-side; another negative line is
 *     refund-side only when the Purchase has a `refund` allocation, the line
 *     is dated after `purchase.date`, or it is a foreign line outside
 *     `purchase.sourceStatedTotalMinor` (else it is a credit netted into the
 *     charge); positive `lineKind === "discount"` (a discount clawback on a
 *     return) is refund-side.
 *   - An unlinked positive `fee` is refund-side only when the Purchase has a
 *     refund (a refund-side line or a `refund` allocation) AND either (a) the
 *     fee is dated after `purchase.date` and on/after the earliest refund line
 *     date (if any), or (b) it is a foreign-currency fee outside
 *     `purchase.sourceStatedTotalMinor` (the other charge-side foreign lines
 *     already cover the stated order total).
 *
 * Charge-side foreign lines pro-rate the charge's USD principal; refund-side
 * foreign lines pro-rate posted (else pending) refund allocations net of any
 * refund-side USD-native fee, falling back to the charge's FX rate when no
 * refund allocation exists.
 */

type FxStatus = "estimated" | "settled" | "manual";

export interface FxSnapPurchase {
  date: string | null;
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
  economicRole: string;
  date: string | null;
  /** Kind of the FinancialTransaction named by `bookingTransactionCode`, if any. */
  bookingTransactionKind: string | null;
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

type ForeignSnapExpense = FxSnapExpense & { sourceCostMinor: number };

const isForeignIn = (
  expense: FxSnapExpense,
  currency: string,
): expense is ForeignSnapExpense =>
  expense.sourceCurrency === currency && expense.sourceCostMinor !== null;

const signedAmountOf = (
  expense: FxSnapExpense,
  currency: string,
): bigint | null =>
  isForeignIn(expense, currency)
    ? BigInt(expense.sourceCostMinor)
    : expense.costMinor;

const usdNativeFeeOf = (rows: readonly FxSnapExpense[]) =>
  rows
    .filter(
      (expense) =>
        expense.sourceCostMinor === null &&
        expense.lineKind === "fee" &&
        expense.costMinor !== null,
    )
    .reduce((sum, expense) => sum + expense.costMinor!, 0n);

/**
 * Split vendor Expenses into charge-side and refund-side while preserving
 * input order. Non-vendor lines (reimbursements, income-booked rows) belong to
 * neither side and are omitted.
 */
function partitionExpensesBySide(
  purchase: FxSnapPurchase,
  currency: string,
  expenses: readonly FxSnapExpense[],
  allocations: readonly FxSnapAllocation[],
): { charge: FxSnapExpense[]; refund: FxSnapExpense[] } {
  type PendingSide = "charge" | "refund" | "deferred_negative" | "deferred_fee";
  const initial = new Map<FxSnapExpense, PendingSide>();

  for (const expense of expenses) {
    if (expense.economicRole !== "vendor") continue;
    const txKind = expense.bookingTransactionKind;
    if (txKind !== null) {
      if (txKind === "refund") initial.set(expense, "refund");
      else if (PRINCIPAL_KINDS.has(txKind) || txKind === "fee")
        initial.set(expense, "charge");
      continue;
    }

    const amount = signedAmountOf(expense, currency);
    if (amount !== null && amount < 0n) {
      initial.set(
        expense,
        expense.lineKind === "discount" ? "charge" : "deferred_negative",
      );
    } else if (
      amount !== null &&
      amount > 0n &&
      expense.lineKind === "discount"
    ) {
      initial.set(expense, "refund");
    } else if (amount !== null && amount > 0n && expense.lineKind === "fee") {
      initial.set(expense, "deferred_fee");
    } else {
      initial.set(expense, "charge");
    }
  }

  // The non-fee charge-side foreign lines already cover the stated order total,
  // so a further foreign line sits outside the order the charge paid for.
  let nonFeeChargeForeignTotal = 0;
  for (const [expense, side] of initial)
    if (side === "charge" && isForeignIn(expense, currency))
      nonFeeChargeForeignTotal += expense.sourceCostMinor;
  const chargeLinesCoverStatedTotal =
    purchase.sourceStatedTotalMinor !== null &&
    nonFeeChargeForeignTotal === purchase.sourceStatedTotalMinor;
  const hasRefundAllocation = allocations.some(
    (row) => row.transactionKind === "refund",
  );
  const datedAfterPurchase = (expense: FxSnapExpense) =>
    purchase.date !== null &&
    expense.date !== null &&
    expense.date > purchase.date;

  // A negative non-discount line printed on the original receipt (a deposit
  // or credit applied) is already netted into the charge; only one that a
  // refund, a later date, or the stated order total places after the sale
  // belongs to the refund side.
  for (const [expense, side] of initial) {
    if (side !== "deferred_negative") continue;
    const afterSale =
      hasRefundAllocation ||
      datedAfterPurchase(expense) ||
      (isForeignIn(expense, currency) && chargeLinesCoverStatedTotal);
    initial.set(expense, afterSale ? "refund" : "charge");
    if (!afterSale && isForeignIn(expense, currency))
      nonFeeChargeForeignTotal += expense.sourceCostMinor;
  }

  let hasRefundLine = false;
  let earliestRefundDate: string | null = null;
  for (const [expense, side] of initial) {
    if (side !== "refund") continue;
    hasRefundLine = true;
    if (
      expense.date !== null &&
      (earliestRefundDate === null || expense.date < earliestRefundDate)
    )
      earliestRefundDate = expense.date;
  }

  const hasRefund = hasRefundLine || hasRefundAllocation;
  const charge: FxSnapExpense[] = [];
  const refund: FxSnapExpense[] = [];

  for (const expense of expenses) {
    const side = initial.get(expense);
    if (side === undefined) continue;
    if (side === "charge") {
      charge.push(expense);
    } else if (side === "refund") {
      refund.push(expense);
    } else {
      const datedWithRefund =
        datedAfterPurchase(expense) &&
        (earliestRefundDate === null || expense.date! >= earliestRefundDate);
      const foreignOutsideStatedTotal =
        isForeignIn(expense, currency) &&
        purchase.sourceStatedTotalMinor !== null &&
        nonFeeChargeForeignTotal === purchase.sourceStatedTotalMinor;
      if (hasRefund && (datedWithRefund || foreignOutsideStatedTotal))
        refund.push(expense);
      else charge.push(expense);
    }
  }

  return { charge, refund };
}

function priceRefundForeignLines(
  refundForeignExpenses: readonly ForeignSnapExpense[],
  refundWeights: readonly bigint[],
  refundWeightTotal: bigint,
  allocations: readonly FxSnapAllocation[],
  refundUsdNativeFeeMinor: bigint,
  chargeFxRate: number,
  currency: string,
): bigint[] {
  if (refundForeignExpenses.length === 0) return [];
  if (refundWeightTotal >= 0n) {
    return refundForeignExpenses.map((expense) =>
      BigInt(
        Math.round(
          sourceMinorToMajor(expense.sourceCostMinor, currency) *
            chargeFxRate *
            100,
        ),
      ),
    );
  }

  const postedRefundAlloc = sumAllocations(
    allocations,
    (status) => status === "posted",
    (kind) => kind === "refund",
  );
  const pendingRefundAlloc = sumAllocations(
    allocations,
    (status) => PENDING_STATUSES.has(status),
    (kind) => kind === "refund",
  );

  const targetMinor =
    postedRefundAlloc < 0n
      ? postedRefundAlloc - refundUsdNativeFeeMinor
      : pendingRefundAlloc < 0n
        ? pendingRefundAlloc - refundUsdNativeFeeMinor
        : BigInt(
            Math.round(
              sourceMinorToMajor(Number(refundWeightTotal), currency) *
                chargeFxRate *
                100,
            ),
          );

  return allocateProportionalMinor(targetMinor, refundWeights);
}

const updatesFrom = (
  lines: readonly ForeignSnapExpense[],
  shares: readonly bigint[],
) =>
  shares.flatMap((costMinor, index) => {
    const expense = lines[index]!;
    return expense.costMinor === costMinor
      ? []
      : [{ id: expense.id, costMinor }];
  });

export function planForeignPurchaseFxSnap(
  input: FxSnapInput,
): FxSnapPlan | null {
  const { purchase, expenses, allocations, ecbReference } = input;
  const currency = purchase.sourceCurrency;
  if (currency === null || purchase.fxStatus === "manual") return null;

  const { charge: chargeExpenses, refund: refundExpenses } =
    partitionExpensesBySide(purchase, currency, expenses, allocations);

  const chargeForeignExpenses = chargeExpenses.filter((expense) =>
    isForeignIn(expense, currency),
  );
  const refundForeignExpenses = refundExpenses.filter((expense) =>
    isForeignIn(expense, currency),
  );
  const chargeForeignSourceTotalMinor = chargeForeignExpenses.reduce(
    (sum, expense) => sum + expense.sourceCostMinor,
    0,
  );
  const foreignSourceTotalMinor =
    purchase.sourceStatedTotalMinor ?? chargeForeignSourceTotalMinor;
  if (foreignSourceTotalMinor <= 0) return null;
  const sourceMajor = sourceMinorToMajor(foreignSourceTotalMinor, currency);

  const chargeUsdNativeFeeMinor = usdNativeFeeOf(chargeExpenses);
  const refundUsdNativeFeeMinor = usdNativeFeeOf(refundExpenses);

  const postedPrincipalMinor = principalFor(
    allocations,
    (status) => status === "posted",
    chargeUsdNativeFeeMinor,
  );
  const pendingPrincipalMinor = principalFor(
    allocations,
    (status) => PENDING_STATUSES.has(status),
    chargeUsdNativeFeeMinor,
  );
  const ecbEstimatedMinor = ecbReference
    ? BigInt(Math.round(sourceMajor * ecbReference.rate * 100))
    : null;
  const plausible = (actual: bigint) =>
    actual > 0n &&
    (ecbEstimatedMinor === null ||
      isWithinSanityBand(actual, ecbEstimatedMinor));

  // Pricing foreign item lines beside a USD lump would count the order twice.
  // A charge-side lump retires only when it is free to and the charge-side
  // foreign lines cover the order total; refund-side lines do not break that.
  const chargeUsdLumps = chargeForeignExpenses.length
    ? chargeExpenses.filter(isUsdLump)
    : [];
  const linesCoverOrder =
    chargeForeignSourceTotalMinor === foreignSourceTotalMinor;
  const retireChargeLumps =
    chargeUsdLumps.length > 0 &&
    linesCoverOrder &&
    chargeUsdLumps.every((expense) => expense.canRetireLump);
  const priceChargeLines = chargeUsdLumps.length === 0 || retireChargeLumps;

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

  const chargeWeights = chargeForeignExpenses.map((expense) =>
    BigInt(expense.sourceCostMinor),
  );
  const chargeWeightTotal = chargeWeights.reduce(
    (sum, weight) => sum + weight,
    0n,
  );
  const chargeShares =
    chargeWeightTotal === 0n || !priceChargeLines
      ? []
      : allocateProportionalMinor(next.statedTotalMinor, chargeWeights);

  const refundWeights = refundForeignExpenses.map((expense) =>
    BigInt(expense.sourceCostMinor),
  );
  const refundWeightTotal = refundWeights.reduce(
    (sum, weight) => sum + weight,
    0n,
  );
  const refundUsdLumps = refundForeignExpenses.length
    ? refundExpenses.filter(isUsdLump)
    : [];
  const retireRefundLumps =
    refundUsdLumps.length > 0 &&
    refundWeightTotal !== 0n &&
    refundUsdLumps.every((expense) => expense.canRetireLump);
  const priceRefundLines = refundUsdLumps.length === 0 || retireRefundLumps;
  const refundShares = priceRefundLines
    ? priceRefundForeignLines(
        refundForeignExpenses,
        refundWeights,
        refundWeightTotal,
        allocations,
        refundUsdNativeFeeMinor,
        next.fxRate,
        currency,
      )
    : [];

  const expenseUpdates = [
    ...updatesFrom(chargeForeignExpenses, chargeShares),
    ...updatesFrom(refundForeignExpenses, refundShares),
  ];
  const retireExpenseIds = [
    ...(retireChargeLumps ? chargeUsdLumps : []),
    ...(retireRefundLumps ? refundUsdLumps : []),
  ].map((expense) => expense.id);

  const unchanged =
    purchase.statedTotalMinor === next.statedTotalMinor &&
    purchase.fxStatus === next.fxStatus &&
    sameRate(purchase.fxRate, next.fxRate) &&
    purchase.fxRateDate === next.fxRateDate &&
    expenseUpdates.length === 0 &&
    retireExpenseIds.length === 0;
  return unchanged ? null : { ...next, expenseUpdates, retireExpenseIds };
}
