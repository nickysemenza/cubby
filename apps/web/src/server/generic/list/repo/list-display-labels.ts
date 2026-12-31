import { entityFieldModels } from "@cubby/schemas/entity-fields";
import {
  entitySummary,
  type EntitySummary,
} from "@cubby/schemas/entity-summary";
import type { LocationValuation } from "@cubby/schemas/location";
import type {
  MeasureEstimate,
  NutritionTotals,
} from "@cubby/schemas/nutrition";
import type { ProductQuantityLedgerOut } from "@cubby/schemas/product";
import type {
  PurchasePaperwork,
  PurchaseReconciliation,
} from "@cubby/schemas/purchase";
import { type RecipeTimes } from "@cubby/schemas/recipe";
import { formatSourceMoney } from "@cubby/schemas/values/money";

import {
  formatAiCost,
  formatCount,
  formatCurrency,
  formatCurrencyRange,
} from "~/lib/number-format";
import { formatEstimate } from "~/lib/nutrition-format";
import type { PerUnitPrices } from "~/lib/price-mapping-utils";
import {
  formatPricingCountsSummary,
  knownStockValue,
} from "~/lib/pricing-counts";
import { formatRecipeTime } from "~/lib/recipe-time";
import { formatPerUnitPrice, formatUnitPrice } from "~/lib/unit-price-format";
import { wasmServerFormat } from "~/server/wasm";

/**
 * Server-owned list-cell text for figures a client would otherwise re-derive.
 * Each function backs one field's `display.labelPath`: web and native print
 * the string, while the field's own value stays the sort and filter value.
 * A `null` label means the cell is empty.
 */

/**
 * Units bought minus units gone, with its own uncertainty attached. The
 * `+N?` / `−N?` suffixes are load-bearing: an expense line with no recorded
 * quantity contributes nothing to the number, so a product with unquantified
 * receipts would otherwise read as a confident count. Both directions are
 * disclosed — an unknown acquisition means the real count could be higher, an
 * unknown exit that it could be lower.
 */
export const expectedQuantityLabel = (
  ledger: Pick<
    ProductQuantityLedgerOut,
    "label" | "unknownAcquisitionLines" | "unknownExitLines"
  >,
): string =>
  [
    ledger.label,
    ledger.unknownAcquisitionLines > 0
      ? `+${ledger.unknownAcquisitionLines}?`
      : null,
    ledger.unknownExitLines > 0 ? `−${ledger.unknownExitLines}?` : null,
  ]
    .filter((part) => part !== null)
    .join(" ");

/** Shelf minus ledger, signed so a surplus reads differently from a deficit. */
export const quantityVarianceLabel = (variance: number | null): string | null =>
  variance === null
    ? null
    : `${variance > 0 ? "+" : ""}${wasmServerFormat.format_number(variance)}`;

/** A recipe or meal total, with its range and confidence language intact. */
export const estimateLabel = (
  estimate: MeasureEstimate,
  metric: "cost" | "kcal",
): string =>
  metric === "cost"
    ? formatEstimate(estimate, "cost")
    : formatEstimate(estimate, "kcal", "kcal");

export const mealCostLabel = (cost: MeasureEstimate): string =>
  estimateLabel(cost, "cost");

const totalTimeLabel = (
  times: Pick<RecipeTimes, "total" | "totalMinutes"> | null | undefined,
): string | null => formatRecipeTime(times?.total, times?.totalMinutes);

/** The three computed recipe columns: Cost, Calories and Time. */
export const recipeListLabels = (recipe: {
  totals?: NutritionTotals | null;
  meta?: { times?: Pick<RecipeTimes, "total" | "totalMinutes"> | null } | null;
}) => ({
  costTotalLabel: recipe.totals
    ? estimateLabel(recipe.totals.cost, "cost")
    : null,
  caloriesTotalLabel: recipe.totals
    ? estimateLabel(recipe.totals.nutrition.kcal, "kcal")
    : null,
  totalMinutesLabel: totalTimeLabel(recipe.meta?.times),
});

export const unitPriceLabel = (
  prices: PerUnitPrices | null | undefined,
): string | null => {
  if (!prices) return null;
  const natural = prices.natural && formatPerUnitPrice(prices.natural);
  // Normalize only when the conversion graph can reach mass. Keep the
  // original basis visible for products sold by count or volume.
  if (prices.perGram === null || prices.natural?.unit === "g") return natural;
  const mass = formatUnitPrice(prices.perGram) + "/g";
  return natural ? natural + " · " + mass : mass;
};

