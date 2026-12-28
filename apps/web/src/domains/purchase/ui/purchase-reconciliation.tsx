import type { PurchaseReconciliation } from "@cubby/schemas/purchase";
import { type FC } from "react";

import { FieldEnumValue } from "~/domains/fields/ui/field-enum-value";
import { useDenseCell } from "~/ui/data-ink/stacked-value";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { ExcludedIcon } from "~/ui/icons/excluded.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { LazyTooltip } from "~/ui/primitives/tooltip";

/**
 * `statedTotal` vs the vendor's own lines, as a **soft** cue.
 *
 * Deliberately never a blocker. A difference exactly explained by posted refund
 * evidence is `refund_adjusted` and neutral; only an unexplained difference gets
 * the warning-toned `mismatch`. `"unknown"` (no stated total recorded) is a
 * quiet neutral, not a problem to fix.
 *
 * The verdict and its gap both come from the server's one paperwork comparison
 * (`purchasePaperwork` in `@cubby/schemas/purchase`), never re-derived here, so
 * the list column, the record's report and the `notReconciling` worklist can't
 * disagree.
 */
const STATUS_PRESENTATION = {
  // Covers both reconcilePurchase "unknown" cases: no stated total to compare
  // against, and no Expense lines to compare with.
  unknown: { label: "Nothing to reconcile" },
  match: { label: "Reconciles" },
  refund_adjusted: { label: "Refund-adjusted" },
  mismatch: { label: "Needs review" },
} satisfies Record<PurchaseReconciliation, { label: string }>;

export const ReconciliationStatus: FC<{
  status: PurchaseReconciliation;
  /** The server's `reconciliationLabel`: the verdict's word, then its gap when it has one. */
  label: string;
}> = ({ status, label }) => {
  const dense = useDenseCell();
  // The dense cell's icon stands for the word, so only the gap is left to print.
  const gap = label.replace(STATUS_PRESENTATION[status].label, "").trim();

  if (dense) {
    if (status === "unknown") {
      return (
        <span
          className="text-muted-foreground/60"
          title={label}
          aria-label={label}
        >
          —
        </span>
      );
    }
    if (status === "match") {
      return (
        <LazyTooltip content={label}>
          <span className="inline-flex items-center text-positive/85">
            <SuccessIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="sr-only">{label}</span>
          </span>
        </LazyTooltip>
      );
    }
    if (status === "refund_adjusted") {
      return (
        <LazyTooltip content={label}>
          <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground tabular-nums">
            <ExcludedIcon aria-hidden className="size-3.5 shrink-0" />
            <span>{gap || "Adjusted"}</span>
            <span className="sr-only">{label}</span>
          </span>
        </LazyTooltip>
      );
    }
    return (
      <LazyTooltip content={label}>
        <span className="inline-flex items-center gap-1 font-mono text-xs font-medium text-warning-ink tabular-nums">
          <ErrorIcon aria-hidden className="size-3.5 shrink-0" />
          <span>{gap || "Review"}</span>
          <span className="sr-only">{label}</span>
        </span>
      </LazyTooltip>
    );
  }

  return (
    <FieldEnumValue entity="purchase" field="reconciliation" value={status}>
      {() => label}
    </FieldEnumValue>
  );
};
