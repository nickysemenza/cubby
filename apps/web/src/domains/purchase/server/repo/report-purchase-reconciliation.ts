import type { RawPurchaseOut } from "@cubby/schemas/purchase-raw-read";
import { formatFxRate, formatSourceMoney } from "@cubby/schemas/values/money";

import {
  optionColor,
  sectionBlocks,
  sectionOut,
} from "~/server/generic/entity-report/repo/finance-section";
import { reconciliationLabel } from "~/server/generic/list/repo/list-display-labels";

/**
 * The sentence that keeps the cue from reading as a bug report. The verdict is the purchase's own
 * `reconciliation`, from `reconcilePurchase`, so the list column, this section and the
 * not-reconciling worklist cannot disagree.
 */
const NOTES = {
  unknown:
    "No stated total recorded yet — nothing to compare the expenses against. Add what the receipt or invoice says to turn this into a cue.",
  match:
    "The expenses add up to what the purchase stated. Stated totals are never summed into spend — spend is always the expenses.",
  refund_adjusted:
    "Posted refund evidence fully explains why the expenses are below the original stated total. The stated total remains the literal paperwork amount, and spend remains the expenses.",
  mismatch:
    "The expenses don't add up to what the purchase stated, and posted refund evidence doesn't fully explain the difference. Review the expenses, stated total, or settlement evidence.",
} satisfies Record<RawPurchaseOut["reconciliation"], string>;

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

/**
 * What the paperwork said against what the lines add up to. A stated total is a cue, never spend:
 * the two are compared, not reconciled into each other.
 */
const composeReconciliationSection = (purchase: ReconciliationPurchase) => {
  const original = originalCurrencyText(purchase);
  return sectionOut({
    rows: [
      {
        label: "Stated",
        value: { type: "money", amount: purchase.statedTotal },
      },
      ...(original === null
        ? []
        : [
            {
              label: "Original currency",
              value: { type: "text" as const, text: original },
            },
          ]),
      {
        label: "Expenses",
        value: { type: "money", amount: purchase.expenseTotal },
      },
      {
        label: "Verdict",
        value: {
          type: "pill",
          text: reconciliationLabel(purchase),
          color: optionColor(
            "purchase",
            "reconciliation",
            purchase.reconciliation,
          ),
        },
      },
    ],
    notes: [NOTES[purchase.reconciliation]],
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
) => sectionBlocks(composeReconciliationSection(purchase));
