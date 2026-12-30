import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import type { EntityListParams } from "~/entity/entity-list";
import { useCompleteVocabulary } from "~/entity/hooks/use-all-entity-records";

// The vocabulary is labels, hierarchy and the record mark only. The full
// default projection returned every envelope and image (~3.8 MB for ~190
// categories) and was the most expensive list read per call; images load
// through the display-image read.
const input = {
  filters: {},
  pagination: { pageIndex: 0, pageSize: 500 },
  sort: [{ orderBy: "sortOrder", direction: "asc" }],
  fields: [
    "name",
    "aliases",
    "description",
    "parentId",
    "path",
    "feature",
    "emoji",
    "effectiveFeature",
    "groupOnly",
  ],
} satisfies EntityListParams<"productCategory">;

type ProductCategoryOut = DetailRecordOf<"productCategory">;
/** A vocabulary row: exactly the requested label, hierarchy and mark fields. */
export type ProductCategoryVocabularyRow = Pick<
  ProductCategoryOut,
  "id" | "name" | "parentId" | "aliases" | "description" | "groupOnly"
> & {
  fields: Pick<
    ProductCategoryOut["fields"],
    "path" | "feature" | "emoji" | "effectiveFeature"
  >;
};

/** A complete shared vocabulary: later pages must remain selectable, including
 * broad parents that a relevance-ranked first page might omit. */
export function useProductCategories(enabled = true) {
  return useCompleteVocabulary<"productCategory", ProductCategoryVocabularyRow>(
    "productCategory",
    input,
    enabled,
  );
}
