import { createContext, type ReactNode, useContext } from "react";

import { formatCount } from "~/lib/number-format";

/** Draws the section's own way to its other rows, worded by the caller. */
const SectionViewAllContext = createContext<
  ((text: string) => ReactNode) | null
>(null);
export const SectionViewAllProvider = SectionViewAllContext.Provider;

/**
 * Says, beside the rows, how many an overview holds back, and opens the rest
 * where the heading's View all does. `total` is undefined while nobody knows
 * it.
 */
export function HeldRows({
  drawn,
  total,
}: {
  drawn: number;
  total: number | undefined;
}) {
  const viewAll = useContext(SectionViewAllContext);
  return (
    <span
      data-held-rows=""
      className="inline-flex max-w-full flex-wrap items-baseline gap-x-1 text-sm font-normal text-muted-foreground"
    >
      <span className="whitespace-nowrap tabular-nums">
        {total === undefined
          ? `Showing first ${formatCount(drawn)}`
          : `Showing ${formatCount(drawn)} of ${formatCount(total)}`}
      </span>
      {viewAll?.(
        total === undefined ? "Show all" : `Show all ${formatCount(total)}`,
      )}
    </span>
  );
}
