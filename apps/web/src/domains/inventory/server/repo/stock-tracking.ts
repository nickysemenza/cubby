import type { FieldResolution } from "@cubby/schemas/field-resolution";

import { type CategoryDecision } from "~/server/db/computed/product-category-sql";

/**
 * ADR 0013: a record's own stock-tracking decision wins; otherwise the
 * nearest category decision above it applies; with neither it is undecided.
 * One shape for a Product (fallback: its category's effective decision) and a
 * Product or Spending Category (fallback: its nearest deciding ancestor).
 */
export const resolveCategoryDecisionField = (
  stored: boolean | null,
  fallback: CategoryDecision | null,
  ownSource: string,
  sourceKind: "productCategory" | "spendingCategory" = "productCategory",
): FieldResolution => {
  const fallbackValue = fallback?.value ?? null;
  const fallbackSource =
    fallback?.id && fallbackValue !== null
      ? {
          entityKind: sourceKind,
          entityId: fallback.id,
          name: fallback.name,
        }
      : null;
  return {
    mode: stored === null ? "inherit" : "explicit",
    storedValue: stored,
    value: stored ?? fallbackValue,
    fallbackValue,
    source: stored !== null ? ownSource : (fallback?.name ?? "undecided"),
    sourceEntity: stored === null ? fallbackSource : null,
    fallbackSource,
    evaluation:
      fallback?.evaluation ??
      (fallbackSource
        ? [{ ...fallbackSource, value: fallbackValue, assigned: true }]
        : []),
    matchesFallback: stored !== null && stored === fallbackValue,
    canReset: stored !== null,
  };
};
