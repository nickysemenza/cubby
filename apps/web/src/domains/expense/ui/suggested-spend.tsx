import { cn } from "cn";

import { formatCurrency } from "~/lib/number-format";
import { formatCompactMatrixCurrency } from "~/ui/data-ink/matrix/matrix-export";
import type { CrossTabFooterRow } from "~/ui/data-ink/matrix/relational-matrix";

/** Add amounts that are absent when nothing is suggested, keeping them absent. */
export const addSuggested = (left?: number, right?: number) =>
  left === undefined && right === undefined
    ? undefined
    : (left ?? 0) + (right ?? 0);

/**
 * How much of a category total rests on AI suggestions nobody confirmed. Zero
 * still says so: suggested charges and refunds can cancel out.
 */
export function suggestedSpendText(dollars: number | null | undefined) {
  if (dollars == null) return null;
  return dollars === 0
    ? "includes spending suggested by AI"
    : `includes ${formatCurrency(dollars)} suggested by AI`;
}

export function SuggestedSpendNote({
  amount,
  previous,
  className,
}: {
  amount: number | null | undefined;
  /** The comparison period's amount, when one is shown. */
  previous?: number | null;
  className?: string;
}) {
  const text = [
    suggestedSpendText(amount),
    previous == null
      ? null
      : `previous period ${suggestedSpendText(previous) ?? ""}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return text ? (
    <span
      className={cn(
        "block text-2xs font-normal text-muted-foreground",
        className,
      )}
    >
      {text}
    </span>
  ) : null;
}

/** For charts whose marks have no room for a note: name each category. */
export function SuggestedCategoriesNote({
  categories,
}: {
  categories: readonly { label: string; amount: number | null | undefined }[];
}) {
  const suggested = categories.filter(({ amount }) => amount != null);
  return suggested.length ? (
    <p className="text-xs text-muted-foreground">
      Suggested by AI:{" "}
      {suggested
        .map(({ label, amount }) => `${label} ${formatCurrency(amount ?? 0)}`)
        .join(", ")}
    </p>
  ) : null;
}

/** A matrix footer row naming the suggested part of each category column. */
export function suggestedFooterRows(
  totals: ReadonlyMap<string, { suggestedCents?: number }>,
): CrossTabFooterRow[] {
  if (![...totals.values()].some((total) => total.suggestedCents !== undefined))
    return [];
  return [
    {
      key: "suggested",
      label: "Suggested by AI ($)",
      labelTitle: "Part of the total whose category nobody has confirmed",
      emphasis: "plain",
      cell: (columnKey) => {
        const cents = totals.get(columnKey)?.suggestedCents;
        return cents === undefined
          ? null
          : formatCompactMatrixCurrency(cents / 100);
      },
    },
  ];
}
