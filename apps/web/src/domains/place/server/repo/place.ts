import type { ActorContext } from "@cubby/schemas/context";
import type {
  PlaceCreateInput,
  PlaceUpdateInput,
} from "@cubby/schemas/entity-contracts/place";
import { placeRawOut as rawPlaceOut } from "@cubby/schemas/entity-contracts/place";
import {
  type PlaceId,
  type PlaceShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  formatPlaceLocality,
  MAX_PLACE_TREE_DEPTH,
  placeKindSchema,
  type PlaceKind,
} from "@cubby/schemas/outing-fields";
import {
  MEAL_RESTAURANT_MATCH_RADIUS_METERS,
  type restaurantPlaceInput,
} from "@cubby/schemas/values/meal-restaurant";
import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";
import { z } from "zod";

import {
  placeRepositoryReadSchema,
  placeSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.place.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  meal,
  outing,
  outingSet,
  place,
  productExperience,
} from "~/server/db/schema";
import {
  asActor,
  createEntityCrud,
  defineMutationWriter,
  defineRepository,
  mergeInputFor,
  mergeWithReadback,
  readMutationById,
  type MutationReceipt,
} from "~/server/entity-kernel/repo/repository";
import { AppError, createAppError } from "~/server/errors/app-error";
import { DECLARED_EDGE_MERGE_HOOKS } from "~/server/generated/declared-edges.gen";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { listScaffold } from "~/server/generic/list/repo/list";
import {
  finalizeMerge,
  resolveMergeTargets,
} from "~/server/generic/merge/repo/core";
import { applyMergePolicy } from "~/server/generic/removal/repo/dispositions";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { liveAliasSql } from "~/server/lib/live-row";

const PLACE_HIERARCHY_LOCK_KEY = "cubby:place-hierarchy";

