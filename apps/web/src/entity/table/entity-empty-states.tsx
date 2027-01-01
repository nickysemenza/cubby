import type { Entity } from "@cubby/schemas/entity";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { Link } from "@tanstack/react-router";
import type { RowData } from "@tanstack/react-table";
import { useContext } from "react";

import { createActionFor } from "~/entity/actions/action-items";
import { entities, isBrowserRoutedEntity } from "~/entity/entities";
import { ListCreationContext } from "~/entity/entity-list/list-creation";
import { useEntityMetadata } from "~/entity/metadata";
import type { CubbyTable as Table } from "~/ui/data-ink/table/table-features";
import { mobileColumnLabel } from "~/ui/data-ink/table/table-meta";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";

/**
 * Empty-state copy comes from each declaration's `presentation.emptyState`
 * (packages/schemas/src/entity-definitions/*.entity.ts). Nothing here is
 * per-entity: a new entity brings its own title, description and optional
 * create label, and the drift guard in `actions/action-items.unit.test.ts`
 * still checks every `actionLabel` resolves to something to click.
 */

interface EntityEmptyStateProps {
  entity: BrowserRoutedEntity;
  isFiltered?: boolean;
  onClearFilters?: () => void;
}

export function EntityEmptyState({
  entity,
  isFiltered = false,
  onClearFilters,
}: EntityEmptyStateProps) {
  const config = useEntityMetadata(entity).summary.emptyState;
  const canCreate = useContext(ListCreationContext)?.allowed ?? true;
  const actionLabel = "actionLabel" in config ? config.actionLabel : undefined;
  if (isFiltered) {
    return <FilteredEmptyState onClearFilters={onClearFilters} />;
  }

  const entityDef = entities[entity];

  // The create target comes from the action registry, which knows both shapes:
  // a `/new` route and a `?create=true` dialog. Reading `routes.new` directly
  // is what made meal/project/task render no button at all despite each
  // declaring an `actionLabel` — their create is a dialog, so the route is
  // absent by design. Entities with genuinely no create (cookbook, usda-food,
  // image) still degrade to a description-only empty state.
  const createTarget = createActionFor(entity);

  return (
    <EmptyState
      size="page"
      icon={entityDef.icon}
      description={config.description}
      action={
        canCreate && actionLabel && createTarget ? (
          <Link
            to={createTarget.to}
            search={createTarget.search}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            {actionLabel}
          </Link>
        ) : undefined
      }
    >
      {config.title}
    </EmptyState>
  );
}

function FilteredEmptyState({
  relax,
  isFiltered = true,
  onClearFilters,
}: {
  isFiltered?: boolean;
  onClearFilters?: () => void;
  relax?: { label: string; remove: () => void };
}) {
  return (
    <EmptyState
      size="page"
      description={
        isFiltered
          ? "Try a different search, or clear the filters to see everything."
          : "There's nothing to show yet."
      }
      icon={SearchIcon}
      action={
        isFiltered && onClearFilters ? (
          <div className="flex flex-wrap justify-center gap-2">
            {relax && (
              <Button size="sm" variant="outline" onClick={relax.remove}>
                Remove {relax.label}
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={onClearFilters}>
              Clear filters
            </Button>
          </div>
        ) : undefined
      }
    >
      {isFiltered ? "Nothing matched" : "Nothing here yet"}
    </EmptyState>
  );
}

/** One recovery contract for table, phone, and shelf presentations. */
export function TableEmptyState<TData extends RowData>({
  entity,
  table,
  additionalFilterActive = false,
  onClearAdditionalFilters,
}: {
  entity?: Entity;
  table: Table<TData>;
  additionalFilterActive?: boolean;
  onClearAdditionalFilters?: () => void;
}) {
  const isFiltered =
    table.state.columnFilters.length > 0 || additionalFilterActive;
  const onClearFilters = isFiltered
    ? () => {
        table.resetColumnFilters();
        onClearAdditionalFilters?.();
      }
    : undefined;
  const last = table.state.columnFilters.at(-1);
  if (
    last &&
    (additionalFilterActive || table.state.columnFilters.length > 1)
  ) {
    const column = table
      .getAllLeafColumns()
      .find((item) => item.id === last.id);
    if (column)
      return (
        <FilteredEmptyState
          onClearFilters={onClearFilters}
          relax={{
            label: mobileColumnLabel(column),
            remove: () =>
              table.setColumnFilters((filters) =>
                filters.filter((filter) => filter.id !== last.id),
              ),
          }}
        />
      );
  }
  return entity && isBrowserRoutedEntity(entity) ? (
    <EntityEmptyState
      entity={entity}
      isFiltered={isFiltered}
      onClearFilters={onClearFilters}
    />
  ) : (
    <FilteredEmptyState
      isFiltered={isFiltered}
      onClearFilters={onClearFilters}
    />
  );
}
