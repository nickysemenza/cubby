import {
  parseShortcodeFor,
  type SpendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import { lazy, Suspense, useState } from "react";

import { named } from "~/domains/plugin-helpers";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import { entityActionRowTitle } from "~/entity/actions/entity-action-runtime";
import type { EntityActionHandles } from "~/entity/actions/entity-actions";
import { useStagedDialogAction } from "~/entity/actions/use-staged-dialog-action";
import { EntityMergeDialog } from "~/entity/merge/entity-merge-dialog";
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
  const [applying, setApplying] = useState(false);
  const { items, stage, finish } = useStagedDialogAction((row) => ({
    ...row,
    name: entityActionRowTitle(row, "spendingCategory"),
  }));
  const cancel = () => {
    if (applying) return;
    setReview(null);
    finish(false);
  };
  return {
    run: (rows) => {
      if (review) return Promise.resolve({ success: false });
      return stage(rows);
    },
    rowMenuItem: () => null,
    dialog: (
      <>
        {!review && items.length > 0 && (
          <EntityMergeDialog
            entity="spendingCategory"
            rows={items}
            keeper={items[0]}
            initialAliasIds={items.slice(1).map((row) => row.id)}
            open
            isPending={false}
            onOpenChange={(open) => {
              if (!open) cancel();
            }}
            onConfirm={(keepId, mergeIds) => {
              setReview({
                keepId: parseShortcodeFor("spendingCategory", keepId),
                mergeIds: mergeIds.map((id) =>
                  parseShortcodeFor("spendingCategory", id),
                ),
              });
            }}
          />
        )}
        {review && (
          <Overlay
            open
            onOpenChange={(open) => {
              if (!open) cancel();
            }}
            title="Review spending category merge"
            description="Preview how past spending moves before applying the merge."
            onCancel={cancel}
            pending={applying}
          >
            <Suspense fallback={null}>
              <SpendingCategoryMergeReview
                {...review}
                onApplied={() => finish(true)}
                onApplyingChange={setApplying}
                onCancel={cancel}
              />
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
