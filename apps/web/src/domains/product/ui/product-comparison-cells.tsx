import { cn } from "cn";

import { ProductColor } from "~/domains/product/ui/product-color";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCurrency, formatUnits } from "~/lib/number-format";
import { NoneValue } from "~/ui/primitives/none-value";

import type { PricePosition } from "./product-comparison-model";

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

export function ComparisonFact({
  label,
  value,
  brand,
  name,
}: {
  label: string;
  value: string;
  brand?: string | null;
  name: string;
}) {
  return label.toLowerCase() === "color" || label.toLowerCase() === "colour" ? (
    <ProductColor value={value} brand={brand} name={name} />
  ) : (
    value
  );
}

export function ComparisonStock({ units }: { units: number | null }) {
  return units === null ? <NoneValue /> : formatUnits(units);
}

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
