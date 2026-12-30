import type { Entity } from "@cubby/schemas/entity";
import { filterSpecFromDescriptor } from "@cubby/schemas/entity-definitions/filter-descriptor-spec";
import type { FilterSpecCore } from "@cubby/schemas/entity-definitions/list-filters";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { QueryClient } from "@tanstack/react-query";

import { resolveDateRange } from "~/lib/date-range-presets";

import * as behavior from "./filter-behavior";
import { entityMetadata, type EntityMetadataFor } from "./metadata";

type FilterDescriptor = EntityMetadataFor<Entity>["filterDescriptors"][number];

const expandRules = {
  dateRange: resolveDateRange,
  expenseCount: behavior.resolveExpenseCount,
  vendorPurchases: behavior.resolveVendorPurchases,
  latestPurchaseDate: behavior.resolveLatestPurchaseDate,
  verifiedDate: behavior.resolveVerifiedDate,
  productPurchaseDate: behavior.resolveProductPurchaseDateFilter,
  productTask: behavior.resolveProductTaskFilter,
  taskDue: behavior.resolveTaskDueFilter,
  postedDate: behavior.resolvePostedDate,
  createdDate: behavior.resolveCreatedDate,
  updatedDate: behavior.resolveUpdatedDate,
};

/** Pure filter-spec expansion without JSX option glyphs or UI primitives. */
const compileFilterSpecCore = (
  descriptor: FilterDescriptor,
): FilterSpecCore => {
  const brand = descriptor.brand;
  return {
    ...filterSpecFromDescriptor(descriptor, {
      ...(brand === null
        ? {}
        : {
            brand: (value: string) => parseShortcodeFor(brand.entity, value),
          }),
      ...(descriptor.expandRule === null
        ? {}
        : { rule: expandRules[descriptor.expandRule] }),
    }),
    ...(descriptor.optionSource
      ? { optionSource: descriptor.optionSource }
      : {}),
    ...(brand === null
      ? {}
      : {
          referenceEntity: brand.entity,
          ...("optionsKind" in brand && brand.optionsKind
            ? { referenceOptionsKind: brand.optionsKind }
            : {}),
        }),
  };
};

const filterCoresByMetadata = new WeakMap<
  EntityMetadataFor<Entity>,
  readonly FilterSpecCore[]
>();

/** Pure filter cores for route loaders and SSR query compilation (no JSX/UI). */
export const getEntityFilterCores = (
  queryClient: QueryClient,
  entity: Entity,
): readonly FilterSpecCore[] => {
  const metadata = entityMetadata(queryClient, entity);
  const existing = filterCoresByMetadata.get(metadata);
  if (existing) return existing;
  const cores = metadata.filterDescriptors.map(compileFilterSpecCore);
  filterCoresByMetadata.set(metadata, cores);
  return cores;
};
