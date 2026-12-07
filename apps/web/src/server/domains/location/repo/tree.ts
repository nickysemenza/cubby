import { dateTime } from "@cubby/schemas/codec";
import type { DetailBreadcrumb } from "@cubby/schemas/entity-detail-summary";
/**
 * Location tree and hierarchy operations.
 * Build location trees, type counts, and import updates.
 */
import {
  locationId as locationIdSchema,
  type LocationId,
  parseEntityId,
  parseShortcodeFor,
  productId as productIdSchema,
} from "@cubby/schemas/identifiers";
import type {
  LocationAncestorOut,
  LocationInventoryBreakdownOut,
} from "@cubby/schemas/location";
import { locationType } from "@cubby/schemas/location-fields";
import type { RawLocationDetail } from "@cubby/schemas/location-raw-read";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { stockOnly } from "~/server/db/computed/inventory-placement";
import { locationAiDescriptionSql } from "~/server/db/computed/location-ai-description";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import { categorySummarySql } from "~/server/db/computed/product-category-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { relations } from "~/server/db/helpers/relations";
import { getRelationalDb } from "~/server/db/relational";
import {
  entityAttachment,
  type image,
  inventoryEntry,
  location,
  product,
} from "~/server/db/schema";
import { hydrateImageReadProjection } from "~/server/domains/image/repo/image-read-projection";
import type { LocationWithParentChild } from "~/server/domains/location/repo/internal-types";
import { parseLocationType } from "~/server/domains/location/repo/parse-type";
import { MAX_TREE_DEPTH } from "~/server/domains/location/repo/tree-depth";
import { resolveEntityDisplayImageLists } from "~/server/entity-kernel/repo/entity-display-image";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";

import { buildLocationWithChildren } from "./helpers";
import { loadStockItemsByLocation } from "./stock-items";
import { loadStoredLocationValuations } from "./valuation";

const locationTreeRowSchema = z.object({
  id: locationIdSchema,
  shortcode: z.string(),
  name: z.string(),
  aliases: z.array(z.string()),
  tags: z.array(z.string()),
  createdAt: dateTime,
  updatedAt: dateTime,
  deletedAt: dateTime.nullable(),
  lastBulkInventory: dateTime.nullable(),
  parentId: locationIdSchema.nullable(),
  productId: productIdSchema.nullable(),
  type: locationType,
  aiDescription: z.string().nullable(),
  notes: z.string().nullable(),
  depth: z.coerce.number().int().nonnegative(),
});

const ancestorRowSchema = z.object({
  root: locationIdSchema,
  locationId: locationIdSchema,
  depth: z.coerce.number().int().nonnegative(),
  shortcode: z.string(),
  name: z.string(),
  type: locationType,
});

const breakdownLocationRowSchema = z.object({
  id: locationIdSchema,
  parentId: locationIdSchema.nullable(),
  shortcode: z.string(),
  name: z.string(),
  type: locationType,
});

/**
 * Build the location hierarchy as `RawLocationDetail` roots.
 *
 * With no `rootId` this is the whole forest (every parentless location).
 * With one, the CTE is anchored at that location and the return value is its
 * CHILDREN — the descendant forest under it, not the anchor itself — which is
 * what a subtree table on a detail page wants to render.
 */
