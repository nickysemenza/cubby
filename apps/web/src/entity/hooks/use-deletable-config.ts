import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import type { UseMutationOptions } from "@tanstack/react-query";
import { useMemo } from "react";

import { entityLabel as labelFor } from "~/entity/entities";
import {
  type StandardEntity,
  browserKernelDeleteEntities,
  entityMutationOptionsFactory,
} from "~/entity/entity-contracts";
import { image } from "~/integrations/tanstack-query/generated/domains/image.gen";

type DeletableEntity = StandardEntity | "image";

export interface DeleteMutationVariables {
  ids: string[];
}

/** Every delete reports how many rows its operation actually removed. */
export interface DeleteMutationResult {
  deleted: number;
}

export type DeleteMutationOptions = UseMutationOptions<
  DeleteMutationResult,
  Error,
  DeleteMutationVariables
>;

function normalizedDeleteMutationOptions<TData extends DeleteMutationResult>(
  options: UseMutationOptions<TData, Error, DeleteMutationVariables>,
): DeleteMutationOptions {
  const {
    mutationFn,
    onError: _onError,
    onMutate: _onMutate,
    onSettled: _onSettled,
    onSuccess: _onSuccess,
    ...base
  } = options;
  if (!mutationFn)
    throw new Error("Delete mutation options require mutationFn.");
  return {
    ...base,
    mutationFn: async (variables, context) => {
      const result = await mutationFn(variables, context);
      return { deleted: result.deleted };
    },
  };
}

/** The delete affordance a list hook needs: how to call it, what to call it,
 * and which caches it moves. */
export interface DeletableConfig {
  mutationOptions: () => DeleteMutationOptions;
  entityLabel: string;
  /** Entity slug the delete acts on. */
  entity: DeletableEntity;
}

/** Contract delete option: `true` uses the entity label, or supply a custom dialog noun. */
export type ContractDeletableOption =
  | DeletableConfig
  | true
  | { entityLabel?: string };

/**
 * A list hook's delete affordance, resolved.
 *
 * `true` (or `{ entityLabel }`) means the entity's own Start-backed delete. A
 * full config is used as given; `undefined` means no delete.
 */
export function useContractDeletable(
  entity: BrowserRoutedEntity,
  deletable: ContractDeletableOption | undefined,
): DeletableConfig | undefined {
  const customLabel =
    deletable &&
    typeof deletable === "object" &&
    !("mutationOptions" in deletable)
      ? deletable.entityLabel
      : undefined;
  const fromContract = useMemo(() => {
    const entityLabel = customLabel ?? labelFor(entity);
    const kernelEntity = browserKernelDeleteEntities.find(
      (candidate) => candidate === entity,
    );
    if (kernelEntity) {
      return {
        mutationOptions: () =>
          normalizedDeleteMutationOptions(
            entityMutationOptionsFactory(kernelEntity, "delete")({}),
          ),
        entityLabel,
        entity: kernelEntity,
      };
    }
    if (entity === "image") {
      return {
        mutationOptions: () =>
          normalizedDeleteMutationOptions(image.delete.mutationOptions()),
        entityLabel,
        entity,
      };
    }
    return undefined;
  }, [entity, customLabel]);
  if (!deletable) return undefined;
  return typeof deletable === "object" && "mutationOptions" in deletable
    ? deletable
    : fromContract;
}
