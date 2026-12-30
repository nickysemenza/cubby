import { generatedEntitySort } from "@cubby/schemas/entity-sort";

import type { EntitySortContract } from "./adapter";

/** An entity's declared sort fields and opening order. */
export const entitySort = (entity: string): EntitySortContract => {
  // SAFETY: `generatedEntitySort` is keyed by `Entity`; a kernel entity
  // without a declared `model.sort` is refused on the next line.
  const declared = (
    generatedEntitySort as Record<
      string,
      {
        fields: readonly [string, ...string[]];
        default: string;
        direction: "asc" | "desc";
      }
    >
  )[entity];
  if (declared === undefined)
    throw new Error(`${entity} has no generated model.sort.`);
  return {
    fields: declared.fields,
    default: declared.default,
    direction: declared.direction,
  };
};