export const buildLocationTree = async (db: Database, rootId?: LocationId) => {
  const baseCondition = () =>
    rootId ? sql`l."id" = ${rootId}` : sql`l."parentId" IS NULL`;
  // Drizzle doesn't support recursive CTEs in the query builder,
  // so we'll use raw SQL for the recursive query
  // Excludes soft-deleted locations
  const res = await getDb(db).execute(
    sql`
    WITH RECURSIVE location_tree AS (
      -- Base case: the anchor location, or every root (excludes soft-deleted)
      SELECT
        l.*,
        0 as depth
      FROM ${location} l
      WHERE ${baseCondition()} AND ${notDeleted("l")}

      UNION ALL

      -- Recursive case: children of locations in the tree (excludes soft-deleted)
      SELECT
        l.*,
        lt.depth + 1 as depth
      FROM ${location} l
      INNER JOIN location_tree lt ON l."parentId" = lt.id
      WHERE lt.depth < ${MAX_TREE_DEPTH} AND ${notDeleted("l")}
    )
    SELECT lt.*, ${locationAiDescriptionSql(sql`lt."id"`)} AS "aiDescription"
    FROM location_tree lt
    ORDER BY lt.depth, lt.name
  `,
    "objects",
  );

  const locationsMap = new Map<LocationId, LocationWithParentChild>();
  const rootLocations: LocationWithParentChild[] = [];

  const locationRows = z.array(locationTreeRowSchema).parse(res);

  // Every tree row may be a physical instance of a Product. Hydrate those
  // identity products (and their displayable cover) as one batch rather than
  // turning each tree node into a relation query.
  const productIds = [
    ...new Set(
      locationRows.flatMap((loc) => (loc.productId ? [loc.productId] : [])),
    ),
  ];
  const loadIdentityProducts = () =>
    productIds.length > 0
      ? getRelationalDb(db).query.product.findMany({
          where: {
            RAW: (table: PgTable) =>
              relationalSql(
                table,
                and(inArray(product.id, productIds), notDeleted(product)),
              ),
          },
          extras: {
            brandName: (table: PgTable) =>
              relationalSql(
                table,
                productBrandNameSql(product.brandId).as("brandName"),
              ),
            category: (table: PgTable) =>
              relationalSql(
                table,
                categorySummarySql(sql`${product.categoryId}`).as("category"),
              ),
          },
        })
      : Promise.resolve([]);
  const identityProductsPromise = loadIdentityProducts();
  // Batch fetch all images for all locations in one query to avoid N+1
  const locationIds = locationRows.map((loc) => loc.id);
  const loadLocationImages = () =>
    locationIds.length > 0
      ? getRelationalDb(db).query.entityAttachment.findMany({
          // Spread first, then override `where`: the preset carries its own
          // `notDeleted` filter, which would otherwise clobber the id predicate
          // and fetch every location's images.
          ...relations.location.withImages.with.images,
          where: {
            RAW: (table: PgTable) =>
              relationalSql(
                table,
                and(
                  inArray(entityAttachment.entityId, locationIds),
                  notDeleted(entityAttachment),
                ),
              ),
          },
        })
      : Promise.resolve([]);
  const [
    identityProducts,
    allLocationImages,
    inventoryByLocationId,
    valuations,
    dataQualities,
    displayImages,
  ] = await Promise.all([
    identityProductsPromise,
    loadLocationImages(),
    // The same loader supplies both inventory rows and directItemCount.
    loadStockItemsByLocation(db, locationIds),
    // An anchored subtree still needs the whole-tree valuation rollup.
    loadStoredLocationValuations(db, locationIds),
    loadDataQualities(db, "location", locationIds),
    resolveEntityDisplayImageLists(
      db,
      locationIds.map((entityId) => ({ entityKind: "location", entityId })),
    ),
  ]);
  const productsById = new Map(identityProducts.map((row) => [row.id, row]));

  const imagesByLocationId = new Map<
    LocationId,
    Array<{ image: typeof image.$inferSelect }>
  >();
  for (const locImg of allLocationImages) {
    const locationId = parseEntityId("location", locImg.entityId);
    const existing = imagesByLocationId.get(locationId) ?? [];
    existing.push(locImg);
    imagesByLocationId.set(locationId, existing);
  }

  for (const loc of locationRows) {
    const locationWithRelations: LocationWithParentChild = {
      ...loc,
      children: [],
      parent: null,
      product: loc.productId ? (productsById.get(loc.productId) ?? null) : null,
      images: imagesByLocationId.get(loc.id) ?? [],
      inventoryItems: inventoryByLocationId.get(loc.id) ?? [],
    };
    locationsMap.set(loc.id, locationWithRelations);
  }

  // Second pass: build parent-child relationships
  for (const loc of locationRows) {
    const current = locationsMap.get(loc.id);
    if (!current) {
      throw new Error(`Parsed location tree row was not indexed: ${loc.id}`);
    }

    if (loc.parentId) {
      const parent = locationsMap.get(loc.parentId);
      if (parent) {
        current.parent = parent;
        if (!parent.children) {
          parent.children = [];
        }
        parent.children.push(current);
      }
    } else {
      rootLocations.push(current);
    }
  }

  // Anchored: the CTE's own base row is the only node whose parent is outside
  // the result set, so its children are the forest to return. (It can't come
  // from `rootLocations` — the anchor usually HAS a parentId.)
  const roots = rootId
    ? (locationsMap.get(rootId)?.children ?? [])
    : rootLocations;

  const tree: RawLocationDetail[] = roots.map((x) => {
    return buildLocationWithChildren(
      x,
      undefined,
      false,
      valuations,
      dataQualities,
      displayImages,
    );
  });
  return hydrateImageReadProjection(db, tree);
};

