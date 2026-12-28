import { isPurchaseAdjustmentExpense } from "@cubby/schemas/expense-line-kind";
import type {
  ExtractedPaymentEvidence,
  ExtractedPurchaseLine,
  ExtractedOrderCandidate,
} from "@cubby/schemas/purchase-import";
import { cents } from "@cubby/schemas/values/money";

import { completePaymentMatches } from "~/domains/purchase-money/server/policy/payment-match";
import { normalizeEvidenceText } from "~/lib/evidence-text";

/** Payment descriptions and timestamp spelling do not change exact settlement facts. */
const sourcePaymentFacts = (payments: readonly ExtractedPaymentEvidence[]) =>
  payments.map((payment) => ({
    amount: cents(payment.amount),
    chargedAt: payment.chargedAt
      ? new Date(payment.chargedAt).toISOString()
      : null,
    cardLastFour: payment.cardLastFour ?? null,
    tender: payment.tender ?? "unknown",
  }));

/** Cosmetic evidence changes cannot replace accepted ledger or payment rows. */
export const sourceFinancialFacts = (candidate: ExtractedOrderCandidate) => {
  const text = (value: string | undefined) =>
    value?.trim().replace(/\s+/gu, " ") ?? null;
  const sorted = (values: unknown[]) =>
    values.map((value) => JSON.stringify(value)).sort();
  return {
    orderId: candidate.orderId,
    orderedAt: candidate.orderedAt?.includes("T")
      ? new Date(candidate.orderedAt).toISOString()
      : candidate.orderedAt,
    currency: candidate.currency,
    total:
      candidate.printedGrandTotal === null
        ? null
        : cents(candidate.printedGrandTotal),
    lines: sorted(
      candidate.lines.map((line) => ({
        title: text(line.title),
        amount: line.amount === null ? null : cents(line.amount),
        lineKind: line.lineKind,
        quantity: line.quantity ?? null,
        ...(line.quantityUnit ? { quantityUnit: line.quantityUnit } : {}),
        sku: text(line.sku),
        seller: text(line.seller),
      })),
    ),
    payments: sorted(sourcePaymentFacts(candidate.payments)),
  };
};

export type ExistingExpenseSnapshot = {
  id: string;
  title: string;
  amount: number | null;
  lineKind: string;
  productId: string | null;
  tradeId: string | null;
  projectId: string | null;
  costType: string | null;
  sourceClaimed: boolean;
  lineBasis?: string;
  productQuantity?: number | null;
};

export type LineWriteDecision =
  | { kind: "insert"; lines: ExtractedPurchaseLine[] }
  | {
      kind: "review_aggregate";
      aggregate: ExistingExpenseSnapshot;
      lines: ExtractedPurchaseLine[];
    }
  | { kind: "no_op" }
  | { kind: "conflict"; reason: "duplicate_lines" };

/** Null when any line is unpriced: unpriced lines never sum to a known total. */
const linesTotal = (lines: ExtractedPurchaseLine[]): number | null =>
  lines.some((line) => line.amount === null)
    ? null
    : lines.reduce((total, line) => total + cents(line.amount ?? 0), 0);

const lineTitleKey = (title: string) =>
  normalizeEvidenceText(title).toLowerCase();

export const sameLineTitle = (left: string, right: string) =>
  lineTitleKey(left) === lineTitleKey(right);

/** Original amounts describe evidence, independent of the USD Expense valuation. */
export const originalItemFacts = (candidate: ExtractedOrderCandidate) => ({
  currency: candidate.currency,
  total: candidate.printedGrandTotal,
  lines: candidate.lines.map(
    ({ title, amount, quantity, quantityUnit, lineKind }) => ({
      title,
      amount,
      quantity: quantity ?? null,
      ...(quantityUnit ? { quantityUnit } : {}),
      lineKind,
    }),
  ),
});

/** Equal when two readings state the same order. The order and count of tip,
 * fee and tax lines, and those of zero, say nothing about it. */
export const agreedOrderFacts = (candidate: ExtractedOrderCandidate) => {
  const { lines, ...order } = originalItemFacts(candidate);
  const items = lines.filter((line) => !isPurchaseAdjustmentExpense(line));
  const adjustments = lines
    .filter((line) => isPurchaseAdjustmentExpense(line) && line.amount !== 0)
    .map((line) => JSON.stringify({ ...line, quantity: null }));
  return JSON.stringify([order, items, adjustments.sort()]);
};

