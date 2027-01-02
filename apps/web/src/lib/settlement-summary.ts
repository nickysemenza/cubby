import type { FinancialReconciliationSummary } from "@cubby/schemas/financial-reconciliation";

import { formatCurrency } from "~/lib/number-format";

type SettlementFigure =
  | { label: string; amount: number }
  /** An amount that cannot be worked out, and why. */
  | { label: string; amount: null; text: string };

interface SettlementSummary {
  /** The bank and the expenses disagree, or can't be compared, with the amount. */
  mismatch: string | null;
  figures: SettlementFigure[];
  /** Quiet lines under the figures. */
  notes: string[];
}

const cents = (amount: number) => Math.round(amount * 100);

export const NO_PAYMENT_FOUND = "No payment found";

export function hasNoPaymentFound(settlement: FinancialReconciliationSummary) {
  return (
    (settlement.bankTransactionCount ?? settlement.transactionCount) === 0 &&
    settlement.pendingShipmentAmount === undefined
  );
}

/**
 * `delta` leaves unverified money out while "Posted" includes it, so with any
 * unverified the difference is not a shortfall and is never given as one.
 */
const mismatchText = ({
  status,
  delta,
  unverifiedPostedTotal: unverified,
}: FinancialReconciliationSummary) => {
  if (status !== "mismatch") return null;
  if (unverified !== undefined) {
    const fact =
      unverified === 0
        ? "The linked bank transactions can't be compared with the expenses yet."
        : `${formatCurrency(Math.abs(unverified))} of the posted amount is unverified, so it can't be compared with the expenses yet.`;
    return `${fact} Check how the linked transactions are split between purchases.`;
  }
  const fact =
    delta === null || delta === 0
      ? "The linked bank transactions don't match the expenses."
      : `The linked bank transactions come to ${formatCurrency(Math.abs(delta))} ${delta > 0 ? "more" : "less"} than the expenses.`;
  return `${fact} Check for a missing expense, payment or refund.`;
};

/**
 * What the expenses still leave to settle, unless the mismatch gives the same
 * amount or unverified money leaves it unknown.
 */
const remainderFigure = ({
  expectedRemainder: remainder,
  delta,
  status,
  unverifiedPostedTotal: unverified,
}: FinancialReconciliationSummary): SettlementFigure[] => {
  if (remainder === 0) return [];
  if (remainder === null)
    return [
      {
        label: "Still to settle",
        amount: null,
        text: "An expense has no price yet",
      },
    ];
  if (
    unverified !== undefined ||
    (status === "mismatch" && delta !== null && cents(remainder + delta) === 0)
  )
    return [];
  return [
    {
      label: remainder > 0 ? "Still to settle" : "Over the expenses",
      amount: Math.abs(remainder),
    },
  ];
};

/**
 * Which settlement amounts a purchase shows and what they are called. The
 * server's settlement report and the purchase list's popover both word a
 * settlement here, so the list needs no report read.
 */
export const settlementSummary = (
  settlement: FinancialReconciliationSummary,
): SettlementSummary =>
  hasNoPaymentFound(settlement)
    ? {
        mismatch: null,
        figures: [],
        notes: [NO_PAYMENT_FOUND],
      }
    : {
        mismatch: mismatchText(settlement),
        figures: [
          { label: "Posted", amount: settlement.postedTotal },
          ...(cents(settlement.projectedTotal) === cents(settlement.postedTotal)
            ? []
            : [
                {
                  label: "Including pending",
                  amount: settlement.projectedTotal,
                },
              ]),
          ...remainderFigure(settlement),
        ],
        notes: [
          ...(settlement.pendingShipmentAmount === undefined
            ? []
            : [
                `${formatCurrency(settlement.pendingShipmentAmount)} of the amount still to settle is pending at the bank.`,
              ]),
          "Only posted transactions confirm payment. Expense lines determine spend.",
        ],
      };