/**
 * An ancestor rung plus its private id. `LocationAncestorOut` is the wire shape
 * and deliberately carries only the public shortcode, but a caller that wants
 * to batch-resolve something per rung — `resolveEntityDisplayImages` keys on
 * uuid — needs the id the CTE already has in hand.
 */
export type LocationAncestorRung = LocationAncestorOut & {
  locationId: LocationId;
};

/**
 * Lightweight, root-included inventory count tree for the location detail
 * drill-down. This deliberately reads no images, products, or inventory row
 * payloads: only the location scalars and grouped stock counts it renders.
 */
export const getLocationInventoryBreakdown = async (
  db: Database,
  rootId: LocationId,
): Promise<LocationInventoryBreakdownOut | null> => {
  const dbClient = getDb(db);
  const treeResult = await dbClient.execute(
    sql`
    WITH RECURSIVE location_tree AS (
      SELECT l."id", l."parentId", l."shortcode", l."name", 0 AS depth
      FROM ${location} l
      WHERE l."id" = ${rootId} AND ${notDeleted("l")}

      UNION ALL

      SELECT l."id", l."parentId", l."shortcode", l."name", lt.depth + 1
      FROM ${location} l
      INNER JOIN location_tree lt ON l."parentId" = lt."id"
      WHERE ${notDeleted("l")} AND lt.depth < ${MAX_TREE_DEPTH}
    )
    SELECT "id", "parentId", "shortcode", "name"
    FROM location_tree
  `,
    "objects",
  );
  const rows = z.array(breakdownLocationRowSchema).parse(treeResult);
  if (rows.length === 0) return null;

  const ids = rows.map((row) => row.id);
  const directCounts = await dbClient
    .select({
      locationId: inventoryEntry.locationId,
      itemCount: count(),
    })
    .from(inventoryEntry)
    .innerJoin(
      product,
      and(eq(product.id, inventoryEntry.productId), notDeleted(product)),
    )
    .innerJoin(
      location,
      and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
    )
    .where(
      and(
        inArray(inventoryEntry.locationId, ids),
        notDeleted(inventoryEntry),
        stockOnly(),
      ),
    )
    .groupBy(inventoryEntry.locationId);
  const countsByLocationId = new Map(
    directCounts.map((row) => [row.locationId, Number(row.itemCount)]),
  );

  type MutableNode = Omit<LocationInventoryBreakdownOut, "children"> & {
    parentId: LocationId | null;
    children: MutableNode[];
  };
  const byId = new Map<LocationId, MutableNode>();
  for (const row of rows) {
    byId.set(row.id, {
      id: parseShortcodeFor("location", row.shortcode),
      name: row.name,
      directItemCount: countsByLocationId.get(row.id) ?? 0,
      totalItemCount: 0,
      children: [],
      parentId: row.parentId,
    });
  }
  for (const [id, node] of byId) {
    if (id === rootId) continue;
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    if (parent) parent.children.push(node);
  }
  const root = byId.get(rootId);
  if (!root) return null;

  const finalize = (node: MutableNode): LocationInventoryBreakdownOut => {
    const children = node.children
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(finalize);
    return {
      id: node.id,
      name: node.name,
      directItemCount: node.directItemCount,
      totalItemCount:
        node.directItemCount +
        children.reduce((total, child) => total + child.totalItemCount, 0),
      children,
    };
  };
  return finalize(root);
};

/**
 * Root-first ancestor chain for each of `ids`, batched into ONE query.
 *
 * The upward twin of {@link buildLocationTree}, and the reason `loadLocationTree`'s
 * per-level `findFirst` loop must not be reused for list-shaped reads: this
 * costs one round-trip for a whole page instead of one per ancestor per row.
 *
 * Deliberately does NOT skip soft-deleted rungs, matching `loadLocationTree`'s
 * walk. A picker resolves a typed `LOC-` code through that read and a typed
 * name through this one, so any divergence here shows the SAME location two
 * different breadcrumbs depending on how it was found. `Location.parentId` is
 * `must-target-live` (entity-edge-semantics), so a live location under a
 * deleted parent is a referential-liveness violation that
 * `findReferentialLivenessViolations` already reports — it is not a state for
 * two render paths to paper over in two different ways.
 *
 * (`buildLocationTree` does filter deleted rows — going DOWN, a soft-deleted
 * node must not appear as a row at all. Different question.)
 */
