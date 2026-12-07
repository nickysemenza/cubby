import { auditEntitySchema } from "@cubby/schemas/audit";
import type { ActorContext } from "@cubby/schemas/context";
import { recordEmojiInput } from "@cubby/schemas/emoji";
import type { Entity } from "@cubby/schemas/entity";
import { entityInspectorMetadata } from "@cubby/schemas/entity-manifest";
import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";

import { settleFieldEdits } from "~/server/ai/fields/repo/field-decisions";
import { fieldsPlanOf } from "~/server/ai/fields/repo/plan";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { canonicalUuids, uuidArrayParam } from "~/server/db/helpers/query";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

/** Every new identity write uses the shared emoji validation. */
export function normalizeRecordEmoji(entity: Entity, input: unknown) {
  const data = z.record(z.string(), z.unknown()).parse(input);
  const field = entityInspectorMetadata[entity].recordEmojiField;
  if (!field) return data;
  if (!Object.hasOwn(data, field)) return data;
  return { ...data, [field]: recordEmojiInput.parse(data[field]) };
}

/** The kernel owns identity persistence independently of repository domain patches. */
export function repositoryRecordInput(entity: Entity, input: unknown) {
  const data = { ...z.record(z.string(), z.unknown()).parse(input) };
  const field = entityInspectorMetadata[entity].recordEmojiField;
  if (!field) return data;
  delete data[field];
  return data;
}

/**
 * Write a record's emoji. A `fields` scope owns the emoji of an entity whose
 * manifest lets Cubby fill it: there the write is the actor's decision, which
 * the scope applies in this transaction (and audits).
 */
export async function writeRecordEmoji(
  db: Database,
  actor: ActorContext,
  entity: keyof typeof SHORTCODE_TABLE,
  id: string,
  input: unknown,
  previous: string | null = null,
) {
  const field = entityInspectorMetadata[entity].recordEmojiField;
  if (!field) return;
  const data = z.record(z.string(), z.unknown()).parse(input);
  if (!Object.hasOwn(data, field)) return;
  const value = recordEmojiInput.parse(data[field]);
  const plan = fieldsPlanOf(entity);
  if (plan?.writes.includes(field)) {
    await settleFieldEdits(
      db,
      actor,
      plan,
      id,
      { [field]: previous },
      { [field]: value },
    );
    return;
  }
  const table = SHORTCODE_TABLE[entity];
  await unwrapDb(db).execute(
    sql`UPDATE ${table} SET ${sql.identifier(field)} = ${value} WHERE ${table.id} = ${id} AND ${notDeleted(table)}`,
  );
}

/**
 * Live records' emoji by shortcode in one batched read. Codes that name no
 * live record (bucket sentinels such as `uncategorized`) are absent.
 */
export async function recordEmojiByCode(
  db: Database | DrizzleTransaction,
  entity: keyof typeof SHORTCODE_TABLE,
  codes: Iterable<string>,
): Promise<Map<string, string | null>> {
  const field = entityInspectorMetadata[entity].recordEmojiField;
  const unique = [...new Set(codes)];
  if (!field || !unique.length) return new Map();
  const table = SHORTCODE_TABLE[entity];
  const columns: Record<string, PgColumn> = getTableColumns(table);
  const column = columns[field];
  if (!column) throw new Error(`Missing declared emoji column for ${entity}`);
  const values = await unwrapDb(db)
    .select({ code: table.shortcode, emoji: sql<string | null>`${column}` })
    .from(table)
    .where(and(inArray(table.shortcode, unique), notDeleted(table)));
  return new Map(values.map((row) => [row.code, row.emoji]));
}

const identity = z.looseObject({ id: z.string() });
/** A single batched identity lookup, including readers that select explicit columns. */
export async function withRecordEmoji<Row>(
  db: Database | DrizzleTransaction,
  entity: keyof typeof SHORTCODE_TABLE,
  rows: readonly Row[],
): Promise<Row[]> {
  const field = entityInspectorMetadata[entity].recordEmojiField;
  if (!field || !rows.length) return [...rows];
  // A list read that projects the stored emoji already carries it; re-reading
  // it by shortcode cost every such page a round trip.
  const carried = z.object({ [field]: z.string().nullable() });
  if (rows.every((row) => carried.safeParse(row).success)) return [...rows];
  const byCode = await recordEmojiByCode(
    db,
    entity,
    rows.map((row) => identity.parse(row).id),
  );
  return rows.map((row) => {
    const emoji = byCode.get(identity.parse(row).id) ?? null;
    return Object.assign({}, row, {
      [field]: emoji,
    });
  });
}

