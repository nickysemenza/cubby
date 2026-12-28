import type { ReportBlock } from "@cubby/schemas/entity-report";
import type { RawPurchaseOut } from "@cubby/schemas/purchase-raw-read";
import { formatFxRate, formatSourceMoney } from "@cubby/schemas/values/money";

import { formatCurrency } from "~/lib/number-format";
import {
  sectionBlocks,
  sectionOut,
} from "~/server/generic/entity-report/repo/finance-section";

/** How far the expenses are from the paperwork; `null` when they agree or nothing is stated. */
const paperworkGap = (purchase: ReconciliationPurchase): number | null => {
  if (purchase.statedTotal === null) return null;
  const gap = purchase.expenseTotal - purchase.statedTotal;
  return Math.round(gap * 100) === 0 ? null : gap;
};

/** The gap and which way it goes: "$20 less than the stated total". */
const gapWords = (purchase: ReconciliationPurchase): string | null => {
  const gap = paperworkGap(purchase);
  if (gap === null) return null;
  return `${formatCurrency(Math.abs(gap))} ${gap < 0 ? "less" : "more"} than the stated total`;
};

/**
 * Whether the linked bank activity comes to the stated total. The settlement then differs from the
 * expenses only because the expenses differ from the paperwork, so that one gap is said once.
 */
export const bankAgreesWithPaperwork = (
  purchase: ReconciliationPurchase,
  delta: number | null,
): boolean =>
  purchase.reconciliation === "mismatch" &&
  purchase.statedTotal !== null &&
  delta !== null &&
  Math.round((purchase.expenseTotal + delta - purchase.statedTotal) * 100) ===
    0;

/**
 * What the comparison comes to, in one sentence. The verdict is the purchase's own
 * `reconciliation`, from `reconcilePurchase`, so the list column, this section and the
 * not-reconciling worklist cannot disagree.
 */
const verdictNote = (
  purchase: ReconciliationPurchase,
  bankDelta: number | null,
): Extract<ReportBlock, { kind: "note" }> => {
  const gap = gapWords(purchase);
  switch (purchase.reconciliation) {
    case "unknown":
      return {
        kind: "note",
        text:
          purchase.statedTotal === null
            ? "No stated total yet. Add what the receipt or invoice says to check the expenses against it."
            : "No expenses to compare with the stated total yet.",
      };
    case "match":
      return { kind: "note", text: "The expenses add up to the stated total." };
    case "refund_adjusted":
      return {
        kind: "note",
        text: gap
          ? `The expenses come to ${gap}. Posted refunds explain the difference.`
          : "Posted refunds explain the difference from the stated total.",
      };
    case "mismatch": {
      const fact = gap
        ? `The expenses come to ${gap}.`
        : "The expenses don't match the stated total.";
      const next = bankAgreesWithPaperwork(purchase, bankDelta)
        ? "The linked bank transactions match the stated total, so check the expenses."
        : "Check the expenses, the stated total and any refunds.";
      return {
        kind: "note",
        strong: true,
        tone: "warning",
        text: `${fact} ${next}`,
      };
    }
  }
};

type ReconciliationPurchase = Pick<
  RawPurchaseOut,
  "statedTotal" | "expenseTotal" | "reconciliation"
> &
  Partial<
    Pick<
      RawPurchaseOut,
      "sourceCurrency" | "sourceStatedTotalMinor" | "fxStatus" | "fxRate"
    >
  >;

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
  const gap = paperworkGap(purchase);
  if (gap === null || purchase.reconciliation === "unknown") return [];
  return [
    { label: "Expenses", amount: purchase.expenseTotal },
    { label: "Stated total", amount: purchase.statedTotal },
    { label: gap < 0 ? "Short by" : "Over by", amount: Math.abs(gap) },
  ].map(({ label, amount }) => ({
    label,
    value: { type: "money" as const, amount },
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
