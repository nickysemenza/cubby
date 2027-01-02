import { z } from "zod";

import { entityListContract } from "~/contracts/entity-list.contract";
import { webListWorkflows } from "~/entity/actions/action-read-fields";
import { entityListInputSchema } from "~/entity/model/list-contracts";
import type { ListPresentation } from "~/entity/model/read-presentation";
import { loadEntityListSchemas } from "~/entity/model/read-schemas/loaders";
import { resolveFilterTokens } from "~/server/entity-kernel/filter-tokens";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { executeEntitySelectionIds } from "~/server/entity-kernel/selection-ids";
import { createAppError } from "~/server/errors/app-error";
import {
  entityActionReadFields,
  withEntityActionStates,
} from "~/server/generic/actions/entity-action-states";
import {
  computeEntityListRecordStates,
  entityListPresentation,
} from "~/server/operation-runtime/entity-presentation.server";
import { readListWithInlineEdit } from "~/server/operation-runtime/list-inline-edit.server";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

function assertListFoldInput(input: {
  entity: string;
  foldGroups?: boolean;
  foldGroupLeaderId?: string;
}) {
  if (input.foldGroups === true && input.foldGroupLeaderId !== undefined)
    throw createAppError(
      "INVALID_LIST_INPUT",
      "Cannot combine foldGroups and foldGroupLeaderId in one list request.",
    );
  if (
    (input.foldGroups === true || input.foldGroupLeaderId !== undefined) &&
    input.entity !== "product"
  )
    throw createAppError(
      "INVALID_LIST_INPUT",
      `Group folding is supported on product lists only, not ${input.entity}.`,
    );
}

function withListRecordStates(
  entity: Parameters<typeof computeEntityListRecordStates>[0],
  pagePresentation: { presentation: ListPresentation } | undefined,
  items: readonly unknown[],
) {
  if (!pagePresentation) return undefined;
  const recordStates = computeEntityListRecordStates(entity, items);
  return {
    presentation: {
      ...pagePresentation.presentation,
      ...(recordStates && { recordStates }),
    },
  };
}

/**
 * The client declares type-only `z.custom` schemas for the generic entity
 * operations; the server owns runtime validation via `input`/`output`
 * overrides, and the output schema depends on the parsed input's entity.
 */