/**
 * A $0.00 total means "empty" or "nothing priced", never a real value, so the
 * label is absent and the pricing caveat goes with it.
 */
export const valuationLabel = (
  valuation:
    | Pick<LocationValuation, "directValuation" | "directItemCount" | "direct">
    | null
    | undefined,
): string | null => {
  if (!valuation) return null;
  const value = knownStockValue(
    valuation.directValuation,
    valuation.directItemCount,
    valuation.direct,
  );
  const caveat = formatPricingCountsSummary(valuation.direct);
  if (value === null) return caveat;
  const total = formatCurrency(value);
  return caveat ? `${total} (${caveat})` : total;
};

/** Known cost, then the calls with no price; a bare zero never stands for unpriced calls. */
export const runCostLabel = (cost: number, unpricedCalls: number): string => {
  if (unpricedCalls <= 0) return cost === 0 ? "$0" : formatAiCost(cost);
  const unpriced = `${unpricedCalls} unpriced ${unpricedCalls === 1 ? "call" : "calls"}`;
  return cost > 0 ? `${formatAiCost(cost)} + ${unpriced}` : unpriced;
};

export const expenseCountLabel = (count: number, unpriced: number): string =>
  unpriced > 0 ? `${count} · ${unpriced} unpriced` : String(count);

const RECONCILIATION_LABELS = {
  // Covers both reconcilePurchase "unknown" cases: no stated total to compare
  // against, and no Expense lines to compare with.
  unknown: "Nothing to reconcile",
  match: "Reconciles",
  refund_adjusted: "Refund-adjusted",
  mismatch: "Needs review",
} satisfies Record<PurchaseReconciliation, string>;

/** An amount in the currency a purchase's total was stated in. */
export const paperworkMoney = (minor: number, currency: string): string => {
  const amount = Math.abs(minor);
  const text =
    currency === "USD"
      ? formatCurrency(amount / 100)
      : formatSourceMoney(amount, currency);
  return minor < 0 ? `−${text}` : text;
};

/**
 * The verdict is the row's own `reconciliation` (from `reconcilePurchase`);
 * only a verdict that disagrees with the stated total carries the gap, taken
 * from the comparison that reached it.
 */
export const reconciliationLabel = (
  reconciliation: PurchaseReconciliation,
  paperwork: PurchasePaperwork | null,
): string => {
  const label = RECONCILIATION_LABELS[reconciliation];
  const hasGap =
    reconciliation === "mismatch" || reconciliation === "refund_adjusted";
  return hasGap && paperwork !== null
    ? `${label} ${paperworkMoney(paperwork.gapMinor, paperwork.currency)}`
    : label;
};

const settlementOptions =
  entityFieldModels.purchase.fields.find(
    (field) => field.key === "financialReconciliation",
  )?.display.valueOptions ?? [];

/** Settlement status from the declared roster, beside how many entries back it, if any. */
export const settlementLabel = (settlement: {
  status: string;
  transactionCount: number;
}): string => {
  const label =
    settlementOptions.find((option) => option.value === settlement.status)
      ?.label ?? settlement.status;
  return settlement.transactionCount === 0
    ? label
    : `${label} · ${settlement.transactionCount}`;
};

type ListTotal = EntitySummary["list"]["totals"][number];

const listTotalLabel = (
  total: ListTotal,
  sums: Readonly<Record<string, number>>,
): string | null => {
  const values: number[] = [];
  for (const key of total.keys) {
    const value = sums[key];
    if (value === undefined || !Number.isFinite(value)) return null;
    values.push(value);
  }
  const [first, second] = values;
  if (first === undefined) return null;
  switch (total.format) {
    case "currency":
      return formatCurrency(first);
    case "currencyRange":
      return formatCurrencyRange(first, second);
    case "integer":
      return formatCount(first);
  }
};

/**
 * The declared list totals as text, keyed by total id, over the server's
 * full-filter sums. A total whose sums are missing or non-finite is absent, so
 * a client shows "Unavailable" rather than a zero. An absent completeness
 * result cannot establish a complete total.
 */
export const listTotalLabels = (
  entity: keyof typeof entitySummary,
  sums: Readonly<Record<string, number>> | undefined,
  incompleteSums?: readonly string[],
): Record<string, string> | undefined => {
  if (!sums) return undefined;
  const labels: Record<string, string> = {};
  for (const total of entitySummary[entity].list.totals) {
    const label = listTotalLabel(total, sums);
    if (label !== null)
      labels[total.id] =
        incompleteSums === undefined ||
        total.keys.some((key) => incompleteSums.includes(key))
          ? `Incomplete · ${label} known`
          : label;
  }
  return labels;
};
