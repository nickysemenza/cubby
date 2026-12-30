import type { Entity } from "@cubby/schemas/entity";
import type { GeneratedGroupChoice } from "@cubby/schemas/entity-projection-types";
import {
  type ListGroupBy,
  listGroupByDimensionsSchema,
} from "@cubby/schemas/pagination";
import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { isInventoryCatalogGroup } from "~/domains/inventory/catalog-grouping";
import { entityMetadata } from "~/entity/metadata";

import type { ListSearch } from "./list-slot-types";
import { PIVOT_SHARES } from "./pivot/pivot-model";

const groupingSearchSchema = z.object({
  groupBy: listGroupByDimensionsSchema.optional(),
});

/** The generated route schema validates dimensions; reuse its wire shape here. */
export const listGroupBy = (search: unknown) =>
  groupingSearchSchema.safeParse(search).data?.groupBy;

/**
 * The grouping a list opens with: declared `presentation.list.defaultGroupBy`,
 * else by phase (Needs you, Active, Recently finished) where the entity
 * declares `presentation.state`, else none.
 */
export function defaultListGroupBy(
  queryClient: QueryClient,
  entity: Entity,
): readonly ListGroupBy[] {
  const metadata = entityMetadata(queryClient, entity);
  if (metadata.summary.list.defaultGroupBy.length > 0)
    return metadata.summary.list.defaultGroupBy;
  return metadata.summary.state &&
    metadata.listFields.grouping.some(
      ({ key, reason }) => key === "phase" && reason === null,
    )
    ? [{ key: "phase" }]
    : [];
}

const RECORD_GROUP_KINDS = new Set([
  "record",
  "projectedRecord",
  "rowRecord",
  "relatedRecord",
]);

/**
 * Column ids whose values are already stated verbatim by an active exact,
 * single-valued record-reference group header (e.g. `productId` when grouped by
 * Product, `projectId` when grouped by Project). Enum/boolean columns stay
 * visible so inline status pills and checkboxes remain clickable; date-bucketed,
 * hierarchy-level, multi-valued, and identity columns also stay visible.
 */
export function exactGroupedColumnIds(
  groupBy: readonly ListGroupBy[] | undefined,
  grouping: readonly GeneratedGroupChoice[],
  fields: readonly {
    readonly key: string;
    readonly display: { readonly columnId: string | null };
  }[],
  titleField?: string,
): string[] {
  if (!groupBy?.length) return [];
  const hidden = new Set<string>();
  for (const dimension of groupBy) {
    if (dimension.bucket !== undefined || dimension.level !== undefined)
      continue;
    const choice = grouping.find(
      (candidate) => candidate.key === dimension.key,
    );
    if (
      !choice ||
      choice.reason !== null ||
      choice.multiple ||
      choice.value === null ||
      !RECORD_GROUP_KINDS.has(choice.value.kind)
    )
      continue;
    const field = fields.find(
      (candidate) =>
        candidate.key === dimension.key ||
        (candidate.display.columnId ?? candidate.key) === dimension.key,
    );
    const columnId =
      field?.display.columnId ??
      field?.key ??
      choice.filter?.columnId ??
      dimension.key;
    if (columnId !== titleField) hidden.add(columnId);
  }
  return [...hidden];
}

/**
 * The list's grouping: the URL's, else the entity's default. An empty URL
 * `groupBy` is the person's explicit None and wins over the default.
 */
export const listGroupingFor = (
  queryClient: QueryClient,
  entity: Entity,
  search: ListSearch,
  catalog?: {
    choices: readonly GeneratedGroupChoice[];
    defaultGroup: readonly ListGroupBy[];
  },
): readonly ListGroupBy[] => {
  const explicit = listGroupBy(search);
  if (entity !== "inventory")
    return explicit ?? defaultListGroupBy(queryClient, entity);
  // A retained URL choice can outlive its category or a catalog rebuild.
  return (
    explicit?.filter(
      ({ key, bucket, level }) =>
        !isInventoryCatalogGroup(key) ||
        (bucket === undefined &&
          level === undefined &&
          catalog?.choices.some((choice) => choice.key === key)),
    ) ??
    catalog?.defaultGroup ??
    []
  );
};

/** The URL value for a grouping; the entity's default stays absent. */
export function groupBySearchValue(
  queryClient: QueryClient,
  entity: Entity,
  next: readonly ListGroupBy[],
): ListGroupBy[] | undefined {
  // Inventory has a category-dependent default. Persist explicit None too.
  if (entity === "inventory") return [...next];
  const fallback = defaultListGroupBy(queryClient, entity);
  return JSON.stringify(next) === JSON.stringify(fallback)
    ? undefined
    : [...next];
}

/**
 * The built-in Pivot view's `?view=` id. It is not a declared view: the URL
 * generator offers it on every list with two groupable choices.
 */
export const PIVOT_VIEW_ID = "pivot";

/** Two distinct groupable choices make a cross-tab; mirrors the generator. */
export const pivotAvailable = (
  grouping: readonly { reason: string | null; listed: boolean }[],
) =>
  grouping.filter(({ reason, listed }) => listed && reason === null).length >=
  2;

const shareSearchSchema = z.object({
  share: z.enum(PIVOT_SHARES).optional().catch(undefined),
});

/** The Pivot cell share from the URL; Row % when absent. */
export const pivotShare = (search: unknown) =>
  shareSearchSchema.safeParse(search).data?.share ?? "row";
