import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";

import { entities, entityDetailLink } from "~/entity/entities";
import { showErrorToast } from "~/ui/primitives/error-details";

import type { EntityEditResultFor } from "./intent-types";
import type { EditableEntity, EntityEditMutationData } from "./types";
import { useEntityCommands } from "./use-entity-commands";

/** Surface lifecycle adapter for rich create forms that own specialized RHF
 * state. The form supplies one domain payload; commands own the write. */
export function useEntityCreateController<
  E extends EditableEntity,
  TData extends EntityEditMutationData<E, "create">,
>(
  entity: E,
  callbacks?: {
    onSuccess?: (result: EntityEditResultFor<E>) => void | Promise<void>;
    onError?: () => void;
  },
) {
  const navigate = useNavigate();
  const commands = useEntityCommands(entity);
  const [error, setError] = useState<string>();
  const accepted = useRef<EntityEditResultFor<E> | undefined>(undefined);
  const inFlight = useRef<Promise<EntityEditResultFor<E>> | undefined>(
    undefined,
  );
  const [savedResult, setSavedResult] = useState<EntityEditResultFor<E>>();
  const [isOpening, setIsOpening] = useState(false);
  const openSavedRecord = async () => {
    const result = accepted.current;
    if (!result) return;
    setIsOpening(true);
    try {
      await navigate(entityDetailLink(entity, result.id));
    } catch (cause) {
      showErrorToast(cause, "Saved, but opening the record failed");
    } finally {
      setIsOpening(false);
    }
  };
  const write = async (data: TData) => {
    setError(undefined);
    let result: EntityEditResultFor<E>;
    try {
      const execution = await commands.submit({
        operation: "create",
        intent: "full",
        data,
      });
      if (execution.operation !== "create") {
        throw new Error(`${entity} create returned ${execution.operation}.`);
      }
      result = execution.result;
    } catch (cause) {
      setError(getErrorMessage(cause));
      callbacks?.onError?.();
      throw cause;
    }
    accepted.current = result;
    setSavedResult(result);
    try {
      await callbacks?.onSuccess?.(result);
    } catch (cause) {
      showErrorToast(cause, "Saved, but follow-up work failed");
    }
    await openSavedRecord();
    return result;
  };
  const submitAsync = (data: TData) => {
    if (inFlight.current) return inFlight.current;
    if (accepted.current) return Promise.resolve(accepted.current);
    inFlight.current = write(data).finally(() => {
      inFlight.current = undefined;
    });
    return inFlight.current;
  };
  return {
    error,
    isPending: commands.isPending,
    isOpening,
    savedResult,
    openSavedRecord,
    // SILENT: `submitAsync` stores the failure in `error` above before
    // rethrowing; `submit` is the fire-and-forget form of the same call.
    submit: (data: TData) => void submitAsync(data).catch(() => undefined),
    submitAsync,
    cancel: () => navigate({ to: `/${entities[entity].basePath}` }),
  };
}
