import { useCallback, useLayoutEffect, useRef, useState } from "react";

import {
  formatUncertainSaveMessage,
  getAppErrorDetails,
  isUncertainOperationError,
} from "~/lib/error-utils";
import { showErrorToast } from "~/ui/primitives/error-details";

import type { EntityEditResultFor } from "./intent-types";
import type {
  EditableEntity,
  EntityEditMutationData,
  EntityMutationPort,
} from "./types";
import { useEntityCommands } from "./use-entity-commands";

export interface EntityDetailUpdateInput<E extends EditableEntity> {
  id?: string;
  data: EntityEditMutationData<E, "update">;
}

export interface EntityDetailController<TData> {
  isEditing: boolean;
  error: string | undefined;
  isPending: boolean;
  startEditing(): void;
  submit(data: TData): void;
  cancel(): void;
}

/** Detail-page lifecycle adapter. Rich forms keep their field layout, while
 * the final ordinary update crosses one semantic command seam. */
export function useEntityDetailController<
  E extends EditableEntity,
  TData extends EntityDetailUpdateInput<E>,
>({
  entity,
  entityId,
  onSuccess,
  mutationPort,
}: {
  entity: E;
  entityId: string;
  onSuccess?: (result: EntityEditResultFor<E>) => void | Promise<void>;
  mutationPort?: EntityMutationPort;
}): EntityDetailController<TData> {
  const commands = useEntityCommands(
    entity,
    mutationPort ? { mutationPort } : undefined,
  );
  const [isEditing, setIsEditing] = useState(false);
  const [error, setError] = useState<string>();

  const [isPending, setIsPending] = useState(false);
  const generation = useRef(0);
  const invalidateAttempt = useCallback(() => {
    generation.current++;
  }, []);
  const reset = useCallback(() => {
    invalidateAttempt();
    setIsPending(false);
    setError(undefined);
  }, [invalidateAttempt]);

  useLayoutEffect(() => {
    reset();
    setIsEditing(false);
    return invalidateAttempt;
  }, [entity, entityId, reset, invalidateAttempt]);

  const submit = useCallback(
    (data: TData) => {
      const attempt = ++generation.current;
      setError(undefined);
      setIsPending(true);
      void commands
        .submit({
          operation: "update",
          intent: "full",
          id: data.id ?? entityId,
          data: data.data,
        })
        .then(async (execution) => {
          if (attempt !== generation.current) return;
          if (execution.operation !== "update") {
            throw new Error(
              `${entity} update returned ${execution.operation}.`,
            );
          }
          setIsEditing(false);
          try {
            await onSuccess?.(execution.result);
          } catch (cause) {
            showErrorToast(cause, "Saved, but follow-up work failed");
          }
        })
        .catch((cause: unknown) => {
          if (attempt !== generation.current) return;
          setError(
            isUncertainOperationError(cause)
              ? formatUncertainSaveMessage()
              : getAppErrorDetails(cause).message,
          );
        })
        .finally(() => {
          if (attempt === generation.current) setIsPending(false);
        });
    },
    [commands, entity, entityId, onSuccess],
  );

  return {
    isEditing,
    error,
    isPending,
    startEditing: () => {
      reset();
      setIsEditing(true);
    },
    submit,
    cancel: () => {
      reset();
      setIsEditing(false);
    },
  };
}
