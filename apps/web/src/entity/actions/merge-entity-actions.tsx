import { entityRoster } from "@cubby/schemas/entity-roster";
import {
  parseShortcodeFor,
  type SpendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import type { MergeVendorsInput } from "@cubby/schemas/vendor";
import { type ComponentProps, Suspense, useState } from "react";
import { z } from "zod";

import { entityPluralLabel } from "~/entity/entities";
import {
  entityMergeMutationOptions,
  type MergeCommand,
} from "~/entity/entity-mutation";
import {
  type FeatureRegistry,
  featureRegistry,
} from "~/entity/feature-registry";
import { generatedBrowserCrudEntities } from "~/entity/generated/entity-routes.gen";
import { ingredient } from "~/integrations/tanstack-query/generated/domains/ingredient.gen";
import { savedWithBackgroundWork } from "~/lib/recompute-summary";
import { Overlay } from "~/ui/surfaces/overlay";

import { useActionMutation } from "../hooks/use-action-mutation";
import { EntityMergeDialog } from "../merge/entity-merge-dialog";
import { VerbMenuItem } from "./action-verb-ui";
import { defineEntityAction } from "./entity-action-definition";
import type { EntityActionHandles, EntityActionRow } from "./entity-actions";
import { useStagedDialogAction } from "./use-staged-dialog-action";

function SpendingCategoryMergeReviewFill(
  props: ComponentProps<
    FeatureRegistry["components"]["SpendingCategoryMergeReview"]
  >,
) {
  const { SpendingCategoryMergeReview } = featureRegistry().components;
  return <SpendingCategoryMergeReview {...props} />;
}

type MergeEntity = MergeCommand["entity"] | "ingredient" | "vendor";

/** A `mergeFlow: "specialized"` entity has its own handler below; the rest share the kernel dialog. */
const isKernelMergeEntity = (
  entity: (typeof generatedBrowserCrudEntities)[number],
): entity is MergeCommand["entity"] =>
  entityRoster[entity].merge && entityRoster[entity].mergeFlow === "generic";

/** Every kernel-merged entity without a bespoke handler gets the generic merge. */
const kernelMergeEntities =
  generatedBrowserCrudEntities.filter(isKernelMergeEntity);

type MergeRow = EntityActionRow & { name: string };
export type MergeMutation<TOutput> = {
  mutateAsync: (input: {
    keepId: string;
    mergeIds: string[];
  }) => Promise<TOutput>;
  isPending: boolean;
};

const asMergeRow = (row: EntityActionRow): MergeRow => ({
  ...row,
  name: row.name || row.id,
});

const purchaseMergeRowSchema = z.object({ vendorId: z.string() }).passthrough();

export function useStagedMerge<TOutput>(
  entity: MergeEntity,
  mutation: MergeMutation<TOutput>,
): EntityActionHandles {
  const { items: rows, stage, finish } = useStagedDialogAction(asMergeRow);

  return {
    run: stage,
    rowMenuItem: (row) => (
      <VerbMenuItem
        verb="merge"
        disabled={mutation.isPending}
        disabledReason={
          mutation.isPending
            ? `A ${entity} merge is already running.`
            : undefined
        }
        onSelect={(event) => {
          event.stopPropagation();
          void stage([row]);
        }}
      />
    ),
    availability: () =>
      mutation.isPending
        ? {
            status: "disabled",
            reason: `A ${entity} merge is already running.`,
          }
        : { status: "available" },
    // Mounted only while staged so a closed form never runs its hooks.
    dialog:
      rows.length > 0 ? (
        <EntityMergeDialog
          entity={entity}
          rows={rows}
          keeper={rows[0]}
          initialAliasIds={rows.slice(1).map((row) => row.id)}
          open={rows.length > 0}
          onOpenChange={(open) => {
            if (!open) finish(false);
          }}
          onConfirm={async (keepId, mergeIds) => {
            await mutation.mutateAsync({ keepId, mergeIds });
            finish(true);
          }}
          isPending={mutation.isPending}
        />
      ) : null,
  };
}

function useMergeVendorsEntityAction(): EntityActionHandles {
  const [review, setReview] = useState<MergeVendorsInput | null>(null);
  const action = useStagedMerge("vendor", {
    isPending: false,
    mutateAsync: async ({ keepId, mergeIds }) => {
      setReview({
        keepId: parseShortcodeFor("vendor", keepId),
        mergeIds: mergeIds.map((id) => parseShortcodeFor("vendor", id)),
      });
    },
  });
  const close = () => setReview(null);
  return {
    ...action,
    dialog: (
      <>
        {action.dialog}
        {review && (
          <Overlay
            open
            title="Review Vendor merge"
            description="Decide which Purchases share an order before merging Vendors."
            onCancel={close}
            onOpenChange={(open) => {
              if (!open) close();
            }}
          >
            <Suspense fallback={null}>
              <VendorMergeReviewFill input={review} close={close} />
            </Suspense>
          </Overlay>
        )}
      </>
    ),
  };
}

function VendorMergeReviewFill(
  props: ComponentProps<FeatureRegistry["components"]["VendorMergeReview"]>,
) {
  const { VendorMergeReview } = featureRegistry().components;
  return <VendorMergeReview {...props} />;
}

function useMergeIngredientsEntityAction(): EntityActionHandles {
  const mutation = useActionMutation({
    mutationFn: ingredient.merge.mutationOptions,
    success: (result) =>
      savedWithBackgroundWork(result.sideEffects, "Ingredients merged"),
  });
  return useStagedMerge("ingredient", mutation);
}

/** A kernel merge mutation behind the `{ keepId, mergeIds }` dialog shape. */
const kernelMerge = <TOutput,>(
  entity: MergeCommand["entity"],
  mutation: {
    mutate: (command: MergeCommand) => void;
    mutateAsync: (command: MergeCommand) => Promise<TOutput>;
    isPending: boolean;
  },
) => {
  type Data = Parameters<MergeMutation<TOutput>["mutateAsync"]>[0];
  return {
    isPending: mutation.isPending,
    mutate: (data: Data) => mutation.mutate({ action: "merge", entity, data }),
    mutateAsync: (data: Data) =>
      mutation.mutateAsync({ action: "merge", entity, data }),
  };
};

/**
 * A category merge reclassifies historical spending, so confirming the keeper
 * opens the reviewed preview; only its apply step runs the merge.
 */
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
              <SpendingCategoryMergeReviewFill {...review} />
            </Suspense>
          </Overlay>
        )}
      </>
    ),
  };
}

