import {
  entityFieldModels,
  type EntityFieldModel,
} from "@cubby/schemas/entity-fields";
import {
  entityKernelFacts,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import type { entityMutationItem } from "@cubby/schemas/entity-mutation";
import {
  getTableColumns,
  getTableName,
  sql,
  type AnyColumn,
  type SQL,
  type Table,
} from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { boundTransaction, getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  canonicalUuids,
  textArrayParam,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { storedScalarSql } from "~/server/db/helpers/transform";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import type { EntityListScaffold } from "~/server/generic/list/repo/list";

const valuesSchema = z.record(z.string(), z.json());
const rowSchema = z.object({
  id: z.string(),
  values: valuesSchema,
});
const manyRowSchema = rowSchema.extend({ entityId: z.string() });
const tables = new Map(Object.entries(SHORTCODE_TABLE));

type ReceiptItem = z.infer<typeof entityMutationItem>;
type ReceiptOptions = {
  includeStoredCollections?: boolean;
  referencePolicy?: readonly string[] | "stored-identities";
  scaffold?: EntityListScaffold;
  saved?: { id: string; columns?: Readonly<Record<string, unknown>> };
};

const DIRECT_CARRIABLE_COLUMN_TYPES = new Set([
  "PgText",
  "PgVarchar",
  "PgEnumColumn",
  "PgInteger",
  "PgBoolean",
]);

/**
 * True when every receipt-readable key in `requested` is a direct scalar column
 * that can be carried from pre/post row columns without issuing SQL.
 */
export function isDirectCarriableColumn(
  key: string,
  emojiField: string | null | undefined,
  stored: EntityFieldModel["storage"][number] | undefined,
  field: EntityFieldModel["fields"][number],
  column: AnyColumn | undefined,
): boolean {
  return (
    key !== emojiField &&
    Boolean(stored) &&
    !stored?.specialized &&
    !field.reference &&
    Boolean(column) &&
    DIRECT_CARRIABLE_COLUMN_TYPES.has(column!.columnType)
  );
}

/**
 * Check if all requested fields are directly carriable from RETURNING.
 */
export function canCarryReceiptFields(
  entity: ShortcodeEntity,
  requested: Iterable<string>,
): boolean {
  const table = SHORTCODE_TABLE[entity];
  const columns: Readonly<Record<string, AnyColumn | undefined>> =
    getTableColumns(table);
  const model: EntityFieldModel = entityFieldModels[entity];
  const emojiField = entityKernelFacts[entity].recordEmojiField;
  for (const key of new Set(requested)) {
    if (key === "id") continue;
    const field = model.fields.find((candidate) => candidate.key === key);
    if (!field || field.collection) continue;
    const stored = model.storage.find((column) => column.key === key);
    const column = columns[key];
    if (!isDirectCarriableColumn(key, emojiField, stored, field, column)) {
      return false;
    }
  }
  return true;
}

function receiptReferenceSql(
  target: Table,
  uuid: SQL,
  field: string,
  policy: ReceiptOptions["referencePolicy"],
) {
  const lookup = (value: SQL) =>
    sql`(SELECT ${value} FROM ${target} ref WHERE ref.id=${uuid})`;
  if (policy === undefined) return lookup(sql`ref.shortcode`);

  const hideRetired = Array.isArray(policy) && !policy.includes(field);
  const referenceValue = hideRetired
    ? sql`CASE WHEN ${notDeleted("ref")} THEN to_jsonb(ref.shortcode) ELSE 'null'::jsonb END`
    : sql`to_jsonb(ref.shortcode)`;
  // A known retired target can explicitly return JSON null to match detail.
  // After waiting for the owner row, PostgreSQL can see a new FK whose target
  // is missing from the statement's snapshot. Its UUID cannot match a picker.
  return sql`coalesce(${lookup(referenceValue)}, to_jsonb(${uuid}::text))`;
}

/**
 * The SQL each requested key reads, and the RETURNING values a write may
 * carry instead of reading them again.
 */
function receiptSelection(
  entity: ShortcodeEntity,
  requested: Iterable<string>,
  options: ReceiptOptions,
) {
  const table = SHORTCODE_TABLE[entity];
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
      isDirectCarriableColumn(
        key,
        entityKernelFacts[entity].recordEmojiField,
        stored,
        field,
        column,
      ) &&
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
      ? receiptReferenceSql(target, own, key, options.referencePolicy)
      : own;
    selected.push({ key, value });
  }
  const entries = selected.flatMap(({ key, value }) => [
    sql`${key}::text`,
    value,
  ]);
  const name = getTableName(table);
  const savedColumn = (column: string) =>
    sql`${sql.identifier(name)}.${sql.identifier(column)}`;
  const jsonValues = sql`jsonb_build_object(${sql.join(entries, sql`, `)})`;
  return { table, name, carried, selected, savedColumn, jsonValues };
}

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
  options: ReceiptOptions = {},
) {
  const item = await selectMutationReceiptFields(
    db,
    entity,
    { entityId },
    requested,
    options,
  );
  if (!item) throw new Error(`Saved ${entity} is no longer live: ${entityId}`);
  return { item };
}

