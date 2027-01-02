import type { Entity } from "@cubby/schemas/entity";
import type { homePinnedViews } from "@cubby/schemas/entity-roster";
import type { ListGroupBy } from "@cubby/schemas/pagination";
import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { entityMetadata, type EntityMetadataFor } from "~/entity/metadata";

/**
 * Saved views: a named starting point of filters + sort for a list table.
 *
 * A view is a *declaration* (`presentation.list.savedViews` on the entity,
 * checked at generation time against the entity's filter descriptors and list
 * columns): applying one sets real column-filter state, which the existing
 * `useTableState` write-back effect serializes to the URL. So a view and a
 * shared link are the same thing by construction, the header controls stay
 * live (editing one just drops the active checkmark), and no filter is
 * applied that the chips can't show.
 */

/** A view's pinned filter state, in the manifest's own vocabulary — the same
 *  `{id, value}` shape `decodeFilters` produces and `table.setColumnFilters`
 *  consumes, so no translation layer is needed in either direction. */
interface ViewFilter {
  id: string;
  value: string | string[];
}

interface ViewLayout {
  columnOrder: string[];
  columnPinning: { start: string[]; end: string[] };
  columnVisibility: Record<string, boolean>;
  columnSizing: Record<string, number>;
}

export interface ViewDefinition {
  id: string;
  label: string;
  description: string;
  filters: ViewFilter[];
  sort?: Array<{ id: string; desc: boolean }>;
  /** Optional curated layout. Applying it replaces every layout slice after
   * normalization against the table's current code-defined columns. */
  layout?: ViewLayout;
  /** The list view (`?view=`) the saved view opens in. */
  view?: string;
  /** Optional declarative shelf layout and card field list shared with Apple. */
  inventoryPresentation?: NonNullable<
    Extract<
      DeclaredView,
      { inventoryPresentation?: unknown }
    >["inventoryPresentation"]
  >;
  /** The `model.grouping` choice (`?groupBy=`) the saved view opens with. */
  groupBy?: ListGroupBy[];
  /** The Pivot cell share (`?share=`) the saved view opens with. */
  share?: "count" | "row" | "column" | "total";
  /** A shortcut on another surface (the home "Your views" row). */
  pin?: NonNullable<DeclaredView["pin"]>;
}

type DeclaredView =
  | EntityMetadataFor<Entity>["summary"]["list"]["savedViews"][number]
  | (typeof homePinnedViews)[number]["view"];

export const toViewDefinition = (view: DeclaredView): ViewDefinition => {
  const definition: ViewDefinition = {
    id: view.id,
    label: view.label,
    description: view.description,
    filters: view.filters.map(({ id, value }) => ({
      id,
      value: typeof value === "string" ? value : [...value],
    })),
  };
  if (view.sort) definition.sort = view.sort.map((entry) => ({ ...entry }));
  if (view.layout)
    definition.layout = {
      columnOrder: [],
      columnPinning: { start: [], end: [] },
      columnSizing: {},
      columnVisibility: { ...view.layout.columnVisibility },
    };
  if (view.view) definition.view = view.view;
  if ("inventoryPresentation" in view && view.inventoryPresentation) {
    definition.inventoryPresentation = view.inventoryPresentation;
  }
  if (view.groupBy)
    definition.groupBy = view.groupBy.map((group) => ({ ...group }));
  if ("share" in view && view.share) definition.share = view.share;
  if (view.pin) definition.pin = { ...view.pin };
  return definition;
};

type ViewFilterValue = string | string[] | undefined;
const viewFilterValue = <T>(value: T): ViewFilterValue => {
  if (Array.isArray(value)) {
    return value.every((item): item is string => typeof item === "string")
      ? value
      : undefined;
  }
  return z.string().safeParse(value).data;
};

export function viewsForEntity(
  queryClient: QueryClient,
  entity: Entity | undefined,
): ViewDefinition[] {
  if (!entity) return [];
  const { savedViews } = entityMetadata(queryClient, entity).summary.list;
  return savedViews
    .filter((view) => entity !== "inventory" || view.id !== "wardrobe")
    .map(toViewDefinition);
}

/**
 * True when `columnFilters` and `sorting` match this view exactly.
 *
 * Exact, not "contains": a view is a starting point, not a mode, so
 * hand-editing any filter simply drops the checkmark. That's the honest
 * readout — the alternative would keep a view lit while showing different
 * rows.
 */
export function isViewActive<T>(
  view: ViewDefinition,
  columnFilters: ReadonlyArray<{ id: string; value: T | ViewFilterValue }>,
  sorting: ReadonlyArray<{ id: string; desc: boolean }>,
): boolean {
  if (columnFilters.length !== view.filters.length) return false;

  const sameValue = (a: string | string[] | undefined, b: string | string[]) =>
    Array.isArray(b)
      ? Array.isArray(a) &&
        a.length === b.length &&
        b.every((v, i) => a[i] === v)
      : a === b;

  const filtersMatch = view.filters.every((f) =>
    sameValue(
      viewFilterValue(columnFilters.find((c) => c.id === f.id)?.value),
      f.value,
    ),
  );
  if (!filtersMatch) return false;

  if (!view.sort) return true;
  return (
    sorting.length === view.sort.length &&
    view.sort.every(
      (s, i) => sorting[i]?.id === s.id && sorting[i]?.desc === s.desc,
    )
  );
}

/**
 * The saved view whose filters match the active list filters (a re-sorted view
 * stays active, matching `SavedViewTabs`).
 */
export function activeSavedViewFor<T>(
  views: readonly ViewDefinition[],
  columnFilters: ReadonlyArray<{ id: string; value: T | ViewFilterValue }>,
  sorting: ReadonlyArray<{ id: string; desc: boolean }>,
): ViewDefinition | undefined {
  return views.find((view) =>
    isViewActive(view, columnFilters, view.sort ?? sorting),
  );
}
