import { dateTime } from "@cubby/schemas/codec";
import type { DetailBreadcrumb } from "@cubby/schemas/entity-detail-summary";
/**
 * Location tree and hierarchy operations.
 * Build location trees, breakdown rollups, ancestor chains, and cycle checks.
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
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";

import { hydrateImageReadProjection } from "~/domains/image/server/repo/image-read-projection";
import type { LocationWithParentChild } from "~/domains/location/server/repo/internal-types";
import { parseLocationType } from "~/domains/location/server/repo/parse-type";
import type { Database, DrizzleTransaction } from "~/server/db";
import { locationAiDescriptionSql } from "~/server/db/computed/location-ai-description";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import { categorySummarySql } from "~/server/db/computed/product-category-sql";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { relations } from "~/server/db/helpers/relations";
import { getRelationalDb } from "~/server/db/relational";
import {
  entityAttachment,
  type image,
  location,
  product,
} from "~/server/db/schema";
import { resolveEntityDisplayImageLists } from "~/server/entity-kernel/repo/entity-display-image";
import { loadPageDataQualities } from "~/server/generic/data-quality/repo/hydrate";

import { buildLocationWithChildren } from "./helpers";
import {
  type LocationSubtreeRollup,
  loadLocationSubtreeRows,
  loadLocationSubtreeWithRollups,
  subtreeNodeRowSchema,
} from "./rollup";
import { loadStockItemsByLocation } from "./stock-items";
import { loadStoredLocationValuations } from "./valuation";

const locationScalarRowSchema = z.object({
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
});

const ancestorRowSchema = z.object({
  root: locationIdSchema,
  locationId: locationIdSchema,
  depth: z.coerce.number().int().nonnegative(),
  shortcode: z.string(),
  name: z.string(),
  type: locationType,
});

/**
 * A UTC `timestamp` column as an explicit ISO instant: raw SQL rows carry the
 * bare wall-clock text, which the codec would otherwise read in the process's
 * local zone (the query builder's columns decode it as UTC).
 */
const utcInstant = (column: string) =>
  sql`to_char(loc.${sql.identifier(column)}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${sql.identifier(column)}`;

/**
 * Build the location hierarchy as `RawLocationDetail` roots.
 *
 * With no `rootId` this is the whole forest (every parentless location).
 * With one, the canonical subtree CTE is anchored at that location and the
 * return value is its CHILDREN — the descendant forest under it, not the
 * anchor itself — which is what a subtree table on a detail page wants to render.
 */
