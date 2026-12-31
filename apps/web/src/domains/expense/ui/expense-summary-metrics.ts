import { countLabel } from "@cubby/schemas/values/pluralize";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";

/** What the spend summary counts, which decides the words before each amount. */
export type ExpenseSummaryBasis = "ledger" | "allocation" | "project";

export interface ExpenseSummaryAmounts {
  actual: number;
  committed: number;
  /** A magnitude: `expense.spendSummary` sends refunds and discounts positive. */
  credits: number;
  net: number;
  count?: number;
  /** Expenses with no amount, which the four amounts leave out. */
  unpricedCount?: number;
}

export interface ExpenseSummaryMetric {
  id: "actual" | "committed" | "credits" | "net";
  label: string;
  /** Signed as it reads, so the first three add up to `net`. */
  amount: number | undefined;
  /** What to print when the amount is known to be missing, never $0. */
  missing?: string;
  /** Money coming back prints its minus and takes the credit green. */
  tone?: "positive";
}

/** Every matching expense lacks an amount, so the sums of 0 are not spend. */
const isWhollyUnpriced = ({ count, unpricedCount }: ExpenseSummaryAmounts) =>
  unpricedCount !== undefined && unpricedCount > 0 && unpricedCount === count;

/** What the amounts leave out, or null when every expense has one. */
export const unpricedExpensesText = (
  summary: ExpenseSummaryAmounts | undefined,
): string | null => {
  if (!summary?.unpricedCount) return null;
  const fact = `${countLabel(summary.unpricedCount, "expense", { formatted: true })} without a recorded amount.`;
  return isWhollyUnpriced(summary)
    ? fact
    : `${fact} Dollar totals reflect priced entries, including recorded credits.`;
};

/**
 * Credits as they read. The server sends a magnitude; `0 -` keeps no credits at
 * 0 rather than -0.
 */
export const signedCredits = (credits: number): number => 0 - credits;

/**
 * The one mapping from a spend summary to labels and signs. Spend is positive
 * and credits are negative, so recorded charges + committed + credits = net.
 */
export function expenseSummaryMetrics(
  summary: ExpenseSummaryAmounts | undefined,
  basis: ExpenseSummaryBasis,
): ExpenseSummaryMetric[] {
  const label = (text: string) =>
    basis === "allocation" ? `Allocated ${text.toLowerCase()}` : text;
  const credits = summary && signedCredits(summary.credits);
  const metrics: ExpenseSummaryMetric[] = [
    { id: "actual", label: label("Recorded charges"), amount: summary?.actual },
    { id: "committed", label: label("Committed"), amount: summary?.committed },
    {
      id: "credits",
      label: label("Credits"),
      amount: credits,
      ...(credits !== undefined && credits < 0 && { tone: "positive" }),
    },
    {
      id: "net",
      label:
        basis === "project" ? "Project net" : label("Net with commitments"),
      amount: summary?.net,
    },
  ];
  return summary && isWhollyUnpriced(summary)
    ? metrics.map(({ id, label }) => ({
        id,
        label,
        amount: undefined,
        missing: SHARED_COPY.spending.unpriced,
      }))
    : metrics;
}
