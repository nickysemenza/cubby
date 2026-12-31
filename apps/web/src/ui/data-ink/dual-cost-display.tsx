import { cn } from "cn";

import { formatCurrency } from "~/lib/number-format";
import type { DualCostSummary } from "~/lib/quantity-presentation";
import { isMeaningfulCostDelta } from "~/lib/quantity-presentation-core";
import { LazyTooltip } from "~/ui/primitives/tooltip";

function deltaBreakdown(
  delta: number,
  hasAllocatedStock: boolean,
): { label: string; value: string } | null {
  if (delta > 0) {
    return {
      label: "Package overage",
      value: `+${formatCurrency(delta)}`,
    };
  }
  if (delta < 0) {
    if (hasAllocatedStock) {
      return {
        label: "Saved from pantry",
        value: formatCurrency(Math.abs(delta)),
      };
    }
    return {
      label: "Difference",
      value: `-${formatCurrency(Math.abs(delta))}`,
    };
  }
  return null;
}

/**
 * Shared dual-cost readout used across Shopping List, Meal detail, and Recipe
 * detail: shows both fractional consumption cost ("used") AND whole-package
 * checkout cost ("to buy", including leftover package overages), plus honest
 * priced-item coverage when some items lack pricing.
 */
export function DualCostSummaryInline({
  summary,
  className,
  showCoverage = true,
}: {
  summary: DualCostSummary;
  className?: string;
  showCoverage?: boolean;
}) {
  if (summary.pricedCount === 0) return null;

  const usedText =
    summary.usedUnknownCount === summary.pricedCount
      ? "Unknown"
      : `~${formatCurrency(summary.usedTotal)}${summary.usedUnknownCount > 0 ? " (partial)" : ""}`;
  const checkoutText = `~${formatCurrency(summary.checkoutTotal)}`;
  const breakdown = deltaBreakdown(
    summary.overageDelta,
    Boolean(summary.hasAllocatedStock),
  );

  // A partial checkout total is shown beside the used total, with what it omits.
  const anyCheckout = summary.checkoutUnknownCount < summary.pricedCount;
  const showCheckout =
    anyCheckout &&
    (summary.hasOverages ||
      summary.checkoutUnknownCount > 0 ||
      summary.usedUnknownCount > 0);

  const label = (
    <span
      className={cn(
        "inline-flex flex-wrap items-baseline gap-x-1.5 font-mono tabular-nums",
        showCheckout && "cursor-help",
        className,
      )}
    >
      {showCheckout ? (
        <>
          <span className="font-medium text-foreground">
            {checkoutText}{" "}
            <span className="font-sans text-2xs font-normal text-muted-foreground">
              to buy
            </span>
          </span>
          <span className="text-muted-foreground">·</span>
          <span className="text-muted-foreground">
            {usedText} <span className="font-sans text-2xs">used</span>
          </span>
        </>
      ) : (
        <span>
          {usedText} {anyCheckout ? "est." : "used"}
        </span>
      )}
      {showCoverage && summary.unpricedCount > 0 ? (
        <span className="font-sans text-2xs text-muted-foreground">
          ({summary.unpricedCount} unpriced)
        </span>
      ) : null}
      {showCoverage && summary.checkoutUnknownCount > 0 ? (
        <span className="font-sans text-2xs text-muted-foreground">
          {anyCheckout
            ? `(${summary.checkoutUnknownCount} without a package price)`
            : "(checkout unknown)"}
        </span>
      ) : null}
    </span>
  );

  if (!showCheckout && summary.unpricedCount === 0) return label;

  return (
    <LazyTooltip
      content={
        <div className="space-y-1 py-0.5 text-left">
          <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
            <span className="text-background/75">Used in recipes</span>
            <span className="text-right font-mono tabular-nums">
              {usedText}
            </span>
            {showCheckout &&
            summary.usedUnknownCount === 0 &&
            summary.checkoutUnknownCount === 0 ? (
              <>
                <span className="text-background/75">
                  Whole packages at checkout
                </span>
                <span className="text-right font-mono font-medium tabular-nums">
                  {checkoutText}
                </span>
                {breakdown ? (
                  <>
                    <span className="text-background/75">
                      {breakdown.label}
                    </span>
                    <span className="text-right font-mono text-background/75 tabular-nums">
                      {breakdown.value}
                    </span>
                  </>
                ) : null}
              </>
            ) : null}
          </div>
          {summary.unpricedCount > 0 ? (
            <div className="border-t border-background/20 pt-1 text-2xs text-background/75">
              {summary.pricedCount} of {summary.totalCount} items priced
            </div>
          ) : null}
        </div>
      }
    >
      {label}
    </LazyTooltip>
  );
}

