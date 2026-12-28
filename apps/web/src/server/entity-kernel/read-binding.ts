import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import type { z } from "zod";

import type { EntityBindingSchemas, EntityKernelReadBinding } from "./adapter";
import type { EntityKernelEntity } from "./contracts";
import * as plugins from "./plugins";

type EntityReadSchemas = EntityBindingSchemas & {
  id: ParseableSchema<string>;
  filters: z.ZodObject;
  detail: z.ZodObject;
};
/** Load one canonical repository without admitting its write methods to read callers. */
export async function loadEntityReadBinding(
  entity: EntityKernelEntity,
): Promise<EntityKernelReadBinding<EntityKernelEntity, EntityReadSchemas>> {
  return plugins.repositoryReadBinding(entity).load();
}
