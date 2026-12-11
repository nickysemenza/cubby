import { cn } from "cn";

import { Description } from "~/ui/primitives/description";
import { LazyTooltip } from "~/ui/primitives/tooltip";

const DEFAULT_FLOOR_REASON =
  "Known subtotal only — at least one ingredient has no price or weight yet, so the true figure is higher.";

/**
 * The quiet ochre half-circle (◐) that replaces "known · partial" prose: the
 * figure beside it is a floor because a contributor is missing. One glyph, a
 * rich tooltip, and an accessible label; the legend line explains it once.
 */
export function FloorGlyph({
  reason = DEFAULT_FLOOR_REASON,
  className,
}: {
  reason?: string;
  className?: string;
}) {
  return (
    <LazyTooltip content={reason}>
      <span
        title={reason}
        className={cn(
          "ml-0.5 inline-block cursor-help align-baseline text-2xs leading-none text-warning-ink",
          className,
        )}
      >
        <span aria-hidden>◐</span>
        <span className="sr-only">{reason}</span>
      </span>
    </LazyTooltip>
  );
}

/** The single legend line under a formula/ingredient table. */
export function FloorLegend({
  showPantry = false,
  showEstimate = true,
  className,
}: {
  showPantry?: boolean;
  showEstimate?: boolean;
  className?: string;
}) {
  return (
    <Description
      size="xs"
      className={cn("flex flex-wrap items-center gap-x-3 gap-y-1", className)}
    >
      <span>
        <span aria-hidden className="text-warning-ink">
          ◐
        </span>{" "}
        known subtotal — a contributor is missing, so the figure is a floor
      </span>
      {showEstimate ? (
        <span>
          <span aria-hidden className="font-mono">
            ~
          </span>{" "}
          estimated from a count or usage model
        </span>
      ) : null}
      {showPantry ? (
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block size-2 bg-positive" /> on
          hand
          <span aria-hidden className="inline-block size-2 bg-warning" /> low
          <span
            aria-hidden
            className="inline-block size-2 border border-hairline-strong"
          />{" "}
          to buy
        </span>
      ) : null}
    </Description>
  );
}