export const entityListHandlers = implementOperationDomain(entityListContract, {
  selectionIds: executeEntitySelectionIds,
  facetCounts: async (context, input) =>
    (await listOperations(input.entity)).facets(context, input),
  viewCounts: async (context, input) =>
    (await listOperations(input.entity)).viewCounts(context, input),
  list: {
    input: entityListInputSchema,
    run: async (context, input) => {
      assertListFoldInput(input);
      const schemas = await loadEntityListSchemas(input.entity);
      const pendingEmail =
        input.entity === "email" && input.filters.pendingRelevance === true;
      if (
        input.entity === "email" &&
        input.filters.relevanceAfter !== undefined &&
        !pendingEmail
      )
        throw createAppError(
          "INVALID_LIST_INPUT",
          "filters.relevanceAfter requires filters.pendingRelevance: true.",
        );
      if (pendingEmail && (input.pagination?.pageIndex ?? 0) !== 0)
        throw createAppError(
          "INVALID_LIST_INPUT",
          "Page pending Email relevance with filters.relevanceAfter.",
        );
      if (
        pendingEmail &&
        (input.includeCount === true ||
          (input.sort !== undefined &&
            (input.sort.length !== 1 ||
              input.sort[0]?.orderBy !== "shortcode" ||
              input.sort[0].direction !== "asc")))
      )
        throw createAppError(
          "INVALID_LIST_INPUT",
          "Pending Email relevance uses shortcode ascending and includeCount: false.",
        );
      const { presentation, ...readInput } = input;
      const parsed = schemas.listInput.safeParse(
        pendingEmail
          ? {
              ...readInput,
              sort: input.sort ?? [{ orderBy: "shortcode", direction: "asc" }],
              includeCount: input.includeCount ?? false,
            }
          : readInput,
      );
      if (!parsed.success)
        throw createAppError(
          "INVALID_LIST_INPUT",
          z.prettifyError(parsed.error),
        );
      const resolved = await resolveFilterTokens(
        context,
        schemas.listInput,
        parsed.data,
      );
      const includeActions = input.includeActions !== false;
      const pagePresentation = presentation && {
        presentation: await entityListPresentation(
          input.entity,
          presentation,
          context.actorContext,
          includeActions,
        ),
      };
      const workflow =
        presentation?.surface === "page" &&
        pagePresentation?.presentation.actions.length
          ? webListWorkflows[input.entity]
          : undefined;
      if (input.fields !== undefined) {
        if (
          !(schemas.listItem instanceof z.ZodObject) ||
          !(schemas.listItem.shape.fields instanceof z.ZodObject)
        )
          throw new Error(`Expected ZodObject listItem for ${input.entity}`);
        const shape = schemas.listItem.shape;
        const fieldsShape = schemas.listItem.shape.fields.shape;
        for (const field of input.fields) {
          if (
            field === "fields" ||
            !(Object.hasOwn(shape, field) || Object.hasOwn(fieldsShape, field))
          )
            throw createAppError(
              "INVALID_LIST_INPUT",
              `Unknown list field: ${input.entity}.${field}`,
            );
        }
        const fields = [
          ...new Set([
            "id",
            ...input.fields,
            ...(includeActions
              ? entityActionReadFields(input.entity, workflow?.actions)
              : []),
            ...(workflow?.readFields ?? []),
          ]),
        ];
        const operations = await listOperations(input.entity);
        // SAFETY: the envelope builder validated each row against its selected
        // schema; re-parsing the page here only repeated that work. Only the
        // server-computed action states are added.
        return (await readListWithInlineEdit(
          context,
          input.entity,
          pagePresentation?.presentation,
          async (readContext) => {
            const result = await operations.listFields(
              readContext,
              resolved,
              fields,
            );
            return {
              items: includeActions
                ? withEntityActionStates(
                    input.entity,
                    [...result.items],
                    workflow?.actions,
                  )
                : result.items,
              meta: {
                ...result.meta,
                ...withListRecordStates(
                  input.entity,
                  pagePresentation,
                  result.items,
                ),
              },
              selectedFields: input.fields,
            };
          },
        )) as unknown as z.output<typeof schemas.selectedListOutput>;
      }
      // Pages always select fields. The kernel executor evaluates every entity's
      // repository, which the 128 MB isolate retains beside the document render.
      const { executeEntityAs } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- keeps selected-field lists off the kernel's cross-repository graph.
        await import("~/server/entity-kernel/execute");
      // Already-installed Apple builds call `entity.list` without `fields` or
      // `includeTotals`, and overwrite `meta` on every page. Current Web and
      // Apple builds always send `includeTotals` explicitly, so an omitted flag
      // on a full-row HTTP read preserves legacy totals across pages.
      const resolvedWithLegacyTotals =
        input.includeTotals === undefined && input.includeSummaries !== false
          ? { ...resolved, includeTotals: true }
          : resolved;
      // SAFETY: as above, the kernel list returns validated public envelopes.
      return (await readListWithInlineEdit(
        context,
        input.entity,
        pagePresentation?.presentation,
        async (readContext) => {
          const result = await executeEntityAs(
            readContext,
            "list",
            resolvedWithLegacyTotals,
          );
          return {
            items: withEntityActionStates(
              input.entity,
              [...result.items],
              workflow?.actions,
            ),
            meta: {
              ...result.meta,
              ...withListRecordStates(
                input.entity,
                pagePresentation,
                result.items,
              ),
            },
          };
        },
      )) as z.output<typeof schemas.listOutput>;
    },
  },
});