export const loadLocationAncestorsWithIds = async (
  db: Database,
  ids: LocationId[],
): Promise<Map<LocationId, LocationAncestorRung[]>> => {
  const byId = new Map<LocationId, LocationAncestorRung[]>();
  if (ids.length === 0) return byId;

  const res = await getDb(db).execute(
    sql`
    WITH RECURSIVE ancestors AS (
      -- Base case: the seed rows themselves, carrying their own id as \`root\`
      -- so every ancestor stays attributable to the row that asked for it.
      -- Unaliased on purpose: \`inArray\` renders the real table name, and a
      -- hand-rolled \`IN \${ids}\` would be the row-constructor trap.
      SELECT
        ${location.id} AS root,
        ${location.id} AS "locationId",
        ${location.parentId} AS "parentId",
        0 AS depth,
        ${location.shortcode},
        ${location.name},
        ${location.type}
      FROM ${location}
      WHERE ${inArray(location.id, ids)}

      UNION ALL

      -- Recursive case: walk UP to each row's parent. No deletedAt filter —
      -- see the doc comment: this has to match loadLocationTree's walk.
      SELECT
        a.root,
        l."id" AS "locationId",
        l."parentId" AS "parentId",
        a.depth + 1 AS depth,
        l."shortcode",
        l."name",
        l."type"
      FROM ${location} l
      INNER JOIN ancestors a ON l."id" = a."parentId"
      WHERE a.depth < ${MAX_TREE_DEPTH}
    )
    SELECT root, "locationId", depth, "shortcode", "name", "type"
    FROM ancestors
    WHERE depth > 0
    ORDER BY root, depth DESC
  `,
    "objects",
  );

  // `depth DESC` already puts the outermost ancestor first, so each group is
  // root → immediate parent in arrival order.
  for (const row of z.array(ancestorRowSchema).parse(res)) {
    const chain = byId.get(row.root);
    const rung: LocationAncestorRung = {
      locationId: row.locationId,
      id: parseShortcodeFor("location", row.shortcode),
      name: row.name,
      type: parseLocationType(row.type),
    };
    if (chain) chain.push(rung);
    else byId.set(row.root, [rung]);
  }
  return byId;
};

/**
 * {@link loadLocationAncestorsWithIds} narrowed to the wire shape.
 *
 * Most callers render a breadcrumb and nothing more, and handing them a private
 * uuid they would then have to remember not to serialize is a worse default
 * than one strip here.
 */
export const loadLocationAncestors = async (
  db: Database,
  ids: LocationId[],
): Promise<Map<LocationId, LocationAncestorOut[]>> => {
  const withIds = await loadLocationAncestorsWithIds(db, ids);
  return new Map(
    [...withIds].map(([root, chain]) => [
      root,
      chain.map(({ locationId: _locationId, ...rung }) => rung),
    ]),
  );
};

/**
 * Check if setting a new parent would create a circular reference
 *
 * Walks up the parent chain from the proposed parent to check if we'd
 * encounter the location being updated (which would create a cycle).
 *
 * @returns true if the change would create a cycle, false if safe
 */
export const wouldCreateParentCycle = async (
  db: Database | DrizzleTransaction,
  locationId: LocationId,
  newParentId: LocationId,
): Promise<boolean> => {
  // Can't be your own parent
  if (locationId === newParentId) {
    return true;
  }

  // Walk up the parent chain from the proposed parent
  let currentId: LocationId | null = newParentId;
  while (currentId) {
    if (currentId === locationId) {
      return true; // Found a cycle
    }
    const ancestorId: LocationId = currentId;
    const parentLocation: { parentId: LocationId | null } | undefined =
      await getRelationalDb(db).query.location.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(location.id, ancestorId)),
        },
        columns: { parentId: true },
      });
    currentId = parentLocation?.parentId ?? null;
  }

  return false;
};

/** A location and the locations above it, outermost first. */
export async function locationBreadcrumb(
  db: Database,
  shortcode: string,
): Promise<DetailBreadcrumb> {
  // Deleted rows stay in the walk, matching `loadLocationAncestorsWithIds`.
  const [row] = await getDb(db)
    .select({ id: location.id, name: location.name })
    .from(location)
    .where(eq(location.shortcode, shortcode))
    .limit(1);
  if (row === undefined) return [];
  const ancestors =
    (await loadLocationAncestorsWithIds(db, [row.id])).get(row.id) ?? [];
  return [
    ...ancestors.map((rung) => ({
      entity: "location",
      id: rung.id,
      name: rung.name,
    })),
    { entity: "location", id: shortcode, name: row.name },
  ];
}