/** Read authored values using the detail's reference policy, then hold the row until commit. */
export function lockMutationReceiptFields(
  db: Database,
  entity: ShortcodeEntity,
  shortcode: string,
  requested: readonly string[],
  historicalReferences?: readonly string[],
) {
  return selectMutationReceiptFields(db, entity, { shortcode }, requested, {
    includeStoredCollections: true,
    referencePolicy: historicalReferences ?? "stored-identities",
  });
}

/** Read the same authored fields used by the lock check for a page of shortcodes. */
export async function readEditorReceiptFields(
  db: Database,
  entity: ShortcodeEntity,
  shortcodes: readonly string[],
  requested: readonly string[],
  historicalReferences?: readonly string[],
): Promise<ReceiptItem[]> {
  if (!shortcodes.length) return [];
  const { table, name, savedColumn, jsonValues } = receiptSelection(
    entity,
    requested,
    {
      includeStoredCollections: true,
      referencePolicy: historicalReferences ?? "stored-identities",
    },
  );
  const result = await getDb(db).execute(
    sql`SELECT ${savedColumn("shortcode")} AS id, ${jsonValues} AS values
    FROM ${table}
    WHERE ${savedColumn("shortcode")} = ANY(${textArrayParam(shortcodes)})
    AND ${notDeleted(name)}`,
    "objects",
  );
  return z
    .array(rowSchema)
    .parse(result)
    .map(({ id, values }) => ({ ...values, id }));
}

async function selectMutationReceiptFields(
  db: Database,
  entity: ShortcodeEntity,
  target: { entityId: string } | { shortcode: string },
  requested: readonly string[],
  options: ReceiptOptions,
): Promise<ReceiptItem | null> {
  const { table, name, carried, selected, savedColumn, jsonValues } =
    receiptSelection(entity, requested, options);
  if (options.saved && !selected.length)
    return { ...carried, id: options.saved.id };
  const lock = "shortcode" in target;
  const client = lock ? boundTransaction(db) : getDb(db);
  if (!client)
    throw new Error("Expected a transaction for the record edit check");
  const identity = lock
    ? sql`${savedColumn("shortcode")}=${target.shortcode}`
    : sql`${savedColumn("id")}=${target.entityId}::uuid`;
  const result = await client.execute(
    sql`SELECT ${savedColumn("shortcode")} AS id,
    ${jsonValues} AS values
    FROM ${table} WHERE ${identity} AND ${notDeleted(name)} LIMIT 1
    ${lock ? sql`FOR NO KEY UPDATE` : sql.empty()}`,
    "objects",
  );
  const [row] = z.array(rowSchema).parse(result);
  return row ? { ...carried, ...row.values, id: row.id } : null;
}

/**
 * {@link readMutationReceiptFields} for many live records in one statement:
 * each record reads only its own requested keys, keyed by entity id. A record
 * that is no longer live is absent from the result.
 */
export async function readMutationReceiptFieldsMany(
  db: Database,
  entity: ShortcodeEntity,
  requests: readonly { entityId: string; fields: readonly string[] }[],
  options: Pick<ReceiptOptions, "scaffold"> = {},
): Promise<Map<string, ReceiptItem>> {
  const ids = canonicalUuids(requests.map((request) => request.entityId));
  if (!ids.length) return new Map();
  const { table, name, savedColumn, jsonValues } = receiptSelection(
    entity,
    requests.flatMap((request) => request.fields),
    options,
  );
  const result = await getDb(db).execute(
    sql`SELECT ${savedColumn("id")}::text AS "entityId", ${savedColumn("shortcode")} AS id,
    ${jsonValues} AS values
    FROM ${table} WHERE ${savedColumn("id")} = ANY(${uuidArrayParam(ids)}) AND ${notDeleted(name)}`,
    "objects",
  );
  const rows = new Map(
    z
      .array(manyRowSchema)
      .parse(result)
      .map((row) => [row.entityId, row]),
  );
  const items = new Map<string, ReceiptItem>();
  for (const { entityId, fields } of requests) {
    const row = rows.get(entityId);
    if (!row) continue;
    const wanted = new Set(fields);
    items.set(entityId, {
      ...Object.fromEntries(
        Object.entries(row.values).filter(([key]) => wanted.has(key)),
      ),
      id: row.id,
    });
  }
  return items;
}
