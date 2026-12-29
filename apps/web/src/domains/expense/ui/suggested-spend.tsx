import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { formatCurrency, formatDecimal } from "~/lib/number-format";
import { formatCompactMatrixCurrency } from "~/ui/data-ink/matrix/matrix-export";
import type { CrossTabFooterRow } from "~/ui/data-ink/matrix/relational-matrix";

/** Add amounts that are absent when nothing is suggested, keeping them absent. */
export const addSuggested = (left?: number, right?: number) =>
  left === undefined && right === undefined
    ? undefined
    : (left ?? 0) + (right ?? 0);

/**
 * How much of a category total rests on suggestions nobody confirmed. Zero
 * still says so: suggested charges and refunds can cancel out.
 */
export function suggestedSpendText(dollars: number | null | undefined) {
  if (dollars == null) return null;
  return dollars === 0
    ? "includes suggested spending"
    : `includes ${formatCurrency(dollars)} suggested`;
}

/**
 * What a displayed number is: the current-period amount the suggested part was
 * measured for, another number of one period, or both periods compared.
 */
export type SuggestedBasis =
  | "currentAmount"
  | "current"
  | "previous"
  | "comparison";

interface SuggestedParts {
  /** The current period's suggested dollars. */
  amount: number | null | undefined;
  /** The comparison period's, or whether it has any. */
  previous?: number | boolean | null;
}

/**
 * The note a displayed number carries. Only the amount the suggested part
 * belongs to can name it; anything else just says suggestions are in there.
 */
export function suggestedNoteText(
  basis: SuggestedBasis,
  { amount, previous }: SuggestedParts,
) {
  if (basis === "currentAmount") return suggestedSpendText(amount);
  const inCurrent = basis !== "previous" && amount != null;
  const inPrevious =
    basis !== "current" && previous != null && previous !== false;
  return inCurrent || inPrevious ? "includes suggestions" : null;
}

export function SuggestedSpendNote({
  basis = "currentAmount",
  amount,
  previous,
  className,
}: SuggestedParts & { basis?: SuggestedBasis; className?: string }) {
  const text = suggestedNoteText(basis, { amount, previous });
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
      Suggested:{" "}
      {suggested
        .map(({ label, amount }) => `${label} ${formatCurrency(amount ?? 0)}`)
        .join(", ")}{" "}
      <Link
        to="/categories/suggested"
        className="text-link underline-offset-4 hover:underline"
      >
        Review
      </Link>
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
      label: "Suggested ($)",
      labelTitle: "Part of the total whose category nobody has confirmed",
      emphasis: "plain",
      cell: (columnKey) => {
        const cents = totals.get(columnKey)?.suggestedCents;
        return cents === undefined
          ? null
          : formatCompactMatrixCurrency(cents / 100);
      },
      exportCell: (columnKey) => {
        const cents = totals.get(columnKey)?.suggestedCents;
        return cents === undefined
          ? ""
          : formatDecimal(cents / 100, 2).replace("−", "-");
      },
    },
  ];
}
