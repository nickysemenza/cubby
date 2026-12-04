import {
  entityFieldModels,
  type EntityFieldModel,
} from "@cubby/schemas/entity-fields";
import {
  entityInspectorMetadata,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import type { entityMutationItem } from "@cubby/schemas/entity-mutation";
import {
  getTableColumns,
  getTableName,
  sql,
  type AnyColumn,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { storedScalarSql } from "~/server/db/helpers/transform";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import type { EntityListScaffold } from "~/server/generic/list/repo/list";

const valuesSchema = z.record(z.string(), z.json());
const rowSchema = z.object({
  id: z.string(),
  values: valuesSchema,
});
const tables = new Map(Object.entries(SHORTCODE_TABLE));

/**
 * Only submitted scalars and point-reference identities cross the write
 * boundary. A key with no stored column reads the SQL its entity's scaffold
 * declares for list reads, so the row keeps its table name here.
 */
export async function readMutationReceiptFields(
  db: Database,
  entity: ShortcodeEntity,
  entityId: string,
  requested: readonly string[],
  options: {
    includeStoredCollections?: boolean;
    scaffold?: EntityListScaffold;
    saved?: { id: string; columns?: Readonly<Record<string, unknown>> };
  } = {},
) {
  const table = SHORTCODE_TABLE[entity];
  const name = getTableName(table);
  const savedColumn = (column: string) =>
    sql`${sql.identifier(name)}.${sql.identifier(column)}`;
  const columns: Readonly<Record<string, AnyColumn | undefined>> =
    getTableColumns(table);
  const model: EntityFieldModel = entityFieldModels[entity];
  const carried: Record<string, string | number | boolean | null> = {};
  const selected: {
    key: string;
    value: SQL;
  }[] = [];
  for (const key of new Set(requested)) {
    const field = model.fields.find((field) => field.key === key);
    const stored = model.storage.find((column) => column.key === key);
    if (!field || (field.collection && !options.includeStoredCollections))
      continue;
    const saved = options.saved?.columns?.[key];
    const column = columns[key];
    // Other columns may require SQL conversion (money, timestamps, references)
    // or have been applied by a field decision after the authored write.
    if (
      key !== entityInspectorMetadata[entity].recordEmojiField &&
      stored &&
      !stored.specialized &&
      !field.reference &&
      column &&
      [
        "PgText",
        "PgVarchar",
        "PgEnumColumn",
        "PgInteger",
        "PgBoolean",
      ].includes(column.columnType) &&
      (saved === null ||
        typeof saved === "string" ||
        typeof saved === "number" ||
        typeof saved === "boolean")
    ) {
      carried[key] = saved;
      continue;
    }
    const adapted = stored ? undefined : options.scaffold?.valueSql(key);
    const own =
      adapted ??
      (stored ? storedScalarSql(columns, key, stored.specialized) : undefined);
    if (!own) continue;
    const target =
      !adapted && field.reference && !field.reference.multiple
        ? tables.get(field.reference.entity)
        : undefined;
    const value = target
      ? sql`(SELECT ref.shortcode FROM ${target} ref WHERE ref.id=${own})`
      : own;
    selected.push({ key, value });
  }
  if (options.saved && !selected.length)
    return { item: { ...carried, id: options.saved.id } };
  const entries = selected.flatMap(({ key, value }) => [
    sql`${key}::text`,
    value,
  ]);
  const result = await getDb(db).execute(
    sql`SELECT ${savedColumn("shortcode")} AS id,
    jsonb_build_object(${sql.join(entries, sql`, `)}) AS values
    FROM ${table} WHERE ${savedColumn("id")}=${entityId}::uuid AND ${notDeleted(name)} LIMIT 1`,
    "objects",
  );
  const [row] = z.array(rowSchema).parse(result);
  if (!row) throw new Error(`Saved ${entity} is no longer live: ${entityId}`);
  const item: z.infer<typeof entityMutationItem> = {
    ...carried,
    ...row.values,
    id: row.id,
  };
  return { item };
}
