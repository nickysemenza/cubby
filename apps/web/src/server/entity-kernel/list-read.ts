import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import {
  listGroupByDimensionsSchema,
  listGroupDiffSchema,
  listGroupFoldSchema,
  listResultMembership,
  listChildCountSchema,
  sortDirection,
} from "@cubby/schemas/pagination";
import { buildPaginatedResponse } from "@cubby/schemas/pagination";
import { z } from "zod";

import type { ListEntity } from "~/entity/model/list-contracts";
import {
  type ListReadRow,
  listReadRowSchema,
} from "~/entity/model/list-read-fields";
import { withListEntityMedia } from "~/server/entity-kernel/repo/entity-display-image";
import { withRecordEmoji } from "~/server/entity-kernel/repo/entity-emoji-read";
import {
  publicFieldEnvelopeRows,
  selectedFieldEnvelopeSchema,
} from "~/server/generic/derived/repo/public-read";
import { withListGroupBy } from "~/server/generic/list/repo/list";
import type { ListReadPage } from "~/server/generic/list/repo/list-contracts";
import { listTotalLabels } from "~/server/generic/list/repo/list-display-labels";
import { selectedListProjection } from "~/server/generic/list/repo/list-projection";
import { withGroupFolds } from "~/server/generic/list/repo/list-read-adapters";
import { validateListReadRows } from "~/server/generic/list/repo/list-read-schema";
import { withListReadTracing } from "~/server/observability/list-read-tracing";
import { withTrace } from "~/server/observability/tracing";

import type {
  EntityBindingSchemas,
  EntityListBinding,
  EntityKernelContext,
} from "./adapter";
import { resolveFilterTokens } from "./filter-tokens";
import {
  parseGroupBy,
  parseNesting,
  parseSorts,
  parseSchema,
} from "./list-input";

/** Paginated list metadata shared by full and selected entity list paths. */
export const listPageMeta = (
  entity: ListEntity,
  page: Omit<ListReadPage<unknown>, "data" | "count" | "fieldReads">,
  sums: Record<string, number> | undefined = page.sums,
) => ({
  hasNextPage: page.hasNextPage,
  unresolvedCount: page.unresolvedCount,
  incompleteSums: page.incompleteSums,
  sums,
  totalLabels: listTotalLabels(entity, sums, page.incompleteSums),
  groups: page.groups,
  margins: page.margins,
  memberships: page.memberships,
  membershipCount: page.membershipCount,
  metrics: page.metrics,
  batches: page.batches,
});

const facetInputSchema = z.object({
  filters: z.record(z.string(), z.unknown()),
  facetIds: z.array(z.string()),
});
const viewCountsInputSchema = z.object({
  views: z.array(
    z.object({ id: z.string(), filters: z.record(z.string(), z.unknown()) }),
  ),
});
const inputSchema = z.object({
  filters: z.record(z.string(), z.unknown()),
  pagination: z
    .object({ pageIndex: z.number(), pageSize: z.number() })
    .optional(),
  sort: z
    .array(z.object({ orderBy: z.string(), direction: sortDirection }))
    .optional(),
  groupBy: listGroupByDimensionsSchema.optional(),
  nesting: z.unknown().optional(),
  foldGroups: z.boolean().optional(),
  foldGroupLeaderId: z.string().min(1).optional(),
  resultMembership: listResultMembership.optional(),
  includeCount: z.boolean().optional(),
  includeTotals: z.boolean().optional(),
  includeSummaries: z.boolean().optional(),
});

const listReadRowsSchema = z.array(listReadRowSchema);
type SelectedEnvelopeSchema = ReturnType<typeof selectedFieldEnvelopeSchema>;
const extendChildCount = (schema: SelectedEnvelopeSchema) =>
  schema.extend({ childCount: listChildCountSchema });
const nestedSchemas = new WeakMap<
  SelectedEnvelopeSchema,
  ReturnType<typeof extendChildCount>
>();
/** Tree pages add their structural child count to the memoized selection. */
const withChildCount = (schema: SelectedEnvelopeSchema) => {
  let nested = nestedSchemas.get(schema);
  if (!nested) {
    nested = extendChildCount(schema);
    nestedSchemas.set(schema, nested);
  }
  return nested;
};
const extendGroupFold = (schema: SelectedEnvelopeSchema) =>
  schema.extend({
    groupFold: listGroupFoldSchema,
    groupDiff: listGroupDiffSchema,
  });
const foldedSchemas = new WeakMap<
  SelectedEnvelopeSchema,
  ReturnType<typeof extendGroupFold>
>();
const withGroupFoldSchema = (schema: SelectedEnvelopeSchema) => {
  let folded = foldedSchemas.get(schema);
  if (!folded) {
    folded = extendGroupFold(schema);
    foldedSchemas.set(schema, folded);
  }
  return folded;
};
export function defineListOperations<
  E extends ListEntity,
  S extends EntityBindingSchemas,
