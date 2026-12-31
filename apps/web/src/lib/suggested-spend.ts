import { fillCopy, SHARED_COPY } from "@cubby/schemas/values/shared-copy";

import { formatCurrency } from "~/lib/number-format";

/** Add amounts that are absent when nothing is suggested, keeping them absent. */
export const addSuggested = (left?: number, right?: number) =>
  left === undefined && right === undefined
    ? undefined
    : (left ?? 0) + (right ?? 0);

/**
 * How much of a category total rests on suggestions nobody confirmed. Zero
 * still says so: suggested charges and refunds can cancel out.
 */
export function suggestedSpendText(dollars: number | null | undefined) {
  if (dollars == null) return null;
  return dollars === 0
    ? SHARED_COPY.spending.includesSuggested
    : fillCopy(SHARED_COPY.spending.includesAmountSuggested, {
        amount: formatCurrency(dollars),
      });
}
