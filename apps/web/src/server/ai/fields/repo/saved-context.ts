import {
  financeReviewContext,
  isFinanceReviewEntity,
} from "@cubby/schemas/field-suggestion-policy";

import { loadFinanceSuggestionContext } from "~/domains/financial-transaction/server/repo/finance-suggestion-context";
import { loadVendorSuggestionContext } from "~/domains/vendor/server/repo/vendor-suggestion-context";
import type { Database } from "~/server/db/database";

/** Load linked facts once for a saved record, across all review targets. */
export async function savedSuggestionContext(
  db: Database,
  entity: string,
  code: string | undefined,
  targets: readonly string[],
) {
  if (!code || !targets.some((target) => financeReviewContext(entity, target)))
    return null;
  if (isFinanceReviewEntity(entity, "finance"))
    return loadFinanceSuggestionContext(db, entity, code);
  if (isFinanceReviewEntity(entity, "vendor"))
    return loadVendorSuggestionContext(db, code);
  return null;
}

export type SavedSuggestionContext = Awaited<
  ReturnType<typeof savedSuggestionContext>
>;
