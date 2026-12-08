import { cn } from "cn";
import type { ReactNode } from "react";

import { formatCurrency, formatExactCurrency } from "~/lib/number-format";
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
 * Money reads in ink. Only a credit — a value whose sign is printed — takes
 * the positive tone, so a refund never reads as spend and spend never reads
 * as good news; a zero is a quiet fact.
 */
function moneyToneClass(value: number): string | undefined {
  if (value < 0) return "text-positive";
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
}: {
  value: number;
  decimals?: number;
  className?: string;
  /** Editable values already have their own keyboard trigger. */
  interactive?: boolean;
  /** Sign tone (credit positive, zero muted); off for totals and prose. */
  tone?: boolean;
}) {
  const surface = useCellSurface();
  // `money` lets a page header set its amounts in mono. A table cell does the
  // same here so columns of money align by digit.
  const className = cn(
    "money",
    tone && moneyToneClass(value),
    callerClassName,
    surface === "table" && "font-mono text-xs",
  );
  const displayed = formatCurrency(value, decimals);
  const exact = formatExactCurrency(value);
  if (displayed === exact)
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