export const buildLocationTree = async (db: Database, rootId?: LocationId) => {
  // The walk, its rollups and every visited node's own columns (with its
  // description) in one pass: a separate scalar read keyed by the walk's ids
  // cost a dependent round trip before any other loader could start.
  const rows = await loadLocationSubtreeRows(
    db,
    rootId,
    sql`loc."aliases", loc."tags", ${utcInstant("createdAt")},
      ${utcInstant("updatedAt")}, ${utcInstant("deletedAt")},
      ${utcInstant("lastBulkInventory")}, loc."productId", loc."type",
      loc."notes", ${locationAiDescriptionSql(sql`loc."id"`)} AS "aiDescription"`,
  );
  if (rows.length === 0) return [];
  const subtreeNodes = z.array(subtreeNodeRowSchema).parse(rows);
  // Canonical (depth, name) order from the walk.
  const locationRows = z.array(locationScalarRowSchema).parse(rows);

  const locationIds = subtreeNodes.map((node) => node.id);
  const depthById = new Map(subtreeNodes.map((node) => [node.id, node.depth]));
  const subtreeRollups = new Map<LocationId, LocationSubtreeRollup>(
    subtreeNodes.map((node) => [node.id, node]),
  );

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
    loadIdentityProducts(),
    loadLocationImages(),
    // The same loader supplies both inventory rows and directItemCount.
    loadStockItemsByLocation(db, locationIds),
    // An anchored subtree still needs the whole-tree valuation rollup.
    loadStoredLocationValuations(db, locationIds),
    // Published quality, as every multi-row read shows it: live evaluation
    // re-resolved each node's whole display-media graph in SQL, the same
    // graph `resolveEntityDisplayImageLists` reads beside it.
    loadPageDataQualities(db, "location", locationIds),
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

  const locationsMap = new Map<LocationId, LocationWithParentChild>();
  const rootLocations: LocationWithParentChild[] = [];
  for (const loc of locationRows) {
    locationsMap.set(loc.id, {
      ...loc,
      children: [],
      parent: null,
      product: loc.productId ? (productsById.get(loc.productId) ?? null) : null,
      images: imagesByLocationId.get(loc.id) ?? [],
      inventoryItems: inventoryByLocationId.get(loc.id) ?? [],
    });
  }

  // Second pass: link parent-child relationships strictly along increasing
  // depth so a malformed parent cycle can never form a cycle in JS.
  for (const loc of locationRows) {
    const current = locationsMap.get(loc.id);
    if (!current) {
      throw new Error(`Parsed location tree row was not indexed: ${loc.id}`);
    }

    if (loc.parentId && loc.id !== rootId && loc.parentId !== loc.id) {
      const parent = locationsMap.get(loc.parentId);
      const parentDepth = depthById.get(loc.parentId);
      const currentDepth = depthById.get(loc.id);
      if (
        parent &&
        parentDepth !== undefined &&
        currentDepth !== undefined &&
        parentDepth < currentDepth
      ) {
        current.parent = parent;
        if (!parent.children) {
          parent.children = [];
        }
        parent.children.push(current);
      }
    } else if (!loc.parentId) {
      rootLocations.push(current);
    }
  }

  // Anchored: the CTE's own base row is the only node whose parent is outside
  // the result set, so its children are the forest to return. (It can't come
  // from `rootLocations` — the anchor usually HAS a parentId.)
  const roots = rootId
    ? (locationsMap.get(rootId)?.children ?? [])
    : rootLocations;

  const tree: RawLocationDetail[] = roots.map((x) =>
    buildLocationWithChildren(
      x,
      undefined,
      false,
      valuations,
      dataQualities,
      displayImages,
      subtreeRollups,
    ),
  );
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
 * drill-down. Reads directly from the canonical subtree rollup CTE without
 * hydrating images, products, or inventory row payloads.
 */
export const getLocationInventoryBreakdown = async (
  db: Database,
  rootId: LocationId,
): Promise<LocationInventoryBreakdownOut | null> => {
  const rows = await loadLocationSubtreeWithRollups(db, rootId);
  if (rows.length === 0) return null;

  type MutableNode = Omit<LocationInventoryBreakdownOut, "children"> & {
    parentId: LocationId | null;
    depth: number;
    children: MutableNode[];
  };
  const byId = new Map<LocationId, MutableNode>();
  for (const row of rows) {
    byId.set(row.id, {
      id: parseShortcodeFor("location", row.shortcode),
      name: row.name,
      directItemCount: row.directItemCount,
      totalItemCount: row.totalItemCount,
      depth: row.depth,
      children: [],
      parentId: row.parentId,
    });
  }
  for (const [id, node] of byId) {
    if (id === rootId || !node.parentId || node.parentId === id) continue;
    const parent = byId.get(node.parentId);
    if (parent && parent.depth < node.depth) {
      parent.children.push(node);
    }
  }
  const root = byId.get(rootId);
  if (!root) return null;

  const finalize = (node: MutableNode): LocationInventoryBreakdownOut => ({
    id: node.id,
    name: node.name,
    directItemCount: node.directItemCount,
    totalItemCount: node.totalItemCount,
    children: node.children
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(finalize),
  });
  return finalize(root);
};

/**
 * Root-first ancestor chain for each of `ids`, batched into ONE cycle-safe query.
 *
 * The upward twin of {@link buildLocationTree}, shared by picker reads,
 * breadcrumbs, cycle checks, and `loadLocationTree`.
 *
 * Deliberately does NOT skip soft-deleted rungs, so a picker resolving a typed
 * `LOC-` code and a typed name never disagree on breadcrumbs. `Location.parentId`
 * is `must-target-live` (entity-edge-semantics), so a live location under a
 * deleted parent is a referential-liveness violation that
 * `findReferentialLivenessViolations` already reports.
 *
 * (`buildLocationTree` and `loadLocationSubtreeWithRollups` do filter deleted
 * rows — going DOWN, a soft-deleted node must not appear or contribute items.)
 */
export const loadLocationAncestorsWithIds = async (
  db: Database | DrizzleTransaction,
  ids: readonly LocationId[],
): Promise<Map<LocationId, LocationAncestorRung[]>> => {
  const byId = new Map<LocationId, LocationAncestorRung[]>();
  if (ids.length === 0) return byId;

  const res = await unwrapDb(db).execute(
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
        ARRAY[${location.id}] AS path,
        ${location.shortcode},
        ${location.name},
        ${location.type}
      FROM ${location}
      WHERE ${inArray(location.id, [...ids])}

      UNION ALL

      -- Recursive case: walk UP to each row's parent, cycle-guarded via
      -- \`NOT (l."id" = ANY(a.path))\`. No deletedAt filter — see doc comment.
      SELECT
        a.root,
        l."id" AS "locationId",
        l."parentId" AS "parentId",
        a.depth + 1 AS depth,
        a.path || l."id" AS path,
        l."shortcode",
        l."name",
        l."type"
      FROM ${location} l
      INNER JOIN ancestors a ON l."id" = a."parentId"
      WHERE NOT (l."id" = ANY(a.path))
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
  db: Database | DrizzleTransaction,
  ids: readonly LocationId[],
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
 * Check if setting a new parent would create a circular reference.
 *
 * Walks up the parent chain from the proposed parent in one cycle-safe query
 * to check if we'd encounter the location being updated.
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

  const ancestors =
    (await loadLocationAncestorsWithIds(db, [newParentId])).get(newParentId) ??
    [];
  return ancestors.some((rung) => rung.locationId === locationId);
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
