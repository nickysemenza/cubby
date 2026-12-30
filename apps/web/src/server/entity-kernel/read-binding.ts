import type { EntityKernelReadBinding } from "./adapter";
import type { EntityKernelEntity } from "./contracts";
import type { EntityReadSchemas } from "./plugin-types";
import * as plugins from "./plugins";
/** Load one canonical repository without admitting its write methods to read callers. */
export async function loadEntityReadBinding(
  entity: EntityKernelEntity,
): Promise<EntityKernelReadBinding<EntityKernelEntity, EntityReadSchemas>> {
  return plugins.repositoryReadBinding(entity).load();
}
