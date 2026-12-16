import {
  parseShortcodeFor,
  type SpendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import { lazy, Suspense, useState } from "react";

import { named } from "~/domains/plugin-helpers";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import type { EntityActionHandles } from "~/entity/actions/entity-actions";
import { useStagedMerge } from "~/entity/actions/merge-entity-actions";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { Overlay } from "~/ui/surfaces/overlay";

const SpendingCategoryMergeReview = lazy(() =>
  named(
    import("~/domains/finance/ui/spending-classification-review"),
    "SpendingCategoryMergeReview",
  ),
);

function useMergeSpendingCategoriesEntityAction(): EntityActionHandles {
  const [review, setReview] = useState<{
    keepId: SpendingCategoryShortcode;
    mergeIds: SpendingCategoryShortcode[];
  } | null>(null);
  const action = useStagedMerge("spendingCategory", {
    isPending: false,
    mutateAsync: async ({ keepId, mergeIds }) => {
      setReview({
        keepId: parseShortcodeFor("spendingCategory", keepId),
        mergeIds: mergeIds.map((id) =>
          parseShortcodeFor("spendingCategory", id),
        ),
      });
    },
  });
  return {
    ...action,
    dialog: (
      <>
        {action.dialog}
        {review && (
          <Overlay
            open
            onOpenChange={(open) => {
              if (!open) setReview(null);
            }}
            title="Review spending category merge"
            description="Preview how past spending moves before applying the merge."
            onCancel={() => setReview(null)}
          >
            <Suspense fallback={null}>
              <SpendingCategoryMergeReview {...review} />
            </Suspense>
          </Overlay>
        )}
      </>
    ),
  };
}

export const plugin = defineEntityWebPlugin("spendingCategory")({
  entityActions: [
    defineEntityAction({
      verb: "merge",
      entities: ["spendingCategory"],
      arity: "multi",
      surfaces: ["selection"],
      minSelection: 2,
      group: "organize",
      priority: 100,
      use: useMergeSpendingCategoriesEntityAction,
    }),
  ],
});
