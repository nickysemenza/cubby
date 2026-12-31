import type { ProductColorFact } from "@cubby/schemas/color";
import { cn } from "cn";

import { ColorLink } from "~/domains/color/ui/color-link";
import { ColorLabel } from "~/domains/color/ui/color-swatch";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCurrency, formatUnits } from "~/lib/number-format";
import { NoneValue } from "~/ui/primitives/none-value";

import type { PricePosition } from "./product-comparison-model";
import { SizeLabel } from "./size-label";

export function ComparisonGroupBand({
  title,
  detail,
  catalogGroupId,
}: {
  title: string;
  detail: string;
  catalogGroupId?: string;
}) {
  return (
    <span
      data-catalog-group={catalogGroupId}
      className="sticky left-2 inline-flex flex-wrap items-baseline gap-x-2"
    >
      <span className="text-sm font-semibold text-foreground-strong">
        {title}
      </span>
      <span className="font-mono text-2xs text-muted-foreground tabular-nums">
        {detail}
      </span>
    </span>
  );
}

/** One stated value; Color and Size are drawn with their dedicated Quiet Tag chips. */
export function ComparisonFact({
  label,
  value,
  color,
  size,
}: {
  label: string;
  value: string;
  color: ProductColorFact | null;
  size?: "sm" | "md";
}) {
  if (/^sizes?$/iu.test(label)) {
    return <SizeLabel value={value} size={size} />;
  }
  if (!color || !/^colou?rs?$/iu.test(label)) return value;
  // The small one sits inside a chip, where a second target would not fit.
  return size === "sm" ? (
    <ColorLabel color={color} size={size} />
  ) : (
    <ColorLink color={color} />
  );
}

export function ComparisonStock({
  product,
}: {
  product: { onHandUnits: number | null; onHandUnitsLabel?: string | null };
}) {
  return onHandText(product) ?? <NoneValue />;
}

/** Stock as recorded: a count, or words such as `1 oz` when it is not one. */
export const onHandText = ({
  onHandUnits,
  onHandUnitsLabel,
}: {
  onHandUnits: number | null;
  onHandUnitsLabel?: string | null | undefined;
}): string | null =>
  onHandUnitsLabel ?? (onHandUnits === null ? null : formatUnits(onHandUnits));

function ComparisonPrice({
  value,
  position,
}: {
  value: string;
  position?: PricePosition;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-baseline gap-1.5 font-mono whitespace-nowrap tabular-nums",
        position && "rounded-chip px-1.5 py-0.5",
        position === "Low" && "bg-positive-surface text-positive",
        position === "High" && "bg-warning-surface text-warning-ink",
      )}
    >
      {position ? (
        <span className="font-sans text-2xs">
          <span className="sr-only">Group price range: </span>
          {position}
        </span>
      ) : null}
      <span>{value}</span>
    </span>
  );
}

export function LastPaidCell({
  price,
  date,
  position,
}: {
  price: number | null;
  date?: string | null;
  position?: PricePosition;
}) {
  if (price === null) return <NoneValue />;
  return (
    <span className="inline-flex flex-wrap items-baseline justify-end gap-x-2">
      {date ? (
        <span className="text-2xs whitespace-nowrap text-muted-foreground">
          {formatCalendarDay(date, "dateShort")}
        </span>
      ) : null}
      <ComparisonPrice
        value={formatCurrency(price, 2, { fixedCents: true })}
        position={position}
      />
    </span>
  );
}

export function UnitPriceCell({
  label,
  position,
}: {
  label?: string;
  position?: PricePosition;
}) {
  return label ? (
    <ComparisonPrice value={label} position={position} />
  ) : (
    <NoneValue />
  );
}
