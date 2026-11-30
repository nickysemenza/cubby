import {
  entityFieldModels,
  type EntityFieldModel,
} from "@cubby/schemas/entity-fields";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { entityMutationItem } from "@cubby/schemas/entity-mutation";
import { getTableColumns, getTableName, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { amountJsonSql } from "~/server/db/helpers/transform";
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
  } = {},
) {
  const table = SHORTCODE_TABLE[entity];
  const name = getTableName(table);
  const savedColumn = (column: string) =>
    sql`${sql.identifier(name)}.${sql.identifier(column)}`;
  const columns = Object.values(getTableColumns(table));
  const model: EntityFieldModel = entityFieldModels[entity];
  const selected: {
    key: string;
    value: SQL;
  }[] = [];
  for (const key of new Set(requested)) {
    const field = model.fields.find((field) => field.key === key);
    const stored = model.storage.find((column) => column.key === key);
    const column = columns.find((column) => column.name === stored?.column);
    if (!field || (field.collection && !options.includeStoredCollections))
      continue;
    const adapted = stored ? undefined : options.scaffold?.valueSql(key);
    const amountValue = columns.find((column) => column.name === `${key}Value`);
    const amountUnit = columns.find((column) => column.name === `${key}Unit`);
    const own =
      adapted ??
      (stored?.specialized === "amount-columns" && amountValue && amountUnit
        ? amountJsonSql(amountValue, amountUnit)
        : column
          ? stored?.specialized === "minor-unit-money"
            ? minorToDollarsSql(savedColumn(column.name), "numeric")
            : savedColumn(column.name)
          : undefined);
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
    id: row.id,
    ...row.values,
  };
  return { item };
}