export const importedLineMatchesExpense = (
  row: Pick<
    ExistingExpenseSnapshot,
    "title" | "amount" | "lineKind" | "productQuantity"
  >,
  line: ExtractedPurchaseLine,
  valuation: "USD" | "unknown" = "USD",
) =>
  sameLineTitle(line.title, row.title) &&
  (valuation === "unknown"
    ? row.amount === null
    : row.amount !== null &&
      line.amount !== null &&
      cents(line.amount) === cents(row.amount)) &&
  line.lineKind === row.lineKind &&
  (row.productQuantity == null ||
    line.quantity === undefined ||
    line.quantity === row.productQuantity);

/**
 * Import lines may replace only the one legacy aggregate shape that the human
 * purchase workflow created. Anything linked, split, source-claimed, or with a
 * different amount is evidence that deserves review instead of guesswork.
 */
export const decideLineWrite = (
  existing: ExistingExpenseSnapshot[],
  extracted: ExtractedPurchaseLine[],
  valuation: "USD" | "unknown" = "USD",
): LineWriteDecision => {
  if (extracted.length === 0) return { kind: "no_op" };
  if (existing.length === 0) return { kind: "insert", lines: extracted };
  const roster = (
    values: readonly {
      title: string;
      amount: number | null;
      lineKind: string;
    }[],
  ) =>
    values
      .map((line) =>
        JSON.stringify([
          lineTitleKey(line.title),
          line.amount === null ? null : cents(line.amount),
          line.lineKind,
        ]),
      )
      .sort();
  if (
    existing.every(
      (line) => line.lineBasis === "item_line" || line.sourceClaimed,
    ) &&
    JSON.stringify(roster(existing)) ===
      JSON.stringify(
        roster(
          extracted.map((line) => ({
            ...line,
            amount: valuation === "unknown" ? null : line.amount,
          })),
        ),
      )
  ) {
    const unused = [...extracted];
    for (const row of existing) {
      const match = unused.findIndex((line) =>
        importedLineMatchesExpense(row, line, valuation),
      );
      if (match < 0) return { kind: "conflict", reason: "duplicate_lines" };
      unused.splice(match, 1);
    }
    return { kind: "no_op" };
  }

  const [aggregate] = existing;
  if (
    valuation === "USD" &&
    existing.length === 1 &&
    aggregate !== undefined &&
    aggregate.lineKind === "principal" &&
    aggregate.productId === null &&
    !aggregate.sourceClaimed &&
    aggregate.amount !== null &&
    linesTotal(extracted) !== null &&
    cents(aggregate.amount) === linesTotal(extracted)
  ) {
    return { kind: "review_aggregate", aggregate, lines: extracted };
  }

  return { kind: "conflict", reason: "duplicate_lines" };
};

export type SettlementCandidate = {
  id: string;
  amount: number;
  occurredAt: Date;
  /** Every last four the paying account could have presented on that date. */
  cardLastFours: readonly string[];
  /** The paying account is a gift card, account balance or store credit. */
  storedValue: boolean;
};

export type PaymentAllocation = {
  transactionId: string;
  paymentIndex: number;
  amount: number;
};

/**
 * Returns only complete allocation sets. A transaction is never partly
 * allocated: callers either persist this whole result in one transaction or
 * persist nothing.
 */
export const matchCompletePaymentSet = (
  payments: ExtractedPaymentEvidence[],
  candidates: SettlementCandidate[],
): PaymentAllocation[] | null => {
  const matched = completePaymentMatches(
    payments.map((payment) => ({
      amountMinor: BigInt(cents(payment.amount)),
      chargedAt: payment.chargedAt ? new Date(payment.chargedAt) : null,
      cardLastFour: payment.cardLastFour ?? null,
      tender: payment.tender ?? "unknown",
    })),
    candidates.map((charge) => ({
      ...charge,
      amountMinor: BigInt(cents(charge.amount)),
    })),
  );
  return (
    matched?.map(({ amountMinor: _amountMinor, ...row }) => ({
      ...row,
      amount: payments[row.paymentIndex]!.amount,
    })) ?? null
  );
};
