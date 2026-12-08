import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { PurchaseReconciliation } from "@cubby/schemas/purchase";
import { reconcilePurchase } from "@cubby/schemas/purchase";
import { CheckCircleIcon } from "@phosphor-icons/react/dist/csr/CheckCircle";
import { MinusCircleIcon } from "@phosphor-icons/react/dist/csr/MinusCircle";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { type FC } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { FieldEnumValue } from "~/features/fields/field-enum-value";
import { formatCurrency } from "~/lib/number-format";
import { useDenseCell } from "~/ui/data-ink/stacked-value";
import { LazyTooltip } from "~/ui/primitives/tooltip";

/**
 * `statedTotal` vs `SUM(expense.cost)`, as a **soft** cue.
 *
 * Deliberately never a blocker. A difference exactly explained by posted refund
 * evidence is `refund_adjusted` and neutral; only an unexplained difference gets
 * the warning-toned `mismatch`. `"unknown"` (no stated total recorded) is a
 * quiet neutral, not a problem to fix.
 *
 * The verdict itself always comes from `reconcilePurchase` in
 * `@cubby/schemas/purchase`, never re-derived here, so the list column, the
 * detail cue and the server's `notReconciling` worklist can't disagree.
 */
const STATUS_PRESENTATION = {
  // Covers both reconcilePurchase "unknown" cases: no stated total to compare
  // against, and no Expense lines to compare with.
  unknown: { label: "Nothing to reconcile" },
  match: { label: "Reconciles" },
  refund_adjusted: { label: "Refund-adjusted" },
  mismatch: { label: "Needs review" },
} satisfies Record<PurchaseReconciliation, { label: string }>;

type ReconciliationPurchase = {
  statedTotal: number | null;
  expenseTotal: number;
  expenseCount?: number;
  unpricedExpenseCount: number;
  reconciliation?: PurchaseReconciliation;
  postedRefundTotal?: number;
  financialReconciliation?: Pick<
    NonNullable<ReturnType<typeof financialReconciliationFor>>,
    "postedRefundTotal"
  >;
};

const purchaseReconciliationStatus = (
  purchase: ReconciliationPurchase,
): PurchaseReconciliation =>
  purchase.reconciliation ??
  reconcilePurchase({
    ...purchase,
    postedRefundTotal:
      purchase.postedRefundTotal ??
      purchase.financialReconciliation?.postedRefundTotal ??
      0,
  });

/** The signed delta between the Expense total and the stated paperwork total. */
const reconciliationDelta = (purchase: {
  statedTotal: number | null;
  expenseTotal: number;
}): number | null =>
  purchase.statedTotal === null
    ? null
    : purchase.expenseTotal - purchase.statedTotal;

export const ReconciliationStatus: FC<{
  purchase: ReconciliationPurchase;
}> = ({ purchase }) => {
  const dense = useDenseCell();
  const status = purchaseReconciliationStatus(purchase);
  const delta = reconciliationDelta(purchase);
  const presentation = STATUS_PRESENTATION[status];
  const fullLabel =
    (status === "mismatch" || status === "refund_adjusted") && delta !== null
      ? `${presentation.label} ${formatCurrency(delta)}`
      : presentation.label;

  if (dense) {
    if (status === "unknown") {
      return (
        <span
          className="text-muted-foreground/60"
          title={fullLabel}
          aria-label={fullLabel}
        >
          —
        </span>
      );
    }
    if (status === "match") {
      return (
        <LazyTooltip content={fullLabel}>
          <span className="inline-flex items-center text-positive/85">
            <CheckCircleIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="sr-only">{fullLabel}</span>
          </span>
        </LazyTooltip>
      );
    }
    if (status === "refund_adjusted") {
      return (
        <LazyTooltip content={fullLabel}>
          <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground tabular-nums">
            <MinusCircleIcon aria-hidden className="size-3.5 shrink-0" />
            <span>{delta !== null ? formatCurrency(delta) : "Adjusted"}</span>
            <span className="sr-only">{fullLabel}</span>
          </span>
        </LazyTooltip>
      );
    }
    return (
      <LazyTooltip content={fullLabel}>
        <span className="inline-flex items-center gap-1 font-mono text-xs font-medium text-warning-ink tabular-nums">
          <WarningCircleIcon aria-hidden className="size-3.5 shrink-0" />
          <span>{delta !== null ? formatCurrency(delta) : "Review"}</span>
          <span className="sr-only">{fullLabel}</span>
        </span>
      </LazyTooltip>
    );
  }

  return (
    <FieldEnumValue entity="purchase" field="reconciliation" value={status}>
      {() => fullLabel}
    </FieldEnumValue>
  );
};

type PurchaseOut = DetailRecordOf<"purchase">;

const financialReconciliationFor = (purchase: PurchaseOut) =>
  fieldValueOf(purchase.fields.financialReconciliation);
