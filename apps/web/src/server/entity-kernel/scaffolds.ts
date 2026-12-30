import type { Entity } from "@cubby/schemas/entity";
import { ownValue } from "@cubby/schemas/values/record";

import { ENTITY_KERNEL_BINDINGS } from "~/server/generated/entity-kernel-runtime.gen";
import type { EntityListScaffold } from "~/server/generic/list/repo/list";

/**
 * An entity's list scaffold, read from its repository port. Generic modules
 * receive this function (or a scaffold) from their caller instead of
 * importing a domain or keeping a roster.
 */
export const kernelScaffold = (
  entity: Entity,
): EntityListScaffold | undefined =>
  ownValue(ENTITY_KERNEL_BINDINGS, entity)?.repository.scaffold;
