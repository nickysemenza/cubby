import { entityMutationItem } from "@cubby/schemas/entity-mutation";
import { shortcodeSchema } from "@cubby/schemas/identifiers";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import type { z } from "zod";

import { entityMutationOutputEntities } from "../generated/entity-read-keys.gen";
export { entityMutationOutputEntities };
export type EntityMutationOutputEntity =
  (typeof entityMutationOutputEntities)[number];

export type EntityMutationOutputByEntity = {
  [E in EntityMutationOutputEntity]: z.output<typeof entityMutationItem>;
};

type UnparsedMutationOutput = Parameters<ParseableSchema["parse"]>[0];
export function parseEntityMutationOutput<E extends EntityMutationOutputEntity>(
  entity: E,
  value: UnparsedMutationOutput,
): EntityMutationOutputByEntity[E] {
  const item = entityMutationItem.parse(value);
  shortcodeSchema(entity).parse(item.id);
  return item;
}
