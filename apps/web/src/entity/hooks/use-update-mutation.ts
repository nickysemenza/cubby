import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useQueryClient, type UseMutationOptions } from "@tanstack/react-query";
import { useMemo } from "react";

import type { EditableFieldValue } from "~/entity/display/entity-display";
import {
  canEditInlineField,
  inlineEditRevision,
} from "~/entity/editing/inline-edit";
import { readInlineEditReview } from "~/entity/editing/inline-edit-review";
import type { EntityMutationPort } from "~/entity/editing/types";
import { entityLabel } from "~/entity/entities";
import type { EntityMutationData } from "~/entity/entity-contracts";
import {
  entityMutationOptionsFactory,
  isGeneratedBrowserCrudEntity,
  type EntityMutationOptionsFactory,
  type StandardEntity,
} from "~/entity/entity-contracts";
import { getAppErrorDetails } from "~/lib/error-utils";
import { savedWithBackgroundWork } from "~/lib/recompute-summary";
import { CellSaveConflict } from "~/ui/data-ink/table/cell-save-conflict";

import {
  useActionMutation,
  useEntityActionMutation,
} from "./use-action-mutation";

/** Entity-update convenience wrapper with the standard result-aware toast. */
export function useUpdateMutation<E extends StandardEntity>({
  mutationFn,
  entity,
  mutationPort,
}: {
  mutationFn: EntityMutationOptionsFactory<E, "update">;
  entity: E;
  /** Test seam: a local operation adapter in place of the Start transport. */
  mutationPort?: EntityMutationPort;
}) {
  const label = entityLabel(entity);
  return useEntityActionMutation({
    mutationFn,
    entity,
    operation: "update",
    mutationPort,
    intent: "full",
    successToastId: `entity-updated:${entity}`,
    success: (data: EntityMutationData<E, "update">) =>
      savedWithBackgroundWork(data.sideEffects, `${label} updated`),
    error: (error) =>
      getAppErrorDetails(error).reason === "RECORD_EDIT_STALE"
        ? "This record changed while you were editing."
        : getErrorMessage(error) || `Failed to update ${label.toLowerCase()}`,
  });
}

/** A generic column set's manifest-backed scalar write. */
type EntityFieldSave = (
  row: { id: string },
  field: string,
  value: EditableFieldValue,
) => Promise<void>;

/**
 * The `onSaveField` a generic list or embedded relation table hands
 * `createEntityDisplayColumns`, or `undefined` when `entity` has no standard
 * update command (such as image) so those columns stay read-only. The hook
 * count is constant: a non-CRUD entity binds the mutation to `"product"` and
 * never invokes it.
 */
export function useEntityFieldSave(
  entity: string,
  options?: { mutationPort?: EntityMutationPort },
): EntityFieldSave | undefined {
  const queryClient = useQueryClient();
  const standard = isGeneratedBrowserCrudEntity(entity);
  const mutationEntity: StandardEntity = standard ? entity : "product";
  const { mutateAsync } = useUpdateMutation({
    mutationFn: entityMutationOptionsFactory(mutationEntity, "update"),
    entity: mutationEntity,
    mutationPort: options?.mutationPort,
  });
  return useMemo(
    () =>
      standard
        ? async (
            row: { id: string },
            field: string,
            value: EditableFieldValue,
          ) => {
            if (!canEditInlineField(entity, row, field))
              throw new Error(
                "This field is unavailable for editing. Reload the record.",
              );
            const save = async (expectedRevision?: string): Promise<void> => {
              try {
                await mutateAsync({
                  id: row.id,
                  data: { [field]: value },
                  ...(expectedRevision === undefined
                    ? {}
                    : { expectedRevision }),
                });
              } catch (error) {
                if (
                  expectedRevision === undefined ||
                  getAppErrorDetails(error).reason !== "RECORD_EDIT_STALE"
                )
                  throw error;
                throw new CellSaveConflict(error, expectedRevision, () =>
                  readInlineEditReview(
                    queryClient,
                    entity,
                    row,
                    field,
                    value,
                    expectedRevision,
                    save,
                  ),
                );
              }
            };
            await save(inlineEditRevision(row));
          }
        : undefined,
    [entity, standard, mutateAsync, queryClient],
  );
}

/** Image uses its specialized browser transport rather than entity editing. */
export function useImageUpdateMutation<TData, TVariables, TContext>({
  mutationFn,
}: {
  mutationFn: () => UseMutationOptions<TData, Error, TVariables, TContext>;
}) {
  const label = entityLabel("image");
  return useActionMutation({
    mutationFn,
    successToastId: "entity-updated:image",
    success: `${label} updated`,
    error: (error) =>
      getErrorMessage(error) || `Failed to update ${label.toLowerCase()}`,
  });
}