export async function recordEmojiBeforeUpdate(
  db: Database,
  entity: keyof typeof SHORTCODE_TABLE,
  code: string,
  input: unknown,
) {
  const field = entityInspectorMetadata[entity].recordEmojiField;
  if (
    !field ||
    !Object.hasOwn(z.record(z.string(), z.unknown()).parse(input), field)
  )
    return undefined;
  const table = SHORTCODE_TABLE[entity];
  const columns: Record<string, PgColumn> = getTableColumns(table);
  const column = columns[field];
  if (!column) throw new Error(`Missing declared emoji column for ${entity}`);
  const rows = await unwrapDb(db)
    .select({ value: sql<string | null>`${column}` })
    .from(table)
    .where(and(eq(table.shortcode, code), notDeleted(table)));
  return rows[0]?.value;
}
export async function auditRecordEmoji(
  db: Database,
  actor: ActorContext,
  entity: keyof typeof SHORTCODE_TABLE,
  id: string,
  previous: string | null | undefined,
  input: unknown,
) {
  const field = entityInspectorMetadata[entity].recordEmojiField;
  if (!field || previous === undefined) return;
  // The `fields` scope audits its own write of an emoji it owns.
  if (fieldsPlanOf(entity)?.writes.includes(field)) return;
  const value = recordEmojiInput.parse(
    z.record(z.string(), z.unknown()).parse(input)[field],
  );
  if (value !== previous)
    await logAuditEntry(db, actor, {
      entityKind: auditEntitySchema.parse(entity),
      entityId: id,
      action: "update",
      changes: { [field]: { from: previous, to: value } },
    });
}

/** A full-record edit may retain an unchanged legacy mark while editing another field. */
export async function normalizeSavedRecordEmoji(
  db: Database,
  entity: keyof typeof SHORTCODE_TABLE,
  code: string,
  input: unknown,
) {
  const data = z.record(z.string(), z.unknown()).parse(input);
  const presentation = entityInspectorMetadata[entity];
  const field = presentation.recordEmojiField;
  if (!field) return normalizeRecordEmoji(entity, data);
  if (
    Object.hasOwn(data, field) &&
    !recordEmojiInput.safeParse(data[field]).success
  ) {
    const previous = await recordEmojiBeforeUpdate(db, entity, code, {
      [field]: data[field],
    });
    if (previous === data[field])
      return Object.fromEntries(
        Object.entries(data).filter(([key]) => key !== field),
      );
  }
  return normalizeRecordEmoji(entity, data);
}

/** Batched internal references also carry their record mark on search surfaces. */
export async function loadRecordEmojiReferences(
  db: Database,
  refs: readonly {
    entityKind: keyof typeof SHORTCODE_TABLE;
    entityId: string;
  }[],
): Promise<Map<string, string | null>> {
  const kinds = [...new Set(refs.map((ref) => ref.entityKind))];
  const values = await Promise.all(
    kinds.map(async (entity) => {
      const field = entityInspectorMetadata[entity].recordEmojiField;
      if (!field) return [];
      const table = SHORTCODE_TABLE[entity];
      const columns: Record<string, PgColumn> = getTableColumns(table);
      const column = columns[field];
      if (!column)
        throw new Error(`Missing declared emoji column for ${entity}`);
      const ids = refs
        .filter((ref) => ref.entityKind === entity)
        .map((ref) => ref.entityId);
      const rows = await unwrapDb(db)
        .select({
          id: sql<string>`${table.id}::text`,
          emoji: sql<string | null>`${column}`,
        })
        .from(table)
        .where(
          and(
            sql`${table.id} = ANY(${uuidArrayParam(canonicalUuids(ids))})`,
            notDeleted(table),
          ),
        );
      return rows.map((row) => [`${entity}:${row.id}`, row.emoji] as const);
    }),
  );
  return new Map(values.flat());
}
