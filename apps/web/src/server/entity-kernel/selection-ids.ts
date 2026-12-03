import { z } from "zod";

import {
  entitySelectionIdsInputSchema,
  entitySelectionIdsOutputSchema,
} from "~/contracts/entity-list.contract";
import { loadEntityReadBinding } from "~/server/entity-kernel/read-binding";

import type { EntityKernelContext } from "./adapter";
import { parseListFilters } from "./filter-tokens";
import { parseNesting } from "./list-input";

/** Explicit public IDs for bulk action preparation; never hydrates canonical records. */
export async function executeEntitySelectionIds(
  context: EntityKernelContext,
  value: z.input<typeof entitySelectionIdsInputSchema>,
) {
  const input = entitySelectionIdsInputSchema.parse(value);
  const binding = await loadEntityReadBinding(input.entity);
  const { ids, filters } = await parseListFilters(
    context,
    binding.schemas,
    input.filters,
  );
  const { scaffold } = binding.repository;
  if (scaffold === undefined)
    throw new Error(
      `${input.entity} has no canonical selection identity reader`,
    );
  return entitySelectionIdsOutputSchema.parse(
    await scaffold.selectionIds(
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
