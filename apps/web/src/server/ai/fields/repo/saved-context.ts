import {
  financeReviewContext,
  isFinanceReviewEntity,
} from "@cubby/schemas/field-suggestion-policy";

import {
  loadFinanceSuggestionContext,
  loadFinanceSuggestionContexts,
} from "~/domains/financial-transaction/server/repo/finance-suggestion-context";
import { loadProductSuggestionContext } from "~/domains/product/server/repo/product-suggestion-context";
import {
  loadVendorSuggestionContext,
  loadVendorSuggestionContexts,
} from "~/domains/vendor/server/repo/vendor-suggestion-context";
import type { Database } from "~/server/db/database";

/** Load linked facts once for a saved record, across all review targets. */
export async function savedSuggestionContext(
  db: Database,
  entity: string,
  code: string | undefined,
  targets: readonly string[],
) {
  if (!code) return null;
  if (entity === "product" && targets.includes("categoryId"))
    return loadProductSuggestionContext(db, code);
  if (!targets.some((target) => financeReviewContext(entity, target)))
    return null;
  if (isFinanceReviewEntity(entity, "finance"))
    return loadFinanceSuggestionContext(db, entity, code);
  if (isFinanceReviewEntity(entity, "vendor"))
    return loadVendorSuggestionContext(db, code);
  return null;
}

/** The same linked facts for many saved finance records, by record id. */
export async function savedFinanceContexts(
  db: Database,
  entity: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string, FinanceSavedSuggestionContext>> {
  if (isFinanceReviewEntity(entity, "finance"))
    return loadFinanceSuggestionContexts(db, entity, ids);
  if (isFinanceReviewEntity(entity, "vendor"))
    return loadVendorSuggestionContexts(db, ids);
  return new Map();
}

export type SavedSuggestionContext = Awaited<
  ReturnType<typeof savedSuggestionContext>
>;

type ProductSavedSuggestionContext = Extract<
  NonNullable<SavedSuggestionContext>,
  { kind: "product" }
>;

export type FinanceSavedSuggestionContext = Exclude<
  NonNullable<SavedSuggestionContext>,
  ProductSavedSuggestionContext
>;

export function isProductSavedContext(
  context: SavedSuggestionContext | undefined,
): context is ProductSavedSuggestionContext {
  return context != null && "kind" in context && context.kind === "product";
}
