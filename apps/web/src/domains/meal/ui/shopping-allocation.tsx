import {
  type MatchingStock,
  needRowLabel,
  type StockRange,
} from "@cubby/schemas/availability";
import type {
  ShoppingListContribution,
  ShoppingListItem,
} from "@cubby/schemas/meal";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import {
  formatDisplayQuantity,
  type UnitSystemPreference,
} from "~/lib/quantity-presentation";
import { QuantityDisplay } from "~/ui/data-ink/quantity-display";
import { CheckIcon } from "~/ui/icons/check.gen";
import { PurchaseIcon } from "~/ui/icons/purchase.gen";
import { Button } from "~/ui/primitives/button";

import { stockRangeText, UNALLOCATED_LABELS } from "./meal-format";
import {
  hasShortfallAction,
  keyedContributions,
  type ShoppingRow,
} from "./shopping-model";

type QuantityContext = Pick<ShoppingListItem, "basisUnit" | "presentation">;

/** One stock figure in the row's display unit. */
export function StockQuantity({
  range,
  item,
  preference,
  className,
}: {
  range: StockRange;
  item: QuantityContext;
  preference: UnitSystemPreference;
  className?: string;
}) {
  return (
    <QuantityDisplay
      value={range.least}
      upperValue={range.most > range.least ? range.most : null}
      basisUnit={item.basisUnit}
      presentation={item.presentation}
      preference={preference}
      showSecondary={false}
      className={cn("text-xs text-muted-foreground", className)}
    />
  );
}

/**
 * What one meal still goes without after its turn at the stock.
 *
 * Where the row is something to buy, the figure ticks the row's one list entry.
 * The list is derived from the plan, so there is nothing to add and nothing to
 * duplicate: every short meal of an ingredient shows and changes the same tick.
 */
export function UnmetQuantity({
  row,
  contribution,
  preference,
  onToggleCheck,
  className,
}: {
  row: ShoppingRow;
  contribution: ShoppingListContribution;
  preference: UnitSystemPreference;
  onToggleCheck: (key: string) => void;
  className?: string;
}) {
  const { allocation, unallocatedReason } = contribution;
  if (!allocation) {
    return (
      <span className="text-2xs text-muted-foreground">
        {unallocatedReason ? UNALLOCATED_LABELS[unallocatedReason] : "Unknown"}
      </span>
    );
  }
  if (allocation.unmet.most <= 0) {
    return <span className="text-2xs text-muted-foreground">From stock</span>;
  }
  if (!hasShortfallAction(row, contribution)) {
    return <span className="text-2xs text-muted-foreground">Assumed</span>;
  }
  const label = needRowLabel(row.item);
  const short = `${stockRangeText(allocation.unmet, row.item, preference)} short`;
  const Icon = row.isChecked ? CheckIcon : PurchaseIcon;
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      aria-pressed={row.isChecked}
      aria-label={`${short}. ${label} in cart`}
      title={`Ticks ${label} once for every meal on this list`}
      onClick={(event) => {
        event.stopPropagation();
        onToggleCheck(row.key);
      }}
      className={cn(
        "shrink-0 font-mono text-xs tabular-nums",
        row.isChecked
          ? "text-muted-foreground line-through"
          : allocation.used.most > 0
            ? "text-warning-ink"
            : "text-foreground",
        className,
      )}
    >
      <Icon aria-hidden />
      {short}
    </Button>
  );
}

/** Why some of a product's stock does not count toward a row. */
export const stockNotes = (
  stock: MatchingStock,
  item: QuantityContext,
  preference: UnitSystemPreference,
): { held: string | null; incomparable: string | null } => {
  const reserved = stock.quantities?.reserved;
  return {
    held:
      reserved && reserved.most > 0
        ? `${stockRangeText(reserved, item, preference)} held`
        : null,
    incomparable:
      stock.incomparable.length > 0
        ? `${stock.incomparable
            .map((entry) => formatDisplayQuantity(entry.value, entry.unit))
            .join(" + ")} not counted`
        : null,
  };
};

/** One of a row's products, named as stock beside the meals that use it. */
export function StockProduct({ stock }: { stock: MatchingStock }) {
  return (
    <span className="flex min-w-0 items-baseline gap-x-1.5 text-xs">
      <span className="shrink-0 text-muted-foreground">In stock</span>
      <EntityRefLink
        entity="product"
        id={stock.productId}
        name={stock.name ?? "Unnamed product"}
        bare
        className="min-w-0 truncate"
      />
    </span>
  );
}

/** The table's stock rows and meal turns as a list, for narrow screens. */
export function StockByMeal({
  row,
  excluded,
  preference,
  onToggleCheck,
}: {
  row: ShoppingRow;
  excluded: ReadonlySet<string>;
  preference: UnitSystemPreference;
  onToggleCheck: (key: string) => void;
}) {
  const { item } = row;
  return (
    <ul className="divide-y divide-border text-xs">
      {(item.stock ?? []).map((stock) => {
        const notes = Object.values(stockNotes(stock, item, preference)).filter(
          (note) => note != null,
        );
        return (
          <li
            key={stock.productId}
            className="flex items-baseline justify-between gap-2 py-1.5"
          >
            <span className="min-w-0">
              <StockProduct stock={stock} />
              {notes.length > 0 ? (
                <span className="block text-2xs text-muted-foreground">
                  {notes.join(" · ")}
                </span>
              ) : null}
            </span>
            {stock.quantities ? (
              <StockQuantity
                range={stock.quantities.opening}
                item={item}
                preference={preference}
                className="shrink-0"
              />
            ) : null}
          </li>
        );
      })}
      {keyedContributions(row, excluded).map(({ id, contribution: c }) => (
        <li
          key={id}
          className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 py-1.5"
        >
          <span className="min-w-0">
            <EntityRefLink
              entity="meal"
              id={c.mealId}
              name={c.mealName}
              qualifier={formatCalendarDay(c.date, "weekdayNumeric")}
              bare
            />
            {c.allocation ? (
              <span className="block text-2xs text-muted-foreground tabular-nums">
                Uses {stockRangeText(c.allocation.used, item, preference)} of{" "}
                {stockRangeText(c.allocation.opening, item, preference)}, leaves{" "}
                {stockRangeText(c.allocation.left, item, preference)}
              </span>
            ) : null}
          </span>
          <UnmetQuantity
            row={row}
            contribution={c}
            preference={preference}
            onToggleCheck={onToggleCheck}
            className="min-h-11"
          />
        </li>
      ))}
    </ul>
  );
}
