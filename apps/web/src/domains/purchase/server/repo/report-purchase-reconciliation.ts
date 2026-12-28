import type { ReportBlock } from "@cubby/schemas/entity-report";
import {
  type PurchasePaperwork,
  RECONCILIATION_TOLERANCE,
} from "@cubby/schemas/purchase";
import type { RawPurchaseOut } from "@cubby/schemas/purchase-raw-read";
import {
  cents,
  formatFxRate,
  formatSourceMoney,
} from "@cubby/schemas/values/money";

import { formatCurrency } from "~/lib/number-format";
import {
  sectionBlocks,
  sectionOut,
} from "~/server/generic/entity-report/repo/finance-section";
import { paperworkMoney } from "~/server/generic/list/repo/list-display-labels";

/** The purchase's fields this comparison reads, and the comparison behind its verdict. */
export type ReconciliationPurchase = Pick<
  RawPurchaseOut,
  | "expenseTotal"
  | "reconciliation"
  | "sourceCurrency"
  | "sourceStatedTotalMinor"
  | "fxStatus"
  | "fxRate"
> & {
  /** Null without a stated total. */
  paperwork: PurchasePaperwork | null;
  /** The vendor's own lines in USD: `expenseTotal` without reimbursements. */
  vendorExpenseTotal: number;
};

/** The comparison when it leaves a gap; `null` when they agree or there is nothing to compare. */
const openPaperwork = (
  purchase: ReconciliationPurchase,
): PurchasePaperwork | null =>
  purchase.reconciliation === "mismatch" ||
  purchase.reconciliation === "refund_adjusted"
    ? purchase.paperwork
    : null;

const hasReimbursements = (purchase: ReconciliationPurchase): boolean =>
  cents(purchase.expenseTotal) !== cents(purchase.vendorExpenseTotal);

/** Reimbursements are in the page's "Expense lines" figure and never in this comparison. */
const expensesName = (purchase: ReconciliationPurchase): string =>
  hasReimbursements(purchase) ? "vendor expenses" : "expenses";

/** The gap and which way it goes: "$20 less than the stated total". */
const gapWords = ({ gapMinor, currency }: PurchasePaperwork): string =>
  `${paperworkMoney(Math.abs(gapMinor), currency)} ${gapMinor < 0 ? "less" : "more"} than the stated total`;

/**
 * Whether the linked bank activity comes to the stated total. The settlement then differs from the
 * expenses only because the expenses differ from the paperwork, so that one gap is said once.
 */
export const bankAgreesWithPaperwork = (
  purchase: ReconciliationPurchase,
  delta: number | null,
): boolean =>
  purchase.reconciliation === "mismatch" &&
  delta !== null &&
  purchase.paperwork !== null &&
  purchase.paperwork.usdGapMinor !== null &&
  Math.abs(cents(delta) + purchase.paperwork.usdGapMinor) <=
    cents(RECONCILIATION_TOLERANCE);

/**
 * What the comparison comes to. The verdict is the purchase's own `reconciliation`, from
 * `reconcilePurchase`, so the list column, this section and the not-reconciling worklist cannot
 * disagree.
 */
const verdictText = (
  purchase: ReconciliationPurchase,
  bankDelta: number | null,
): string => {
  const open = openPaperwork(purchase);
  const name = expensesName(purchase);
  switch (purchase.reconciliation) {
    case "unknown":
      return purchase.paperwork === null
        ? "No stated total yet. Add what the receipt or invoice says to check the expenses against it."
        : "No expenses to compare with the stated total yet.";
    case "match":
      return `The ${name} add up to the stated total.`;
    case "refund_adjusted":
      return open
        ? `The ${name} come to ${gapWords(open)}. Posted refunds explain the difference.`
        : "Posted refunds explain the difference from the stated total.";
    case "mismatch": {
      const fact = open
        ? `The ${name} come to ${gapWords(open)}.`
        : `The ${name} don't match the stated total.`;
      const bank = hasReimbursements(purchase)
        ? "Without the reimbursements, the linked bank transactions match the stated total, so check the expenses."
        : "The linked bank transactions match the stated total, so check the expenses.";
      return `${fact} ${bankAgreesWithPaperwork(purchase, bankDelta) ? bank : "Check the expenses, the stated total and any refunds."}`;
    }
  }
};

