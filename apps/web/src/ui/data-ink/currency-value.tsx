import { formatFxRate, formatSourceMoney } from "@cubby/schemas/values/money";
import { cn } from "cn";
import type { ReactNode } from "react";
import { z } from "zod";

import { formatCurrency, formatExactCurrency } from "~/lib/number-format";
import type { ValuePolarity } from "~/ui/data-ink/spark-options";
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
  fixedCents,
  className: callerClassName,
  interactive = true,
  tone = true,
  polarity = "expense",
}: {
  value: number;
  decimals?: number;
  /** Keep fixed cents for digit-aligned columns; defaults to `true` on the table surface. */
  fixedCents?: boolean;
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
  const useFixedCents = fixedCents ?? surface === "table";
  const fixed = formatCurrency(value, decimals, { fixedCents: true });
  const displayed = useFixedCents ? fixed : formatCurrency(value, decimals);
  const exact = formatExactCurrency(value);
  if (fixed === exact)
    return (
      <span className={className} title={exact}>
        {displayed}
      </span>
    );
  if (!interactive)
    return (
      <span
        className={className}
        title={`Full stored amount: ${exact}`}
        aria-label={`Full stored amount: ${exact}`}
      >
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

const sourceMoneyRowSchema = z.object({
  sourceCurrency: z.string().nullable().optional(),
  sourceStatedTotalMinor: z.number().nullable().optional(),
  sourceCostMinor: z.number().nullable().optional(),
  fxStatus: z.enum(["estimated", "settled", "manual"]).nullable().optional(),
  fxRate: z.number().nullable().optional(),
});

interface SourceMoneyMeta {
  sourceCurrency?: string | null;
  sourceMinor?: number | null;
  fxStatus?: "estimated" | "settled" | "manual" | null;
  fxRate?: number | null;
}

/**
 * Muted original-currency subtext rendered beside or under USD ledger figures
 * for foreign-denominated Purchases and Expenses.
 */
export function SourceMoneySubtext({
  sourceCurrency,
  sourceMinor,
  fxStatus,
  fxRate,
  showRate = false,
  inline = false,
  className,
}: SourceMoneyMeta & {
  showRate?: boolean;
  inline?: boolean;
  className?: string;
}) {
  if (!sourceCurrency || sourceMinor == null) return null;
  const formatted = formatSourceMoney(sourceMinor, sourceCurrency);
  const rateText =
    showRate && fxRate != null && fxRate > 0
      ? formatFxRate(fxRate, sourceCurrency)
      : null;

  return (
    <span
      className={cn(
        "font-mono text-2xs text-muted-foreground tabular-nums",
        inline ? "inline-flex items-center gap-1" : "flex items-center gap-1",
        className,
      )}
    >
      <span>{formatted}</span>
      {fxStatus === "estimated" ? (
        <>
          <span
            className="rounded-sm bg-warning-surface px-1 py-px font-sans text-2xs font-medium text-warning-ink"
            title="Estimated USD from ECB daily exchange rate; auto-snaps when card or transfer posts"
          >
            Est.
          </span>
          <span className="sr-only">
            {" "}
            (Estimated USD from ECB daily exchange rate; auto-snaps when card or
            transfer posts)
          </span>
        </>
      ) : null}
      {rateText ? <span>· {rateText}</span> : null}
    </span>
  );
}

/** Extract source-currency display metadata from a Purchase or Expense record. */
export function readSourceMoneyMeta(
  entity: string,
  fieldKey: string,
  record: object,
): SourceMoneyMeta | null {
  const parsed = sourceMoneyRowSchema.safeParse(record);
  if (!parsed.success || !parsed.data.sourceCurrency) return null;
  const {
    sourceCurrency,
    sourceStatedTotalMinor,
    sourceCostMinor,
    fxStatus,
    fxRate,
  } = parsed.data;

  if (entity === "purchase" && fieldKey === "statedTotal") {
    if (sourceStatedTotalMinor == null) return null;
    return {
      sourceCurrency,
      sourceMinor: sourceStatedTotalMinor,
      fxStatus: fxStatus ?? null,
      fxRate: fxRate ?? null,
    };
  }

  if (entity === "expense" && fieldKey === "cost") {
    if (sourceCostMinor == null) return null;
    return { sourceCurrency, sourceMinor: sourceCostMinor };
  }

  return null;
}
