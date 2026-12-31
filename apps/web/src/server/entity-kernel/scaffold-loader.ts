import type { Entity } from "@cubby/schemas/entity";

import {
  isEntityKernelEntity,
  loadAllEntityBindings,
  loadEntityScaffold,
} from "~/server/entity-kernel/plugins";
import type { EntityListScaffold } from "~/server/generic/list/repo/list";

/** Whether `entity` has a kernel list scaffold, without loading any repository. */
export const hasKernelScaffold = (entity: Entity): boolean =>
  isEntityKernelEntity(entity);

/**
 * Lazily load one entity's list scaffold from its repository port without
 * importing sibling repositories. Generic modules receive this function (or a
 * scaffold) from their caller instead of importing a domain or keeping a roster.
 */
export const loadKernelScaffold = async (
  entity: Entity,
): Promise<EntityListScaffold | undefined> => {
  if (!isEntityKernelEntity(entity)) return undefined;
  return loadEntityScaffold(entity);
};

/**
 * Lazy seam into the generated entity scaffold registry for batch callers
 * (search indexing and full-roster tests) that inspect multiple entities.
 * Single-entity callers should use `loadKernelScaffold` instead.
 */
export async function loadKernelScaffoldLookup(): Promise<
  (entity: Entity) => EntityListScaffold | undefined
> {
  const bindings = await loadAllEntityBindings();
  return (entity: Entity) =>
    Object.entries(bindings).find(([key]) => key === entity)?.[1].repository
      .scaffold;
}
