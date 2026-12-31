import type { ShortcodeType } from "@cubby/schemas/values/shortcode";
import { getColumnTable, getTableName, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  foreignKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { entityIdentity } from "~/server/db/entity-identity-schema";

export const baseTimestamps = () => ({
  createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updatedAt", { mode: "date" })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});
export const softDeletedAt = () => ({
  deletedAt: timestamp("deletedAt", { mode: "date" }),
});
export const pkUuid = <T extends string = string>() =>
  uuid("id")
    .primaryKey()
    .default(sql`gen_random_uuid()`)
    .$type<T>();

/** Use the migration naming convention for a single-column foreign key. */
export function namedFk(column: AnyPgColumn, foreignColumn: AnyPgColumn) {
  return foreignKey({
    name: [
      getTableName(getColumnTable(column)),
      column.name,
      getTableName(getColumnTable(foreignColumn)),
      foreignColumn.name,
      "fk",
    ]
      .join("_")
      .slice(0, 63),
    columns: [column],
    foreignColumns: [foreignColumn],
  });
}

const entityIdColumn = () => uuid("entityId");
const entityKindColumn = <K extends string>() => text("entityKind").$type<K>();

interface RequiredEntityRef<K extends string> {
  entityId: ReturnType<ReturnType<typeof entityIdColumn>["notNull"]>;
  entityKind: ReturnType<ReturnType<typeof entityKindColumn<K>>["notNull"]>;
}
interface NullableEntityRef<K extends string> {
  entityId: ReturnType<typeof entityIdColumn>;
  entityKind: ReturnType<typeof entityKindColumn<K>>;
}

/**
 * The one shape of "a column that points at any entity": `entityId`
 * (`Entity.id`) plus the `entityKind` stored beside it. Every such table binds
 * the pair to `Entity(id, kind)` with `entityRefFk`, so a row cannot name an
 * entity of a kind it is not. A nullable ref (an AI call with no subject)
 * passes the composite FK by MATCH SIMPLE while either half is null.
 */
export function entityRef<K extends string = ShortcodeType>(options: {
  nullable: false;
}): RequiredEntityRef<K>;
export function entityRef<K extends string = ShortcodeType>(options: {
  nullable: true;
}): NullableEntityRef<K>;
export function entityRef<K extends string>(options: {
  nullable: boolean;
}): RequiredEntityRef<K> | NullableEntityRef<K> {
  return options.nullable
    ? { entityId: entityIdColumn(), entityKind: entityKindColumn<K>() }
    : {
        entityId: entityIdColumn().notNull(),
        entityKind: entityKindColumn<K>().notNull(),
      };
}

/** The composite-FK half of `entityRef`; each table keeps its own name. */
export const entityRefFk = (
  name: string,
  table: { entityId: AnyPgColumn; entityKind: AnyPgColumn },
) =>
  foreignKey({
    name,
    columns: [table.entityId, table.entityKind],
    foreignColumns: [entityIdentity.id, entityIdentity.kind],
  });
