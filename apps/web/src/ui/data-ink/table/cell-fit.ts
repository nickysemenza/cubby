import { createContext, useContext } from "react";

import { useDenseCell } from "../stacked-value";

/**
 * How much of each value a table's cells draw, chosen for the whole table:
 *
 *   full  — every visible column fits the pane at its full-size width.
 *   tight — they do not, so dates, people and scores take their short form
 *           and cells their narrow padding. What still does not fit scrolls.
 *
 * A visible column never leaves for width. This is separate from the person's
 * row height (`density.ts`).
 */
export type CellFit = "full" | "tight";

/** Room a tight table must have to spare before it returns to full cells. */
const FIT_HYSTERESIS_PX = 24;

/**
 * The next fit, from the columns' full-size widths alone: tight widths never
 * feed the choice, so tightening cannot undo itself. The gap between the two
 * thresholds keeps a pane resized around the edge from flickering.
 */
export function nextCellFit(
  current: CellFit,
  fullWidth: number,
  availableWidth: number,
): CellFit {
  if (fullWidth > availableWidth) return "tight";
  return fullWidth + FIT_HYSTERESIS_PX <= availableWidth ? "full" : current;
}

/** Provided once by the table body, for shared value renderers. */
export const CellFitContext = createContext<CellFit>("full");

/**
 * Whether a value takes its short form. A renderer that does so marks its root
 * with `data-tight-form`: column fitting must not read that width as the
 * column's full size.
 */
export function useTightCell() {
  const fit = useContext(CellFitContext);
  return useDenseCell() && fit === "tight";
}
