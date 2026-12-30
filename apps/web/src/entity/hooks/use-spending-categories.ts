import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import type { EntityListParams } from "~/entity/entity-list";
import { useCompleteVocabulary } from "~/entity/hooks/use-all-entity-records";

// Full lightweight vocabulary so SpendingCategory pickers keep hierarchy and
// `groupOnly` flags for both blank tree views and typed searches.
const input = {
  filters: {},
  pagination: { pageIndex: 0, pageSize: 500 },
  sort: [{ orderBy: "name", direction: "asc" }],
  fields: ["name", "aliases", "parentId", "emoji", "groupOnly"],
} satisfies EntityListParams<"spendingCategory">;

type SpendingCategoryOut = DetailRecordOf<"spendingCategory">;
/** A vocabulary row: exactly the requested label, hierarchy and mark fields. */
export type SpendingCategoryVocabularyRow = Pick<
  SpendingCategoryOut,
  "id" | "name" | "parentId" | "aliases" | "groupOnly"
> & {
  fields: Pick<SpendingCategoryOut["fields"], "emoji">;
};

/** A complete shared vocabulary: later pages must remain selectable, including
 * broad parents that a relevance-ranked first page might omit. */
export function useSpendingCategories(enabled = true) {
  return useCompleteVocabulary<
    "spendingCategory",
    SpendingCategoryVocabularyRow
  >("spendingCategory", input, enabled);
}
