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
}: {
  reason?: string;
}) {
  return (
    <LazyTooltip content={reason}>
      <span
        title={reason}
        className="ml-0.5 inline-block cursor-help align-baseline text-2xs leading-none text-warning-ink"
      >
        <span aria-hidden>◐</span>
        <span className="sr-only">{reason}</span>
      </span>
    </LazyTooltip>
  );
}

/** The single legend line under a formula/ingredient table. */
export function FloorLegend({ showPantry = false }: { showPantry?: boolean }) {
  return (
    <Description
      size="xs"
      className="flex flex-wrap items-center gap-x-3 gap-y-1"
    >
      <span>
        <span aria-hidden className="text-warning-ink">
          ◐
        </span>{" "}
        known subtotal — a contributor is missing, so the figure is a floor
      </span>
      <span>
        <span aria-hidden className="font-mono">
          ~
        </span>{" "}
        estimated from a count or usage model
      </span>
      {showPantry ? (
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="inline-block size-2 bg-positive" /> on
            hand
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="inline-block size-2 bg-warning" /> low
          </span>
          <span className="inline-flex items-center gap-1">
            <span
              aria-hidden
              className="inline-block size-2 border border-hairline-strong"
            />{" "}
            to buy / unconvertible
          </span>
          <span className="inline-flex items-center gap-1">
            <span
              aria-hidden
              className="inline-block size-2 border border-dashed border-hairline-strong"
            />{" "}
            sub-recipe
          </span>
        </span>
      ) : null}
    </Description>
  );
}