>(binding: EntityListBinding<E, S>) {
  const filterIdsSchema = z
    .object({ ids: z.array(binding.schemas.id).max(500).optional() })
    .passthrough();
  const parseFilters = (input: z.output<typeof inputSchema>["filters"]) => {
    const { ids, ...rest } = parseSchema(filterIdsSchema, input);
    return Object.assign(
      {},
      parseSchema<S["filters"], unknown>(binding.schemas.filters, rest),
      ids === undefined ? {} : { ids },
    );
  };
  const filtersFor = (
    context: EntityKernelContext,
    input: z.output<typeof inputSchema>["filters"],
  ) =>
    resolveFilterTokens(context, binding.schemas.filters, parseFilters(input));
  /**
   * The page's filters plus its nesting scope and `groupBy`, both carried
   * beside the filters; totals stay over the filters.
   */
  const scopedFilters = async (
    context: EntityKernelContext,
    input: z.output<typeof inputSchema>,
    nesting = parseNesting(binding, input.nesting),
  ) =>
    withListGroupBy(
      Object.assign(await filtersFor(context, input.filters), {
        nesting,
        ...(input.foldGroups === true ? { foldGroups: true } : {}),
        ...(input.foldGroupLeaderId !== undefined
          ? { foldGroupLeaderId: input.foldGroupLeaderId }
          : {}),
        resultMembership: input.resultMembership,
      }),
      parseGroupBy(binding, input.groupBy),
    );
  return {
    /** Narrow published projections share the canonical selector. */
    async listFields(
      context: EntityKernelContext,
      value: unknown,
      fields: readonly string[],
    ) {
      const projection = selectedListProjection(
        binding.scaffold.readSchema,
        fields,
      );
      const input = inputSchema.parse(value);
      const pagination = input.pagination ?? { pageIndex: 0, pageSize: 50 };
      const nesting = parseNesting(binding, input.nesting);
      const scoped = await scopedFilters(context, input, nesting);
      const result = await withListReadTracing(
        { entity: binding.entity, fields: projection.length },
        (): Promise<ListReadPage<ListReadRow>> =>
          binding.scaffold.read(context.db, {
            filters: scoped,
            sorts: parseSorts(
              binding,
              input.sort,
              Boolean(input.filters.searchQuery),
            ),
            pagination,
            projection,
            includeCount: input.includeCount ?? true,
            includeMetrics: input.includeSummaries ?? true,
            includeTotals: input.includeTotals ?? false,
            reader: {
              actor: context.actorContext,
              usdaClient: context.usdaClient,
            },
          }),
      );
      const sums = result.sums;
      const rows = projection.some(
        (field) => field === "displayImages" || field === "images",
      )
        ? listReadRowsSchema.parse(
            await withListEntityMedia(context.db, binding.entity, result.data),
          )
        : projection.includes(
              entityKernelFacts[binding.entity].recordEmojiField ?? "",
            )
          ? await withRecordEmoji(context.db, binding.entity, result.data)
          : result.data;
      const selected = validateListReadRows(
        binding.scaffold.readSchema,
        rows,
        fields,
      );
      const wantsFoldFields =
        input.foldGroups === true || input.foldGroupLeaderId !== undefined;
      const selectedWithFold = wantsFoldFields
        ? withGroupFolds(selected, rows)
        : selected;
      const selectedSchema = selectedFieldEnvelopeSchema(
        binding.schemas.list,
        fields,
      );
      // Expansion must be offered before children load. This structural count
      // belongs to the nesting scope, independently of selected record fields.
      const baseOutputSchema =
        nesting.scope === "flat"
          ? selectedSchema
          : withChildCount(selectedSchema);
      const outputSchema = wantsFoldFields
        ? withGroupFoldSchema(baseOutputSchema)
        : baseOutputSchema;
      const enveloped = await publicFieldEnvelopeRows({
        db: context.db,
        entity: binding.entity,
        schema: outputSchema,
        rows: selectedWithFold,
        contexts: result.fieldReads,
      });
      return {
        action: "list" as const,
        entity: binding.entity,
        ...buildPaginatedResponse(
          pagination,
          enveloped,
          result.count,
          listPageMeta(binding.entity, result, sums),
        ),
      };
    },
    /**
     * Facets for the requested declared filters under the request's other
     * filters (`listScaffold.countBy`); a filter without one is omitted.
     */
    async facets(context: EntityKernelContext, value: unknown) {
      const input = facetInputSchema.parse(value);
      const filters = await filtersFor(context, input.filters);
      const counter = binding.scaffold;
      const facets = await withTrace(
        "entity.list.facets",
        () =>
          Promise.all(
            [...new Set(input.facetIds)].map((id) =>
              counter.countBy(context.db, filters, id),
            ),
          ),
        { "entity.kind": binding.entity },
      );
      return {
        entity: binding.entity,
        facets: facets.filter((facet) => facet !== null),
      };
    },
    /**
     * Each saved view's row count, plus the unfiltered total, through the
     * same filter plan a page uses. The browser compiles the
     * filters: Problem semantics alone cover only Problem-backed views.
     */
    async viewCounts(context: EntityKernelContext, value: unknown) {
      const { views } = viewCountsInputSchema.parse(value);
      const [total, ...counts] = await withTrace(
        "entity.list.viewCounts",
        async () => {
          const filters = [await filtersFor(context, {})];
          for (const view of views)
            filters.push(await filtersFor(context, view.filters));
          return binding.scaffold.countViews(context.db, filters);
        },
        { "entity.kind": binding.entity },
      );
      return {
        entity: binding.entity,
        total: total?.count ?? 0,
        views: views.map((view, index) => ({
          id: view.id,
          count: counts[index]?.count ?? 0,
          ...(counts[index]?.unresolvedCount == null
            ? {}
            : { unresolvedCount: counts[index]?.unresolvedCount }),
        })),
      };
    },
  };
}
