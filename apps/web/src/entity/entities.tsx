import type { Entity } from "@cubby/schemas/entity";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import type { QueryClient } from "@tanstack/react-query";

import {
  browserEntityDetailLink,
  browserEntityDetailParams,
  entityDetailLink,
  entityDetailParams,
  type EntityDetailParams,
  type EntityDetailRoute,
  EntityIcon,
  entityIconToneClass,
  entityIdentity,
  entityLabel,
  entityPluralLabel,
  isBrowserRoutedEntity,
  isShortcodeRoutedEntity,
} from "./entity-identity";
import { generatedSortRoster } from "./sortable-fields";
import type { EntityDefinition } from "./types";

const entityDefinitions = {
  ...entityIdentity,
  ingredient: {
    ...entityIdentity.ingredient,
    // Note: ingredient uses UnitMappingsTable (different from UnitMappingDisplay),
    // so unit-mappings is handled as a custom section
    list: {
      hasUnitMappings: true,
    },
  },
  product: {
    ...entityIdentity.product,
    // Note: product renders unit mappings as a custom section (coverage grid +
    // rows table, like ingredient); unit-mappings has no capability-derived
    // common section at all, so this has always been page-owned.
    list: {
      hasUnitMappings: true,
    },
  },
} satisfies Record<BrowserRoutedEntity, EntityDefinition>;

/** Browser presentation exists only for entities with browser routes. */
export const entities = entityDefinitions;

/** Presentation metadata for an entity whose browser-route capability is known. */
export const browserEntityDefinition = (
  entity: BrowserRoutedEntity,
): EntityDefinition => entities[entity];

/**
 * Every entity now carries a browser route (`ledgerParty`/`ledgerTransfer`
 * were the last holdouts), so this always resolves through the registry. Kept
 * as its own accessor — rather than reading `entities[entity]` directly —
 * because a future route-less entity is exactly the case
 * `isBrowserRoutedEntity` exists to guard; a bare index would silently regress
 * if one reappears.
 *
 * Sort capabilities come from the current route's scoped metadata slice.
 */
export const getSortableFields = (
  queryClient: QueryClient,
  entity: Entity,
): readonly string[] => {
  if (!isBrowserRoutedEntity(entity)) return [];
  return generatedSortRoster(queryClient, entity)?.fields ?? [];
};

export {
  browserEntityDetailLink,
  browserEntityDetailParams,
  entityDetailLink,
  entityDetailParams,
  type EntityDetailParams,
  type EntityDetailRoute,
  EntityIcon,
  entityIconToneClass,
  entityLabel,
  entityPluralLabel,
  isBrowserRoutedEntity,
  isShortcodeRoutedEntity,
};
