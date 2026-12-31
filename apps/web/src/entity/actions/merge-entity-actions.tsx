import { entityRoster } from "@cubby/schemas/entity-roster";

import { entityPluralLabel } from "~/entity/entities";
import {
  type EntityMergeResult,
  entityMergeMutationOptions,
  type MergeCommand,
} from "~/entity/entity-mutation";
import { generatedBrowserCrudEntities } from "~/entity/generated/entity-routes.gen";

import { useActionMutation } from "../hooks/use-action-mutation";
import { EntityMergeDialog } from "../merge/entity-merge-dialog";
import { useMergeUndo } from "../merge/merge-undo";
import { VerbMenuItem } from "./action-verb-ui";
import { defineEntityAction } from "./entity-action-definition";
import { entityActionRowTitle } from "./entity-action-runtime";
import type { EntityActionHandles, EntityActionRow } from "./entity-actions";
import { useStagedDialogAction } from "./use-staged-dialog-action";

type MergeEntity = MergeCommand["entity"] | "ingredient" | "vendor";

/** A `mergeFlow: "specialized"` entity has its own handler on its plugin; the rest share the kernel dialog. */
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

const asMergeRow = (row: EntityActionRow, entity: MergeEntity): MergeRow => ({
  ...row,
  name: entityActionRowTitle(row, entity),
});

export function useStagedMerge<TOutput>(
  entity: MergeEntity,
  mutation: MergeMutation<TOutput>,
): EntityActionHandles {
  const {
    items: rows,
    stage,
    finish,
  } = useStagedDialogAction((row) => asMergeRow(row, entity));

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

/** A kernel merge mutation behind the `{ keepId, mergeIds }` dialog shape. */
export const kernelMerge = <TOutput,>(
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
    mutateAsync: (data: Data) =>
      mutation.mutateAsync({ action: "merge", entity, data }),
  };
};

function useKernelMergeEntityAction(
  entity: MergeCommand["entity"],
): EntityActionHandles {
  const mergeUndo = useMergeUndo();
  const mutation = useActionMutation({
    mutationFn: entityMergeMutationOptions(entity),
    onSuccess: (result: EntityMergeResult<MergeCommand["entity"]>) => {
      void mergeUndo.notifyMergeSuccess({
        entity,
        survivorId: result.item.id,
        message: `${entityPluralLabel(entity)} merged`,
      });
    },
  });
  return useStagedMerge(entity, kernelMerge(entity, mutation));
}

export const kernelMergeEntityActionDefinition = defineEntityAction({
  verb: "merge",
  entities: kernelMergeEntities,
  arity: "both",
  minSelection: 2,
  group: "organize",
  priority: 100,
  use: useKernelMergeEntityAction,
});
