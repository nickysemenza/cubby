/** What the spend summary counts, which decides the words before each amount. */
export type ExpenseSummaryBasis = "ledger" | "allocation" | "project";

export interface ExpenseSummaryAmounts {
  actual: number;
  committed: number;
  /** A magnitude: `expense.spendSummary` sends refunds and discounts positive. */
  credits: number;
  net: number;
}

export interface ExpenseSummaryMetric {
  id: keyof ExpenseSummaryAmounts;
  label: string;
  /** Signed as it reads, so the first three add up to `net`. */
  amount: number | undefined;
  /** Money coming back prints its minus and takes the credit green. */
  tone?: "positive";
}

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
  // `0 -` keeps a summary without credits at 0 rather than -0.
  const credits = summary && 0 - summary.credits;
  return [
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
}
