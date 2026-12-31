import { ProblemItemsAction } from "~/domains/work-queue/ui/problem-items-action";
import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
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
