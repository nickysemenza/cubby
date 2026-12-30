/**
 * Read bindings a declaration already implies: effective values with their
 * provenance, blocked-by links, and an entity's own photos. A scaffold spreads
 * the ones its read schema carries instead of loading each by hand.
 */
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { generatedEntityListFields } from "@cubby/schemas/entity-list-fields";
import {
  entityManifest,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import { and, asc, eq, getTableColumns, inArray } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { ENTITY_EDGE_SEMANTICS } from "~/server/db/entity-edge-semantics";
import { EDGE_KEY_TARGET_ENTITY } from "~/server/db/entity-incoming-edges";
import {
  databaseForTransaction,
  isTransaction,
  unwrapDb,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { mapImages } from "~/server/db/helpers/transform";
import { entityAttachment, image } from "~/server/db/schema";
import { loadInheritedFieldResolutions } from "~/server/generic/derived/repo/inherited-resolution";
import {
  dependencyCodesFor,
  type DependencyEntity,
} from "~/server/generic/entity-links/repo/dependency-edges";

import type { ListReadOptions } from "./list-projection";

type Row = { id: string };
type Bindings<R extends Row> = NonNullable<ListReadOptions<R>["bindings"]>;
type Bind<R extends Row> = Parameters<Bindings<R>>[0];

const readDatabase = (db: Database | DrizzleTransaction): Database =>
  isTransaction(db) ? databaseForTransaction(db) : db;

/** The part of `schema` holding `keys`, for a value whose keys are data. */
const picked = (schema: z.ZodObject, keys: readonly string[]) =>
  z.object(Object.fromEntries(keys.map((key) => [key, schema.shape[key]!])));

const nameKeyOf = (field: string) => field.replace(/Id$/, "Name");

/** `fieldResolutions`, each inherited value, and its name when it is a reference. */
export const inheritedReads = <R extends Row>(
  bind: Bind<R>,
  entity: ShortcodeEntity,
  schema: z.ZodObject,
) => {
  const values = Object.keys(generatedEntityListFields[entity].inherit);
  const named = values.filter(
    (field) => field.endsWith("Id") && nameKeyOf(field) in schema.shape,
  );
  return bind
    .ids(({ db, ids }) => loadInheritedFieldResolutions(db, entity, ids))
    .fields(
      picked(schema, [...values, ...named.map(nameKeyOf), "fieldResolutions"]),
      (row, loaded) => {
        const inherited = loaded.get(row.id);
        if (!inherited)
          throw new Error(`${entity} ${row.id} has no inherited values`);
        const { resolutions, names } = inherited;
        return {
          ...Object.fromEntries(
            named.map((field) => [nameKeyOf(field), names[field] ?? null]),
          ),
          ...Object.fromEntries(
            values.map((field) => [field, resolutions[field]?.value ?? null]),
          ),
          fieldResolutions: resolutions,
        };
      },
    );
};

/** `blockedByIds` and `blockingIds`. */
export const dependencyReads = <R extends Row>(
  bind: Bind<R>,
  entity: DependencyEntity,
  schema: z.ZodObject,
) =>
  bind
    .ids(({ db, ids }) => dependencyCodesFor(readDatabase(db), entity, ids))
    .fields(picked(schema, ["blockedByIds", "blockingIds"]), (row, loaded) => ({
      blockedByIds: loaded.blockedBy.get(row.id) ?? [],
      blockingIds: loaded.blocking.get(row.id) ?? [],
    }));

/** The photos an entity stores in its own gallery, in their saved order. */
export const galleryReads = <R extends Row>(
  bind: Bind<R>,
  schema: z.ZodObject,
) =>
  bind
    .ids(async ({ db, ids }) => {
      const rows = ids.length
        ? await unwrapDb(db)
            .select({
              owner: entityAttachment.entityId,
              image: getTableColumns(image),
            })
            .from(entityAttachment)
            .innerJoin(image, eq(image.id, entityAttachment.imageId))
            .where(
              and(
                inArray(entityAttachment.entityId, [...ids]),
                notDeleted(entityAttachment),
              ),
            )
            .orderBy(
              asc(entityAttachment.sortOrder),
              asc(entityAttachment.createdAt),
              asc(entityAttachment.id),
            )
        : [];
      return new Map(
        Object.entries(groupBy(rows, ({ owner }) => String(owner))),
      );
    })
    .fields(picked(schema, ["images"]), (row, loaded) => ({
      images: mapImages(loaded.get(row.id) ?? []),
    }));

/** Whether an entity's stored reference may outlive the record it names. */
const targetMayBeDeleted = (entity: ShortcodeEntity, column: string) => {
  const key = `${entityManifest[entity].dbTable}.${column}`;
  const target = EDGE_KEY_TARGET_ENTITY.get(key);
  if (!target) return false;
  const edges: Record<string, { liveness: { kind: string } }> =
    ENTITY_EDGE_SEMANTICS[target];
  return edges[key]?.liveness.kind === "allow-target-deleted";
};

/**
 * Lookups for every reference published beside its name (`plantId` with
 * `plantName`), except the ones `inheritedReads` loads. A deleted target is
 * still named where its edge allows one, and where the field cannot read as
 * empty.
 */
export const namedReferences = (
  entity: ShortcodeEntity,
  schema: z.ZodObject,
): NonNullable<ListReadOptions<Row>["references"]> =>
  Object.fromEntries(
    entityFieldModels[entity].fields.flatMap(({ key, reference }) => {
      const name = nameKeyOf(key);
      if (
        !reference ||
        reference.multiple ||
        !(name in schema.shape) ||
        key in generatedEntityListFields[entity].inherit
      )
        return [];
      const includeDeleted =
        targetMayBeDeleted(entity, key) ||
        !z.safeParse(schema.shape[key], null).success;
      return [
        [
          key,
          {
            kind: "lookup" as const,
            missing: "null" as const,
            name,
            includeDeleted,
          },
        ],
      ];
    }),
  );
