import { formatFxRate, formatSourceMoney } from "@cubby/shared";
import { cn } from "cn";
import { z } from "zod";

const sourceMoneyRowSchema = z.object({
  sourceCurrency: z.string().nullable().optional(),
  sourceStatedTotalMinor: z.number().nullable().optional(),
  sourceCostMinor: z.number().nullable().optional(),
  fxStatus: z.enum(["estimated", "settled", "manual"]).nullable().optional(),
  fxRate: z.number().nullable().optional(),
});

export interface SourceMoneyMeta {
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
        "font-mono text-[11px] text-muted-foreground tabular-nums",
        inline ? "inline-flex items-center gap-1" : "flex items-center gap-1",
        className,
      )}
    >
      <span>{formatted}</span>
      {fxStatus === "estimated" ? (
        <span
          className="rounded-sm bg-[var(--warning-surface,var(--muted))] px-1 py-px font-sans text-[10px] font-medium text-warning-ink"
          title="Estimated USD from ECB daily exchange rate; auto-snaps when card or transfer posts"
        >
          Est.
        </span>
      ) : null}
      {rateText ? <span className="opacity-80">· {rateText}</span> : null}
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

  if (
    entity === "purchase" &&
    (fieldKey === "statedTotal" || fieldKey === "expenseTotal")
  ) {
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
