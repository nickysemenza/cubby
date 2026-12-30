import { z } from "zod";

import {
  entitySelectionIdsInputSchema,
  entitySelectionIdsOutputSchema,
} from "~/contracts/entity-list.contract";
import { loadEntityListBinding } from "~/server/entity-kernel/plugins";

import type { EntityKernelContext } from "./adapter";
import { parseListFilters } from "./filter-tokens";
import { parseNesting } from "./list-input";

/** Explicit public IDs for bulk action preparation; never hydrates canonical records. */
export async function executeEntitySelectionIds(
  context: EntityKernelContext,
  value: z.input<typeof entitySelectionIdsInputSchema>,
) {
  const input = entitySelectionIdsInputSchema.parse(value);
  const binding = await loadEntityListBinding(input.entity);
  const { ids, filters } = await parseListFilters(
    context,
    binding.schemas,
    input.filters,
  );
  return entitySelectionIdsOutputSchema.parse(
    await binding.scaffold.selectionIds(
      context.db,
      {
        ...filters,
        ...(ids === undefined ? {} : { ids }),
        nesting: parseNesting(binding, input.nesting),
        resultMembership: input.resultMembership,
      },
      input,
    ),
  );
}
