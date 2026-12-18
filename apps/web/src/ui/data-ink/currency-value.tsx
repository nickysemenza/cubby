import { cn } from "cn";
import type { ReactNode } from "react";

import { formatCurrency, formatExactCurrency } from "~/lib/number-format";
import type { ValuePolarity } from "~/ui/data-ink/spark-bars";
import { useCellSurface } from "~/ui/data-ink/table/cell-surface";
import { LazyTooltip } from "~/ui/primitives/tooltip";

/** Full currency evidence stays associated with its trigger for keyboard and assistive access. */
export function CurrencyTooltip({
  children,
  label,
  details,
  className,
}: {
  children: ReactNode;
  label: string;
  details: ReactNode;
  className?: string;
}) {
  return (
    <LazyTooltip content={details} className="break-all">
      <button
        type="button"
        aria-label={label}
        className={className}
        style={{ textAlign: "inherit" }}
      >
        {children}
      </button>
    </LazyTooltip>
  );
}

/**
 * Money reads in ink. Only a value whose sign is printed takes a tone. On a
 * spend surface (`expense`) a negative is a credit — positive — so a refund
 * never reads as spend and spend never reads as good news. On a cash-flow
 * surface a negative is money leaving and reads destructive. A zero is a
 * quiet fact.
 */
function moneyToneClass(
  value: number,
  polarity: ValuePolarity,
): string | undefined {
  if (value < 0)
    return polarity === "cashflow" ? "text-destructive" : "text-positive";
  if (value === 0) return "text-muted-foreground";
  return undefined;
}

/** Rounded money shares the table's full-value spill and accessible tooltip. */
export function CurrencyValue({
  value,
  decimals,
  className: callerClassName,
  interactive = true,
  tone = true,
  polarity = "expense",
}: {
  value: number;
  decimals?: number;
  className?: string;
  /** Editable values already have their own keyboard trigger. */
  interactive?: boolean;
  /** Sign tone (credit positive, zero muted); off for totals and prose. */
  tone?: boolean;
  /** How a negative reads: a credit (`expense`, default) or an outflow (`cashflow`). */
  polarity?: ValuePolarity;
}) {
  const surface = useCellSurface();
  // `money` lets a page header set its amounts in mono. A table cell does the
  // same here so columns of money align by digit.
  // oxlint-disable-next-line cubby/no-undefined-money-class -- CurrencyValue emits the class PageHeader's [&_.money] selector targets.
  const className = cn(
    "money tabular-nums",
    tone && moneyToneClass(value, polarity),
    callerClassName,
    surface === "table" && "font-mono text-xs",
  );
  // A table column aligns by digit, so it keeps whole-dollar cents.
  const fixed = formatCurrency(value, decimals, { fixedCents: true });
  const displayed =
    surface === "table" ? fixed : formatCurrency(value, decimals);
  const exact = formatExactCurrency(value);
  if (fixed === exact)
    return (
      <span className={className} title={exact}>
        {displayed}
      </span>
    );
  if (!interactive)
    return (
      <span className={className} title={`Full stored amount: ${exact}`}>
        {displayed}
      </span>
    );
  return (
    <CurrencyTooltip
      label={`Full stored amount: ${exact}`}
      className={className}
      details={`Full stored amount: ${exact}`}
    >
      {displayed}
    </CurrencyTooltip>
  );
}