/** The verdict in one note, tying the compared amount to the page's own "Expense lines" figure. */
const verdictNote = (
  purchase: ReconciliationPurchase,
  bankDelta: number | null,
): Extract<ReportBlock, { kind: "note" }> => {
  const text = [
    verdictText(purchase, bankDelta),
    ...(purchase.reconciliation !== "unknown" && hasReimbursements(purchase)
      ? [
          `With reimbursements, the expense lines come to ${formatCurrency(purchase.expenseTotal)}.`,
        ]
      : []),
  ].join(" ");
  return purchase.reconciliation === "mismatch"
    ? { kind: "note", strong: true, tone: "warning", text }
    : { kind: "note", text };
};

const FX_STATUS_LABEL = {
  settled: "Settled",
  estimated: "Estimated",
  manual: "Manual",
} satisfies Record<NonNullable<RawPurchaseOut["fxStatus"]>, string>;

/**
 * `€563.50 · 1 EUR = 1.1627 USD · Settled`: the amount the paperwork was
 * stated in, the rate its USD figures used, and how that rate was reached.
 */
const originalCurrencyText = (
  purchase: ReconciliationPurchase,
): string | null => {
  const currency = purchase.sourceCurrency;
  if (currency == null) return null;
  const parts = [
    purchase.sourceStatedTotalMinor == null
      ? currency
      : formatSourceMoney(purchase.sourceStatedTotalMinor, currency),
  ];
  if (purchase.fxRate != null && purchase.fxRate > 0)
    parts.push(formatFxRate(purchase.fxRate, currency));
  if (purchase.fxStatus != null) parts.push(FX_STATUS_LABEL[purchase.fxStatus]);
  return parts.join(" · ");
};

/** The sum behind a gap. Totals that agree are the page's own figures, so they are not repeated. */
const workingRows = (purchase: ReconciliationPurchase) => {
  const open = openPaperwork(purchase);
  if (open === null) return [];
  const { currency, vendorMinor, statedMinor, gapMinor } = open;
  return [
    {
      label: hasReimbursements(purchase) ? "Vendor expenses" : "Expenses",
      minor: vendorMinor,
    },
    { label: "Stated total", minor: statedMinor },
    { label: gapMinor < 0 ? "Short by" : "Over by", minor: Math.abs(gapMinor) },
  ].map(({ label, minor }) => ({
    label,
    // A money figure is USD, so another currency is printed as text.
    value:
      currency === "USD"
        ? { type: "money" as const, amount: minor / 100 }
        : { type: "text" as const, text: paperworkMoney(minor, currency) },
  }));
};

/** The working, and the verbs that change what the comparison covers. */
const composeReconciliationSection = (purchase: ReconciliationPurchase) => {
  const original = originalCurrencyText(purchase);
  return sectionOut({
    rows: [
      ...workingRows(purchase),
      ...(original === null
        ? []
        : [
            {
              label: "Original currency",
              value: { type: "text" as const, text: original },
            },
          ]),
    ],
    // Attaching changes what this comparison covers, so the verbs live here.
    actions: [
      {
        id: "assignLinePerson",
        label: "Who is this for?",
        scope: "section",
        disabledReason: null,
      },
      {
        id: "linkExpenses",
        label: "Attach existing expenses",
        scope: "section",
        disabledReason: null,
      },
      {
        id: "linkProducts",
        label: "Attach products",
        scope: "section",
        disabledReason: null,
      },
    ],
  });
};

export const purchaseReconciliationReport = (
  purchase: ReconciliationPurchase,
  bankDelta: number | null,
): ReportBlock[] => [
  verdictNote(purchase, bankDelta),
  ...sectionBlocks(composeReconciliationSection(purchase)),
];