/**
 * Compact per-row dual-cost cell for tables: renders fractional used cost and,
 * when whole-package checkout cost differs meaningfully, shows both figures
 * cleanly. An unknown checkout is never filled in with the used cost: the cell
 * shows what it has, labelled "used".
 */
export function DualCostCell({
  usedCost,
  checkoutCost,
  hasAllocatedStock = false,
  emphasize = "checkout",
  className,
}: {
  usedCost: number | null | undefined;
  checkoutCost?: number | null | undefined;
  /** True when recorded pantry stock was allocated toward this item's need. */
  hasAllocatedStock?: boolean;
  /** `"checkout"` leads with store cost (Shopping List); `"used"` leads with recipe consumption cost (Meal detail). */
  emphasize?: "checkout" | "used";
  className?: string;
}) {
  const knownCost = usedCost ?? checkoutCost;
  if (knownCost == null) return null;
  const missingCheckout = emphasize === "checkout" && checkoutCost == null;
  const missingUsed = emphasize === "used" && usedCost == null;
  if (missingCheckout || missingUsed) {
    return (
      <span
        title={
          missingCheckout
            ? "No package price, so the checkout cost is unknown"
            : "The cost of the amount used is unknown"
        }
        className={cn(
          "inline-flex items-baseline gap-1 font-mono tabular-nums",
          className,
        )}
      >
        <span>~{formatCurrency(knownCost)}</span>
        <span className="font-sans text-2xs text-muted-foreground">
          {missingCheckout ? "used" : "buy"}
        </span>
      </span>
    );
  }

  // One known figure shows alone, with no difference to compare.
  const effectiveUsed = usedCost ?? knownCost;
  const effectiveCheckout = checkoutCost ?? effectiveUsed;
  const delta = effectiveCheckout - effectiveUsed;
  const hasMaterialDifference = isMeaningfulCostDelta(
    delta,
    Math.max(Math.abs(effectiveUsed), Math.abs(effectiveCheckout)),
  );
  const breakdown = deltaBreakdown(delta, hasAllocatedStock);

  const primary = emphasize === "checkout" ? effectiveCheckout : effectiveUsed;
  const secondary =
    emphasize === "checkout" ? effectiveUsed : effectiveCheckout;

  const content = (
    <span
      className={cn(
        "inline-flex items-baseline gap-1 font-mono tabular-nums",
        hasMaterialDifference && "cursor-help",
        className,
      )}
    >
      <span>~{formatCurrency(primary)}</span>
      {hasMaterialDifference ? (
        <span className="text-2xs text-muted-foreground">
          ({emphasize === "checkout" ? "used" : "buy"} ~
          {formatCurrency(secondary)})
        </span>
      ) : null}
    </span>
  );

  if (!hasMaterialDifference) return content;

  return (
    <LazyTooltip
      content={
        <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 py-0.5 text-xs">
          <span className="text-background/75">Used</span>
          <span className="text-right font-mono tabular-nums">
            ~{formatCurrency(effectiveUsed)}
          </span>
          <span className="text-background/75">Buy whole pkg</span>
          <span className="text-right font-mono font-medium tabular-nums">
            ~{formatCurrency(effectiveCheckout)}
          </span>
          {breakdown ? (
            <>
              <span className="text-background/75">{breakdown.label}</span>
              <span className="text-right font-mono text-background/75 tabular-nums">
                {breakdown.value}
              </span>
            </>
          ) : null}
        </div>
      }
    >
      {content}
    </LazyTooltip>
  );
}