export async function lockPlaceHierarchy(
  tx: DrizzleTransaction,
): Promise<void> {
  await unwrapDb(tx).execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${PLACE_HIERARCHY_LOCK_KEY}, 0))`,
  );
}

type PlaceNodeRow = {
  id: PlaceId;
  shortcode: string;
  name: string;
  kind: PlaceKind;
  parentPlaceId: PlaceId | null;
  city: string | null;
  region: string | null;
  country: string | null;
};

/**
 * Load all live places into a map for fast ancestor/descendant resolution.
 * Place hierarchies are small (hundreds of venues), so a single pass keeps
 * ancestor inheritance and cycle checks simple and exact.
 */
async function loadLivePlaceGraph(
  db: Database | DrizzleTransaction,
): Promise<Map<PlaceId, PlaceNodeRow>> {
  const rows = await repositoryQueries(db)
    .select({
      id: place.id,
      shortcode: place.shortcode,
      name: place.name,
      kind: place.kind,
      parentPlaceId: place.parentPlaceId,
      city: place.city,
      region: place.region,
      country: place.country,
    })
    .from(place)
    .where(notDeleted(place));
  const map = new Map<PlaceId, PlaceNodeRow>();
  for (const row of rows) {
    map.set(row.id, {
      ...row,
      kind: placeKindSchema.parse(row.kind),
    });
  }
  return map;
}

/**
 * Validate that setting `nodeId.parentPlaceId = newParentId` introduces neither
 * a self-parent, a cycle, nor a depth exceeding `MAX_PLACE_TREE_DEPTH`.
 * Caller MUST hold `lockPlaceHierarchy(tx)`.
 */
export async function assertValidPlaceParent(
  tx: DrizzleTransaction,
  nodeId: PlaceId | null,
  newParentId: PlaceId | null,
): Promise<void> {
  if (newParentId === null) return;
  if (nodeId !== null && nodeId === newParentId) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A place cannot be its own parent.",
    );
  }
  const graph = await loadLivePlaceGraph(tx);
  if (!graph.has(newParentId)) {
    throw createAppError(
      "PLACE_NOT_FOUND",
      "Parent place is missing or deleted.",
    );
  }

  // Walk UP from newParentId to ensure we never reach nodeId and stay within max depth.
  const visited = new Set<PlaceId>();
  let cursor: PlaceId | null = newParentId;
  let upwardDepth = 0;
  while (cursor !== null) {
    if (nodeId !== null && cursor === nodeId) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Reparenting this place would create a cycle.",
      );
    }
    if (visited.has(cursor)) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Place hierarchy contains a cycle.",
      );
    }
    visited.add(cursor);
    upwardDepth += 1;
    if (upwardDepth >= MAX_PLACE_TREE_DEPTH) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Place hierarchy cannot exceed depth ${String(MAX_PLACE_TREE_DEPTH)}.`,
      );
    }
    cursor = graph.get(cursor)?.parentPlaceId ?? null;
  }

  // Also check maximum descendant depth under nodeId so total depth stays bounded.
  if (nodeId !== null) {
    const childrenByParent = new Map<PlaceId, PlaceId[]>();
    for (const node of graph.values()) {
      if (!node.parentPlaceId) continue;
      const list = childrenByParent.get(node.parentPlaceId) ?? [];
      list.push(node.id);
      childrenByParent.set(node.parentPlaceId, list);
    }
    const maxSubtreeDepth = (id: PlaceId, seen: Set<PlaceId>): number => {
      if (seen.has(id)) return 0;
      seen.add(id);
      let deepest = 0;
      for (const childId of childrenByParent.get(id) ?? []) {
        deepest = Math.max(deepest, 1 + maxSubtreeDepth(childId, seen));
      }
      return deepest;
    };
    const downwardDepth = maxSubtreeDepth(nodeId, new Set());
    if (upwardDepth + downwardDepth >= MAX_PLACE_TREE_DEPTH) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Place hierarchy cannot exceed depth ${String(MAX_PLACE_TREE_DEPTH)}.`,
      );
    }
  }
}

export function resolvePlaceInheritanceFromGraph(
  graph: ReadonlyMap<PlaceId, PlaceNodeRow>,
  placeId: PlaceId,
): {
  ancestors: { id: PlaceShortcode; name: string; kind: PlaceKind }[];
  parentPlaceName: string | null;
  effectiveCity: string | null;
  effectiveRegion: string | null;
  effectiveCountry: string | null;
  effectiveLocality: string | null;
} {
  const start = graph.get(placeId);
  if (!start) {
    return {
      ancestors: [],
      parentPlaceName: null,
      effectiveCity: null,
      effectiveRegion: null,
      effectiveCountry: null,
      effectiveLocality: null,
    };
  }

  let effectiveCity = start.city;
  let effectiveRegion = start.region;
  let effectiveCountry = start.country;
  const ancestors: { id: PlaceShortcode; name: string; kind: PlaceKind }[] = [];
  const visited = new Set<PlaceId>([placeId]);
  let cursor = start.parentPlaceId;
  let parentPlaceName: string | null = null;

  while (cursor !== null && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = graph.get(cursor);
    if (!parent) break;
    if (parentPlaceName === null) parentPlaceName = parent.name;
    ancestors.unshift({
      id: parseShortcodeFor("place", parent.shortcode),
      name: parent.name,
      kind: parent.kind,
    });
    if (effectiveCity === null && parent.city !== null) {
      effectiveCity = parent.city;
    }
    if (effectiveRegion === null && parent.region !== null) {
      effectiveRegion = parent.region;
    }
    if (effectiveCountry === null && parent.country !== null) {
      effectiveCountry = parent.country;
    }
    cursor = parent.parentPlaceId;
  }

  return {
    ancestors,
    parentPlaceName,
    effectiveCity,
    effectiveRegion,
    effectiveCountry,
    effectiveLocality: formatPlaceLocality({
      city: effectiveCity,
      region: effectiveRegion,
      country: effectiveCountry,
    }),
  };
}

/** Return `[rootPlaceId, ...allLiveDescendantPlaceIds]` for ancestor roll-ups. */
export async function loadPlaceSubtreeIds(
  db: Database | DrizzleTransaction,
  rootPlaceId: PlaceId,
): Promise<PlaceId[]> {
  const graph = await loadLivePlaceGraph(db);
  const childrenByParent = new Map<PlaceId, PlaceId[]>();
  for (const node of graph.values()) {
    if (!node.parentPlaceId) continue;
    const list = childrenByParent.get(node.parentPlaceId) ?? [];
    list.push(node.id);
    childrenByParent.set(node.parentPlaceId, list);
  }
  const out: PlaceId[] = [];
  const seen = new Set<PlaceId>();
  const stack: PlaceId[] = [rootPlaceId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    out.push(current);
    for (const child of childrenByParent.get(current) ?? []) {
      stack.push(child);
    }
  }
  return out;
}

const placeOutingCountSql = sql<number>`(
  SELECT count(DISTINCT o."id")::int
  FROM "Outing" o
  WHERE ${liveAliasSql("o")}
    AND (
      o."placeId" = "Place"."id"
      OR EXISTS (
        SELECT 1 FROM "OutingSet" os
        WHERE os."outingId" = o."id"
          AND os."placeOverrideId" = "Place"."id"
          AND ${liveAliasSql("os")}
      )
    )
)`;

export const placeScaffold = listScaffold("place", place, {
  readSchema: placeRepositoryReadSchema,
  derived: {
    outingCount: placeOutingCountSql,
  },
  read: {
    columns: {
      outingCount: placeOutingCountSql,
    },
    bindings: (bind) => {
      const hierarchy = bind.ids(async ({ db, ids }) => {
        if (ids.length === 0) return new Map<PlaceId, PlaceNodeRow>();
        return loadLivePlaceGraph(db);
      });
      return [
        hierarchy.fields(
          rawPlaceOut.pick({
            parentPlaceName: true,
            effectiveCity: true,
            effectiveRegion: true,
            effectiveCountry: true,
            effectiveLocality: true,
            ancestors: true,
          }),
          (row, graph) => resolvePlaceInheritanceFromGraph(graph, row.id),
        ),
      ];
    },
  },
});

const placeCrud = createEntityCrud({
  table: place,
  entity: "place",
  scaffold: placeScaffold,
  output: rawPlaceOut,
  toUpdate: (data: Record<string, unknown>) => buildPartialUpdateValues(data),
});

export const readPlace = placeCrud.getByShortcode;
export const readPlaceById = placeCrud.getByID;

export const createPlace = defineMutationWriter({
  entity: "place",
  read: async (
    receipt: MutationReceipt<"place">,
    db: Database,
    _data: PlaceCreateInput,
    _actor: ActorContext,
  ) => readMutationById(placeCrud.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    data: PlaceCreateInput,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      await lockPlaceHierarchy(tx);
      const parentPlaceId = data.parentPlaceId
        ? await resolveOrThrow(tx, "place", data.parentPlaceId)
        : null;
      await assertValidPlaceParent(tx, null, parentPlaceId);
      const row = await insertWithShortcode(tx, "place", {
        name: data.name.trim(),
        kind: data.kind ?? "venue",
        parentPlaceId,
        city: data.city?.trim() || null,
        region: data.region?.trim() || null,
        country: data.country?.trim() || null,
        address: data.address?.trim() || null,
        latitude: data.latitude ?? null,
        longitude: data.longitude ?? null,
        aliases: data.aliases ?? [],
        notes: data.notes?.trim() || null,
      });
      const createdId = parseEntityId("place", row.id);
      await logAuditEntry(tx, actor, {
        entityKind: "place",
        entityId: createdId,
        action: "create",
      });
      return createdId;
    });
    return readOutput({ entityId: id });
  },
});

type GeoPoint = { lat: number; lng: number };

export function distanceMeters(a: GeoPoint, b: GeoPoint): number {
  const radians = Math.PI / 180;
  const h =
    Math.sin(((a.lat - b.lat) * radians) / 2) ** 2 +
    Math.cos(a.lat * radians) *
      Math.cos(b.lat * radians) *
      Math.sin(((a.lng - b.lng) * radians) / 2) ** 2;
  return 12_742_008 * Math.asin(Math.sqrt(Math.min(1, h)));
}

const normalizePlaceText = (text: string | null | undefined) =>
  (text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

type RestaurantPlace = z.output<typeof restaurantPlaceInput>;
type PlaceAddress = Pick<
  RestaurantPlace,
  "address" | "city" | "region" | "country"
>;

const addressParts = ({ address, city, region, country }: PlaceAddress) => [
  normalizePlaceText(address).replace(
    /\b(street|avenue|road|boulevard|drive)$/,
    (suffix) =>
      ({
        street: "st",
        avenue: "ave",
        road: "rd",
        boulevard: "blvd",
        drive: "dr",
      })[suffix] ?? suffix,
  ),
  normalizePlaceText(city),
  normalizePlaceText(region),
  normalizePlaceText(country),
];

/** Match within the caller's transaction, without changing the saved Place. */
export async function resolveOrCreateRestaurantPlace(
  tx: DrizzleTransaction,
  input: RestaurantPlace,
  actor: ActorContext,
) {
  try {
    return await matchRestaurantPlace(tx, input, actor);
  } catch (error) {
    // Generic entity and photo-import operations share this writer. Driver
    // errors here can contain exact coordinates and the full street address.
    if (error instanceof AppError && !error.cause) throw error;
    // oxlint-disable-next-line eslint/preserve-caught-error -- Driver causes can contain private SQL parameters.
    throw new Error("The restaurant could not be saved.");
  }
}

async function matchRestaurantPlace(
  tx: DrizzleTransaction,
  input: RestaurantPlace,
  actor: ActorContext,
) {
  await lockPlaceHierarchy(tx);
  const normalizedName = normalizePlaceText(input.name);
  if (!normalizedName)
    throw createAppError("INVALID_INPUT", "Enter a restaurant name.");
  const address = addressParts(input);
  const latitudeDelta = MEAL_RESTAURANT_MATCH_RADIUS_METERS / 110_000;
  const nearby = (row: { latitude: number | null; longitude: number | null }) =>
    row.latitude !== null &&
    row.longitude !== null &&
    distanceMeters(
      { lat: input.latitude, lng: input.longitude },
      { lat: row.latitude, lng: row.longitude },
    ) <= MEAL_RESTAURANT_MATCH_RADIUS_METERS;
  const rows = await tx
    .select()
    .from(place)
    .where(
      and(
        notDeleted(place),
        inArray(place.kind, [
          placeKindSchema.enum.restaurant,
          placeKindSchema.enum.venue,
        ]),
        sql`(
      (${place.latitude} BETWEEN ${input.latitude - latitudeDelta} AND ${input.latitude + latitudeDelta}
       AND ${place.longitude} IS NOT NULL)
      OR (${Boolean(address[0] && address[1])} AND ${place.address} IS NOT NULL)
    )`,
      ),
    );
  const matches = rows.filter((row) => {
    if (
      ![row.name, ...row.aliases].some(
        (name) => normalizePlaceText(name) === normalizedName,
      )
    )
      return false;
    const savedAddress = addressParts(row);
    const conflicts = (index: number) =>
      Boolean(
        address[index] &&
        savedAddress[index] &&
        address[index] !== savedAddress[index],
      );
    if (conflicts(0) || conflicts(1)) return false;
    if (row.latitude !== null && row.longitude !== null) return nearby(row);
    return Boolean(
      address[0] &&
      address[1] &&
      savedAddress[0] &&
      savedAddress[1] &&
      !conflicts(2) &&
      !conflicts(3),
    );
  });
  if (matches.length > 1) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "More than one saved place matches this restaurant. Choose a saved place.",
    );
  }
  if (matches[0]) {
    await lockMealPlace(tx, matches[0].id);
    return { id: matches[0].id, created: false };
  }
  const id = await createPlace.withOutput(
    async (receipt) => receipt,
    databaseForTransaction(tx),
    placeSchemaBindings.createInput.parse({
      ...input,
      address: input.address?.trim() || null,
      city: input.city?.trim() || null,
      region: input.region?.trim() || null,
      country: input.country?.trim() || null,
      kind: "restaurant",
    }),
    actor,
  );
  return { id: id.entityId, created: true };
}

/** Serialize new Meal references with generic Place removal. */
export async function lockMealPlace(tx: DrizzleTransaction, id: PlaceId) {
  const [row] = await tx
    .select({ id: place.id })
    .from(place)
    .where(and(eq(place.id, id), notDeleted(place)))
    .for("update");
  if (!row)
    throw createAppError(
      "PLACE_NOT_FOUND",
      "The selected restaurant is no longer available.",
    );
  return id;
}

type PlaceUpdateData = PlaceUpdateInput["data"];

export const updatePlace = defineMutationWriter({
  entity: "place",
  read: async (
    receipt: MutationReceipt<"place">,
    db: Database,
    _id: PlaceShortcode,
    _data: PlaceUpdateData,
    _actor: ActorContext,
  ) => readMutationById(placeCrud.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    shortcode: PlaceShortcode,
    data: PlaceUpdateData,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      await lockPlaceHierarchy(tx);
      const resolvedId = await resolveOrThrow(tx, "place", shortcode);
      const [existing] = await tx
        .select()
        .from(place)
        .where(and(eq(place.id, resolvedId), notDeleted(place)))
        .limit(1)
        .for("update");
      if (!existing) {
        throw createAppError(
          "PLACE_NOT_FOUND",
          `Place not found: ${shortcode}`,
        );
      }
      const patch: Partial<typeof place.$inferInsert> = {};
      if (data.name !== undefined) patch.name = data.name.trim();
      if (data.kind !== undefined) patch.kind = data.kind;
      if (data.parentPlaceId !== undefined) {
        const nextParentId = data.parentPlaceId
          ? await resolveOrThrow(tx, "place", data.parentPlaceId)
          : null;
        await assertValidPlaceParent(tx, resolvedId, nextParentId);
        patch.parentPlaceId = nextParentId;
      }
      if (data.city !== undefined) patch.city = data.city?.trim() || null;
      if (data.region !== undefined) patch.region = data.region?.trim() || null;
      if (data.country !== undefined)
        patch.country = data.country?.trim() || null;
      if (data.address !== undefined)
        patch.address = data.address?.trim() || null;
      if (data.latitude !== undefined) patch.latitude = data.latitude;
      if (data.longitude !== undefined) patch.longitude = data.longitude;
      if (data.aliases !== undefined) patch.aliases = data.aliases;
      if (data.notes !== undefined) patch.notes = data.notes?.trim() || null;

      if (Object.keys(patch).length > 0) {
        await tx
          .update(place)
          .set({ ...patch, updatedAt: new Date() })
          .where(eq(place.id, resolvedId));
        const changes = computeChanges(existing, { ...existing, ...patch }, [
          "name",
          "kind",
          "parentPlaceId",
          "city",
          "region",
          "country",
          "address",
          "latitude",
          "longitude",
          "aliases",
          "notes",
        ]);
        if (changes && Object.keys(changes).length > 0) {
          await logAuditEntry(tx, actor, {
            entityKind: "place",
            entityId: resolvedId,
            action: "update",
            changes,
          });
        }
        await recordChange(tx, { kind: "source", categories: ["place"] });
      }
      return resolvedId;
    });
    return readOutput({ entityId: id });
  },
});

export interface PlaceMergeEdgeContext {
  tx: DrizzleTransaction;
  keepId: PlaceId;
  loserIds: PlaceId[];
  now: Date;
}

export const placeMergeEdgeHandlers = (context: PlaceMergeEdgeContext) => {
  const { tx, keepId, loserIds, now } = context;
  return {
    repointChildPlaces: async () => {
      if (loserIds.length === 0) return;
      // Reparent live non-loser children of absorbed places to keepId (never
      // making keepId its own parent), detaching soon-to-be-deleted losers
      // first so depth validation does not count them in any descendant chain.
      const children = await tx
        .select({ id: place.id })
        .from(place)
        .where(
          and(
            inArray(place.parentPlaceId, loserIds),
            notInArray(place.id, loserIds),
            notDeleted(place),
          ),
        );
      await tx
        .update(place)
        .set({ parentPlaceId: null, updatedAt: now })
        .where(and(inArray(place.id, loserIds), notDeleted(place)));
      for (const child of children) {
        if (child.id === keepId) {
          await tx
            .update(place)
            .set({ parentPlaceId: null, updatedAt: now })
            .where(eq(place.id, child.id));
        } else {
          await assertValidPlaceParent(tx, child.id, keepId);
          await tx
            .update(place)
            .set({ parentPlaceId: keepId, updatedAt: now })
            .where(eq(place.id, child.id));
        }
      }
    },
    repointOutings: async () => {
      if (loserIds.length === 0) return;
      await tx
        .update(outing)
        .set({ placeId: keepId, updatedAt: now })
        .where(and(inArray(outing.placeId, loserIds), notDeleted(outing)));
    },
    repointMeals: async () => {
      if (loserIds.length === 0) return;
      await tx
        .update(meal)
        .set({ placeId: keepId, updatedAt: now })
        .where(inArray(meal.placeId, loserIds));
    },
    repointProductExperiences: async () => {
      if (loserIds.length === 0) return;
      // Removed experiences can be restored, so they follow too.
      await tx
        .update(productExperience)
        .set({ placeId: keepId, updatedAt: now })
        .where(inArray(productExperience.placeId, loserIds));
    },
    repointSetOverrides: async () => {
      if (loserIds.length === 0) return;
      // First repoint overrides from losers to keepId.
      await tx
        .update(outingSet)
        .set({ placeOverrideId: keepId, updatedAt: now })
        .where(
          and(
            inArray(outingSet.placeOverrideId, loserIds),
            notDeleted(outingSet),
          ),
        );
      // Enforce invariant: OutingSet.placeOverrideId must never equal parent Outing.placeId.
      const redundant = await tx
        .select({ id: outingSet.id })
        .from(outingSet)
        .innerJoin(
          outing,
          and(eq(outing.id, outingSet.outingId), notDeleted(outing)),
        )
        .where(
          and(
            eq(outingSet.placeOverrideId, keepId),
            eq(outing.placeId, keepId),
            isNull(outingSet.deletedAt),
          ),
        );
      if (redundant.length > 0) {
        await tx
          .update(outingSet)
          .set({ placeOverrideId: null, updatedAt: now })
          .where(
            inArray(
              outingSet.id,
              redundant.map((r) => r.id),
            ),
          );
      }
    },
  };
};

export async function mergePlaces(
  db: Database,
  input: { keepId: PlaceShortcode; mergeIds: PlaceShortcode[] },
  actor: ActorContext,
) {
  const { keepId, loserIds } = await resolveMergeTargets(db, {
    entity: "place",
    ...input,
  });
  return withTransaction(db, async (tx) => {
    await enterRemovalGate(tx);
    await lockPlaceHierarchy(tx);

    // Prevent merging an ancestor into one of its descendants!
    const graph = await loadLivePlaceGraph(tx);
    let cursor: PlaceId | null = graph.get(keepId)?.parentPlaceId ?? null;
    const seen = new Set<PlaceId>([keepId]);
    while (cursor !== null && !seen.has(cursor)) {
      if (loserIds.includes(cursor)) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Cannot merge a parent place into one of its descendant places.",
        );
      }
      seen.add(cursor);
      cursor = graph.get(cursor)?.parentPlaceId ?? null;
    }

    const rows = await tx
      .select()
      .from(place)
      .where(inArray(place.id, [keepId, ...loserIds]))
      .orderBy(place.id)
      .for("update");
    const keepRow = rows.find((r) => r.id === keepId);
    if (!keepRow) {
      throw createAppError(
        "PLACE_NOT_FOUND",
        `Place not found: ${input.keepId}`,
      );
    }
    const loserRows = rows.filter((r) => r.id !== keepId);
    const seenAliases = new Set<string>([keepRow.name.toLowerCase()]);
    const mergedAliases: string[] = [];
    for (const candidate of [
      ...keepRow.aliases,
      ...loserRows.flatMap((r) => [r.name, ...r.aliases]),
    ]) {
      const key = candidate.toLowerCase();
      if (seenAliases.has(key)) continue;
      seenAliases.add(key);
      mergedAliases.push(candidate);
    }

    await tx
      .update(place)
      .set({
        aliases: mergedAliases,
        city: keepRow.city ?? loserRows.find((r) => r.city)?.city ?? null,
        region:
          keepRow.region ?? loserRows.find((r) => r.region)?.region ?? null,
        country:
          keepRow.country ?? loserRows.find((r) => r.country)?.country ?? null,
        updatedAt: new Date(),
      })
      .where(eq(place.id, keepId));

    const now = new Date();
    await applyMergePolicy(tx, {
      entity: "place",
      keepId,
      loserIds,
      liveOnly: true,
      overrides: (
        await DECLARED_EDGE_MERGE_HOOKS.place({ tx, keepId, loserIds, now })
      ).overrides,
    });
    const { removed } = await finalizeMerge(tx, {
      entity: "place",
      table: place,
      keepId,
      loserIds,
      removal: "soft",
      actor,
      survivorChanges: { mergedFrom: { from: null, to: loserIds } },
    });

    return {
      mergeSummary: {
        deletedIds: uniq(input.mergeIds),
        merged: removed,
      },
    };
  });
}

const placeMergeInput = mergeInputFor(placeSchemaBindings.id);
const placeMergeSummary = z.object({
  deletedIds: z.array(placeSchemaBindings.id),
  merged: z.number().int().nonnegative(),
});

export const placeRepository = defineRepository("place", {
  schemas: placeSchemaBindings,
  scaffold: placeScaffold,
  create: asActor(createPlace.read),
  update: asActor(updatePlace.read),
  merge: {
    input: placeMergeInput,
    output: z.object({
      place: rawPlaceOut,
      mergeSummary: placeMergeSummary,
    }),
    item: (output) => output.place,
    summary: (output) => output.mergeSummary,
    execute: mergeWithReadback(
      mergePlaces,
      readPlace,
      (item, mergeSummary) => ({ place: item, mergeSummary }),
    ),
  },
});
