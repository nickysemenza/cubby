import {
  buildFiltersFromManifest,
  filterGetterFromColumnFilters,
} from "@cubby/schemas/entity-definitions/list-filters";
import { generatedEntitySort } from "@cubby/schemas/entity-sort";
import { entitySummary } from "@cubby/schemas/entity-summary";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { EffectiveInventoryOwnership } from "@cubby/schemas/inventory-ownership";
import type {
  InventoryShelfInput,
  InventoryShelfOut,
} from "@cubby/schemas/inventory-shelf";
import type { SortParams } from "@cubby/schemas/pagination";
import {
  CURRENT_MEMBER_FILTER,
  OWNER_FILTER_HOUSEHOLD,
  OWNER_FILTER_UNKNOWN,
  UNRESOLVABLE_ENTITY_FILTER,
} from "@cubby/schemas/values/filter";

import { generatedEntityFilterCodecs } from "~/entity/generated/entity-filter-codecs.gen";
import { createAppError } from "~/server/errors/app-error";

type Scope = InventoryShelfOut["scope"];
const ownerFilterId = "ownerLedgerPartyId";
const defaultFacets = ["category", "maker", "tag"];

export function inventoryShelfMembership(
  input: InventoryShelfInput,
  member: LedgerPartyShortcode | undefined,
) {
  const list = entitySummary.inventory.list;
  const view = list.savedViews.find(({ id }) => id === input.savedViewId);
  if (input.savedViewId !== undefined && !view)
    throw createAppError("CONSTRAINT_VIOLATION", "Unknown inventory view.");

  const getFilter = filterGetterFromColumnFilters(
    view?.filters ?? list.initialFilter,
  );
  const declaredOwners = getFilter(ownerFilterId);
  const ownerValues = Array.isArray(declaredOwners) ? declaredOwners : [];
  const defaultsToMe = ownerValues.some(
    (value) => value === CURRENT_MEMBER_FILTER,
  );
  const defaultsToShared = ownerValues.some(
    (value) => value === OWNER_FILTER_HOUSEHOLD,
  );
  const scope: Scope =
    input.scope ??
    (defaultsToMe
      ? defaultsToShared
        ? "mineAndShared"
        : "me"
      : defaultsToShared
        ? "household"
        : "all");
  const includesMe = scope === "me" || scope === "mineAndShared";
  const includesShared = scope === "household" || scope === "mineAndShared";
  const scopedOwners = [
    ...(includesMe ? [member ?? UNRESOLVABLE_ENTITY_FILTER] : []),
    ...(includesShared ? [OWNER_FILTER_HOUSEHOLD] : []),
  ];
  // Operational owner selections such as Unknown define membership independently
  // of the viewer's scope. Detail follows the record through membership changes.
  const requiredOwners = input.inventoryId
    ? []
    : ownerValues.filter(
        (value) =>
          value !== CURRENT_MEMBER_FILTER && value !== OWNER_FILTER_HOUSEHOLD,
      );
  const filters = buildFiltersFromManifest(
    generatedEntityFilterCodecs.inventory,
    (id) =>
      input.inventoryId
        ? undefined
        : id === ownerFilterId
          ? requiredOwners.length
            ? requiredOwners
            : scopedOwners
          : getFilter(id),
  );
  const sorts: SortParams[] = view?.sort?.map(({ id, desc }) => ({
    orderBy: id,
    direction: desc ? "desc" : "asc",
  })) ?? [
    {
      orderBy: generatedEntitySort.inventory.default,
      direction: generatedEntitySort.inventory.direction,
    },
  ];

  const matchesOwner = (owner: EffectiveInventoryOwnership) => {
    const key =
      owner.effectiveOwner?.id ??
      (owner.source === "household"
        ? OWNER_FILTER_HOUSEHOLD
        : OWNER_FILTER_UNKNOWN);
    return (
      (scope === "all" || scopedOwners.some((selected) => selected === key)) &&
      (!requiredOwners.length || requiredOwners.includes(key))
    );
  };
  return {
    scope,
    filters,
    sorts,
    matchesOwner,
    facets: view?.inventoryPresentation?.facets ?? defaultFacets,
  };
}
