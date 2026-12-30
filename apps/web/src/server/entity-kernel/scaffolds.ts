import type { Entity } from "@cubby/schemas/entity";

import { ENTITY_KERNEL_ENTITIES } from "~/server/entity-kernel/contracts";
import { loadEntityScaffold } from "~/server/entity-kernel/plugins";
import type { EntityListScaffold } from "~/server/generic/list/repo/list";

const kernelEntities = new Set<string>(ENTITY_KERNEL_ENTITIES);

/** Whether `entity` has a kernel list scaffold, without loading any repository. */
export const hasKernelScaffold = (entity: Entity): boolean =>
  kernelEntities.has(entity);

/**
 * Lazily load one entity's list scaffold from its repository port without
 * importing sibling repositories. Generic modules receive this function (or a
 * scaffold) from their caller instead of importing a domain or keeping a roster.
 */
export const loadKernelScaffold = async (
  entity: Entity,
): Promise<EntityListScaffold | undefined> => {
  if (!kernelEntities.has(entity)) return undefined;
  // SAFETY: `kernelEntities` is populated from `ENTITY_KERNEL_ENTITIES`.
  return loadEntityScaffold(entity as (typeof ENTITY_KERNEL_ENTITIES)[number]);
};
