import { ProblemItem } from "@cubby/schemas/problems";

import { ProblemItemsAction } from "~/domains/work-queue/ui/problem-items-action";
import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import {
  type EntityMergeResult,
  entityMergeMutationOptions,
} from "~/entity/entity-mutation";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { EntityMergeDialog } from "~/entity/merge/entity-merge-dialog";
import { useMergeUndo } from "~/entity/merge/merge-undo";
import type { WorkActionProps } from "~/entity/work-queue/work-actions";
import { Button } from "~/ui/primitives/button";
import { Stack } from "~/ui/surfaces/stack";

const deleteProduct = entityMutationOptionsFactory("product", "delete");

/**
 * Delete an orphaned product candidate. `deleteProducts` transactionally
 * revalidates all blocking edges and shelf reminders before committing.
 */
export function OrphanedDeleteFix({
  id,
  name,
  close,
}: {
  id: string;
  name: string;
  close: () => void;
}) {
  const remove = useActionMutation({
    mutationFn: deleteProduct,
    success: "Product deleted",
    onSuccess: close,
  });

  return (
    <Stack gap="sm">
      <p className="text-xs text-muted-foreground">
        Delete <span className="font-medium">{name}</span>? It has no inventory,
        no expenses, and isn't linked to an ingredient.
      </p>
      <Button
        size="sm"
        variant="destructive"
        onClick={() => remove.mutate({ ids: [id] })}
        disabled={remove.isPending}
      >
        Delete product
      </Button>
    </Stack>
  );
}

/**
 * Fold a brand-and-model group of Products into one through the shared
 * {@link EntityMergeDialog}; `entities.tsx`'s `product.mergeable` config
 * (keeperMode "ranked") supplies the picker. Every member is an equally
 * plausible keeper, so the picker starts on the first row. The card's `close`
 * doubles as the dialog's dismiss: the component mounts only while the card
 * is expanded.
 */
export function DuplicateProductMergeFix({
  variant,
  close,
}: {
  variant: ProblemItem<"duplicateProductIdentities">;
  close: () => void;
}) {
  const mergeUndo = useMergeUndo();
  const mutation = useActionMutation({
    mutationFn: entityMergeMutationOptions("product"),
    onSuccess: (result: EntityMergeResult<"product">) => {
      void mergeUndo.notifyMergeSuccess({
        entity: "product",
        survivorId: result.item.id,
        message: "Products merged",
      });
      close();
    },
  });
  return (
    <EntityMergeDialog
      entity="product"
      rows={variant.products}
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      onConfirm={(keepId, mergeIds) => {
        mutation.mutate({
          action: "merge",
          entity: "product",
          data: { keepId, mergeIds },
        });
      }}
      isPending={mutation.isPending}
    />
  );
}

/** `orphanedProducts:delete`: each orphan the detector lists, with Delete. */
export function OrphanedProductDeleteAction(props: WorkActionProps<"item">) {
  return (
    <ProblemItemsAction {...props} problemKey="orphanedProducts">
      {(item, close) => (
        <OrphanedDeleteFix id={item.id} name={item.name} close={close} />
      )}
    </ProblemItemsAction>
  );
}

/** `duplicateProductIdentities:merge`: each brand-and-model group's merge. */
export function DuplicateProductMergeAction(props: WorkActionProps<"item">) {
  return (
    <ProblemItemsAction {...props} problemKey="duplicateProductIdentities">
      {(variant, close) => (
        <DuplicateProductMergeFix variant={variant} close={close} />
      )}
    </ProblemItemsAction>
  );
}
