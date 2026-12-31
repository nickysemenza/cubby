import type { QuantityPresentation } from "@cubby/schemas/availability";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { cn } from "cn";

import {
  groupEquivalentsByFamily,
  resolvePackageBuy,
  resolveQuantityDisplay,
  resolveRangedShort,
  UNIT_SYSTEM_PREFERENCE_OPTIONS,
  type UnitSystemPreference,
} from "~/lib/quantity-presentation";
import { Picker } from "~/ui/forms/picker";
import { LazyTooltip } from "~/ui/primitives/tooltip";

/**
 * Shared multi-unit quantity readout used across Shopping List, Meal detail,
 * and Recipe detail. Displays the primary unit plus muted secondary (and extra
 * units in `"all"` mode), with a tooltip exposing every reachable conversion
 * grouped cleanly by dimension (Count, Weight, Volume).
 */
export function QuantityDisplay({
  value,
  upperValue,
  basisUnit,
  presentation,
  preference = "auto",
  showSecondary = true,
  className,
  secondaryClassName,
}: {
  value: number;
  /** High end when the quantity is a range. */
  upperValue?: number | null;
  basisUnit: string | null;
  presentation?: QuantityPresentation | null;
  preference?: UnitSystemPreference;
  showSecondary?: boolean;
  className?: string;
  secondaryClassName?: string;
}) {
  const resolved = resolveQuantityDisplay(
    value,
    basisUnit,
    presentation,
    preference,
    upperValue,
  );
  const hasMultipleSystems = resolved.equivalents.length > 1;

  const content = (
    <span
      className={cn(
        "inline-flex items-baseline gap-1 font-mono tabular-nums",
        hasMultipleSystems &&
          "cursor-help decoration-dotted underline-offset-2",
        className,
      )}
    >
      <span>{resolved.primary}</span>
      {showSecondary && resolved.secondary ? (
        <span
          className={cn(
            "text-2xs font-normal text-muted-foreground",
            secondaryClassName,
          )}
        >
          · {resolved.secondary}
        </span>
      ) : null}
      {showSecondary && resolved.extra.length > 0 ? (
        <span
          className={cn(
            "text-2xs font-normal text-muted-foreground",
            secondaryClassName,
          )}
        >
          · {resolved.extra.join(" · ")}
        </span>
      ) : null}
    </span>
  );

  if (!hasMultipleSystems) return content;

  const familyGroups = groupEquivalentsByFamily(
    resolved.equivalents,
    resolved.primaryUnit,
  );

  return (
    <LazyTooltip
      content={
        <div className="space-y-1 py-0.5 text-left">
          <div className="text-2xs font-medium text-muted-foreground">
            {SHARED_COPY.quantity.unitEquivalents}
          </div>
          <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 font-mono text-xs tabular-nums">
            {familyGroups.map((group) => (
              <div key={group.family} className="contents">
                <span className="font-sans text-2xs text-muted-foreground">
                  {group.label}
                </span>
                <span className="text-right font-medium">
                  {group.items.map((item) => item.label).join(" · ")}
                </span>
              </div>
            ))}
          </div>
        </div>
      }
    >
      {content}
    </LazyTooltip>
  );
}

/**
 * Shared retail buy-quantity readout (`5 cans (28 oz)`, `3 bottles (12 fl oz)`,
 * `2 × 16 fl oz`, or `7.2 lb`), with tooltip detailing whole-package math,
 * leftover overage, and alternate stocked package sizes.
 */
export function PackageBuyDisplay({
  shortfall,
  shortfallUpper,
  optional = false,
  basisUnit,
  presentation,
  preference = "auto",
  className,
}: {
  shortfall: number;
  /** High end when the need is a range; the package covers all of it. */
  shortfallUpper?: number | null;
  /** The low end is already covered, so nothing has to be bought. */
  optional?: boolean;
  basisUnit: string | null;
  presentation?: QuantityPresentation | null;
  preference?: UnitSystemPreference;
  className?: string;
}) {
  const buy = resolvePackageBuy(
    shortfallUpper ?? shortfall,
    basisUnit,
    presentation,
    preference,
  );
  const ranged =
    shortfallUpper == null
      ? null
      : resolveRangedShort(
          shortfall,
          shortfallUpper,
          optional,
          basisUnit,
          presentation,
          preference,
        );
  const resolvedNeed = resolveQuantityDisplay(
    shortfall,
    basisUnit,
    presentation,
    preference,
    shortfallUpper,
  );
  const showTooltip =
    buy.hasPackage ||
    resolvedNeed.equivalents.length > 1 ||
    buy.otherSizeLabels.length > 0;

  const content = (
    <span
      className={cn(
        "inline-flex items-baseline gap-1 font-mono tabular-nums",
        ranged && "flex-wrap justify-end",
        showTooltip && "cursor-help",
        className,
      )}
    >
      <span className="font-semibold text-foreground">
        {ranged?.short ?? buy.primary}
      </span>
      {ranged?.action ? (
        <span className="text-2xs font-normal text-muted-foreground">
          {ranged.action}
        </span>
      ) : null}
      {!ranged && buy.sizeLabel ? (
        <span className="text-2xs font-normal text-muted-foreground">
          ({buy.sizeLabel})
        </span>
      ) : null}
    </span>
  );

  if (!showTooltip) return content;

  return (
    <LazyTooltip
      content={
        <div className="space-y-1.5 py-0.5 text-left">
          {buy.hasPackage ? (
            <div className="space-y-0.5">
              <div className="font-mono text-xs font-medium tabular-nums">
                {buy.plainText}
              </div>
              {buy.overageLabel ? (
                <div className="text-2xs text-muted-foreground">
                  {buy.overageLabel}
                </div>
              ) : null}
              {buy.otherSizeLabels.length > 0 ? (
                <div className="text-2xs text-muted-foreground">
                  Also stocked in {buy.otherSizeLabels.join(", ")}
                </div>
              ) : null}
            </div>
          ) : null}
          {resolvedNeed.equivalents.length > 0 ? (
            <div className="space-y-0.5 border-t border-border/60 pt-1">
              <div className="text-2xs font-medium text-muted-foreground">
                Exact shortfall
              </div>
              <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 font-mono text-xs tabular-nums">
                {groupEquivalentsByFamily(
                  resolvedNeed.equivalents,
                  resolvedNeed.primaryUnit,
                ).map((group) => (
                  <div key={group.family} className="contents">
                    <span className="font-sans text-2xs text-muted-foreground">
                      {group.label}
                    </span>
                    <span className="text-right">
                      {group.items.map((item) => item.label).join(" · ")}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      }
    >
      {content}
    </LazyTooltip>
  );
}

/**
 * Compact segmented switcher (`Match | US | Metric | All`) for choosing which
 * unit system leads across Shopping, Meal, and Recipe views.
 */
export function UnitSystemSwitch({
  value,
  onValueChange,
  className,
}: {
  value: UnitSystemPreference;
  onValueChange: (next: UnitSystemPreference) => void;
  className?: string;
}) {
  return (
    <Picker
      mode="segmented"
      label="Display unit system"
      options={UNIT_SYSTEM_PREFERENCE_OPTIONS}
      value={value}
      onValueChange={(next) => {
        if (
          next === "auto" ||
          next === "us" ||
          next === "metric" ||
          next === "all"
        ) {
          onValueChange(next);
        }
      }}
      className={className}
    />
  );
}