function useKernelMergeEntityAction(
  entity: MergeCommand["entity"],
): EntityActionHandles {
  const mutation = useActionMutation({
    mutationFn: entityMergeMutationOptions(entity),
    success: `${entityPluralLabel(entity)} merged`,
  });
  return useStagedMerge(entity, kernelMerge(entity, mutation));
}

function useMergePurchasesEntityAction(): EntityActionHandles {
  const mutation = useActionMutation({
    mutationFn: entityMergeMutationOptions("purchase"),
    success: "Purchases merged",
  });
  const action = useStagedMerge("purchase", kernelMerge("purchase", mutation));
  const baseAvailability = action.availability;
  return {
    ...action,
    availability: (context) => {
      const base = baseAvailability?.(context);
      if (base && base.status !== "available") return base;
      if (context.rows.length < 2) return { status: "available" };
      const vendorIds = context.rows.map((row) => {
        const parsed = purchaseMergeRowSchema.safeParse(row);
        return parsed.success ? parsed.data.vendorId : null;
      });
      return vendorIds.every(
        (vendorId) => vendorId !== null && vendorId === vendorIds[0],
      )
        ? { status: "available" }
        : {
            status: "disabled",
            reason: "Purchases must share a vendor before they can be merged.",
          };
    },
  };
}

export const mergeEntityActionDefinitions = [
  defineEntityAction({
    verb: "merge",
    entities: ["ingredient"],
    arity: "both",
    minSelection: 2,
    group: "organize",
    priority: 100,
    use: useMergeIngredientsEntityAction,
  }),
  defineEntityAction({
    verb: "merge",
    entities: kernelMergeEntities,
    arity: "both",
    minSelection: 2,
    group: "organize",
    priority: 100,
    use: useKernelMergeEntityAction,
  }),
  defineEntityAction({
    verb: "merge",
    entities: ["vendor"],
    arity: "both",
    minSelection: 2,
    group: "organize",
    priority: 100,
    use: useMergeVendorsEntityAction,
  }),
  defineEntityAction({
    verb: "merge",
    entities: ["spendingCategory"],
    // The ranked dialog needs a second category to merge in.
    arity: "multi",
    surfaces: ["selection"],
    minSelection: 2,
    group: "organize",
    priority: 100,
    use: useMergeSpendingCategoriesEntityAction,
  }),
  defineEntityAction({
    verb: "merge",
    entities: ["purchase"],
    arity: "both",
    minSelection: 2,
    group: "organize",
    priority: 100,
    use: useMergePurchasesEntityAction,
  }),
] as const;
