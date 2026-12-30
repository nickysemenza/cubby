/**
 * Read bindings a declaration already implies. A scaffold adds the ones its
 * read schema carries instead of loading each by hand.
 */
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { and, asc, eq, getTableColumns, inArray } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { mapImages } from "~/server/db/helpers/transform";
import { entityAttachment, image } from "~/server/db/schema";

import type { ListReadOptions } from "./list-projection";

type Row = { id: string };
type Bindings<R extends Row> = NonNullable<ListReadOptions<R>["bindings"]>;
type Bind<R extends Row> = Parameters<Bindings<R>>[0];

/** The part of `schema` holding `keys`, for a value whose keys are data. */
const picked = (schema: z.ZodObject, keys: readonly string[]) =>
  z.object(Object.fromEntries(keys.map((key) => [key, schema.shape[key]!])));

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

/** Lookups for every reference published beside its name (`plantId` with `plantName`). */
export const namedReferences = (
  entity: ShortcodeEntity,
  schema: z.ZodObject,
): NonNullable<ListReadOptions<Row>["references"]> =>
  Object.fromEntries(
    entityFieldModels[entity].fields.flatMap(({ key, reference }) => {
      const name = key.replace(/Id$/, "Name");
      return reference && !reference.multiple && name in schema.shape
        ? [[key, { kind: "lookup" as const, missing: "null" as const, name }]]
        : [];
    }),
  );
