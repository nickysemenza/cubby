import { extractDbTimestampsFromDBRec } from "@cubby/schemas/common";
import type { DataQuality } from "@cubby/schemas/data-quality";
/**
 * Location repository helper functions.
 * Includes DB-to-API transformations and utility functions.
 */
import type { DisplayImageSummary } from "@cubby/schemas/display-images";
import { entityRefKey } from "@cubby/schemas/entity";
import { type LocationId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  LocationListRefOut,
  LocationValuation,
} from "@cubby/schemas/location";
import type { RawLocationDetail } from "@cubby/schemas/location-raw-read";
import { sumBy } from "es-toolkit";
import { z } from "zod";

import { isNotDeleted } from "~/server/db/helpers/query";
import {
  mapImages,
  mapRelation,
  parseInventoryAmount,
} from "~/server/db/helpers/transform";
import type { location } from "~/server/db/schema";
import { mapLocationIdentityProduct } from "~/server/domains/location/repo/identity-product";
import type {
  LocationListDB,
  LocationWithParentChild,
} from "~/server/domains/location/repo/internal-types";
import { parseLocationType } from "~/server/domains/location/repo/parse-type";
import type { LocationSubtreeRollup } from "~/server/domains/location/repo/rollup";
import {
  mapDbProductToInventoryEmbed,
  primaryGtinOf,
} from "~/server/domains/product/repo/mappers";

const dbLocationToListRef = (
  locationData: typeof location.$inferSelect,
): LocationListRefOut => ({
  id: parseShortcodeFor("location", locationData.shortcode),
  name: locationData.name,
  type: parseLocationType(locationData.type),
});

export const locationReferenceFields = (
  locationData: Pick<LocationListDB, "parent" | "children">,
) => ({
  parent:
    locationData.parent && isNotDeleted(locationData.parent)
      ? dbLocationToListRef(locationData.parent)
      : null,
  children: mapRelation(locationData.children, dbLocationToListRef),
});

export const locationInventoryFields = (
  locationData: Pick<LocationListDB, "inventoryEntries">,
) => ({
  inventoryEntries: mapRelation(
    locationData.inventoryEntries.filter((entry) =>
      isNotDeleted(entry.product),
    ),
    (entry) => ({
      id: parseShortcodeFor("inventory", entry.shortcode),
      amount: parseInventoryAmount(entry),
      valuation: entry.valuation,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      product: mapDbProductToInventoryEmbed({
        ...entry.product,
        effectivePrice: z
          .number()
          .nullable()
          .parse(entry.product.effectivePrice),
        primaryGtin: primaryGtinOf(entry.product.externalIds),
      }),
    }),
  ),
});

/**
 * Build a hierarchical RawLocationDetail from a LocationWithParentChild record.
 * Recursively processes children and calculates item counts.
 */
export const buildLocationWithChildren = (
  x: LocationWithParentChild,
  excludeId: string | undefined,
  includeParent: boolean,
  valuations: ReadonlyMap<LocationId, LocationValuation> | undefined,
  dataQualities: ReadonlyMap<LocationId, DataQuality>,
  displayImages: ReadonlyMap<string, DisplayImageSummary[]>,
  subtreeRollups?: ReadonlyMap<LocationId, LocationSubtreeRollup>,
): RawLocationDetail => {
  const children =
    x.children && x.children.length > 0
      ? x.children
          .filter((child) => child.id !== excludeId && child.deletedAt === null)
          .map((child) =>
            buildLocationWithChildren(
              child,
              excludeId,
              includeParent,
              valuations,
              dataQualities,
              displayImages,
              subtreeRollups,
            ),
          )
      : [];

  // The direct count IS the loaded list's length — there is no separate count
  // input, so a payload cannot report items it does not carry (see
  // `stock-items.ts`). Subtree totals and direct child counts come from the
  // canonical recursive CTE rollup (`rollup.ts`) when provided so shallow reads
  // (`loadLocationTree`) count the full recursive descendant subtree.
  const inventoryItems = x.inventoryItems ?? [];
  const directItemCount = inventoryItems.length;
  const rollup = subtreeRollups?.get(x.id);
  const childrenTotalCount = sumBy(
    children,
    (child) => child.totalItemCount ?? 0,
  );

  return {
    name: x.name,
    aliases: x.aliases,
    tags: x.tags,
    notes: x.notes ?? null,
    id: parseShortcodeFor("location", x.shortcode),
    lastBulkInventory: x.lastBulkInventory,
    aiDescription: x.aiDescription ?? null,
    type: parseLocationType(x.type),
    product: mapLocationIdentityProduct(x),
    images: mapImages(x.images),
    displayImages: displayImages.get(entityRefKey("location", x.id)) ?? [],
    valuation: valuations?.get(x.id) ?? null,
    // SAFETY: every node this recurses into is in the batch `dataQualities`
    // was loaded for (root, children, and ancestor chain — see call sites).
    dataQuality: dataQualities.get(x.id)!,
    children,
    parent:
      includeParent && x.parent
        ? buildLocationWithChildren(
            x.parent,
            excludeId,
            includeParent,
            valuations,
            dataQualities,
            displayImages,
            subtreeRollups,
          )
        : undefined,
    childCount: rollup?.directChildCount ?? x.childCount ?? children.length,
    directItemCount,
    totalItemCount:
      rollup?.totalItemCount ?? directItemCount + childrenTotalCount,
    inventoryItems,
    ...extractDbTimestampsFromDBRec(x),
  };
};
