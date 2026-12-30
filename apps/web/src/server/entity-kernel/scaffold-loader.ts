import type { Entity } from "@cubby/schemas/entity";

import { loadAllEntityBindings } from "~/server/entity-kernel/plugins";
import type { EntityListScaffold } from "~/server/generic/list/repo/list";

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
