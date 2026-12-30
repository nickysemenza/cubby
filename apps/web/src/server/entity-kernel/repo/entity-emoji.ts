import { auditEntitySchema } from "@cubby/schemas/audit";
import type { ActorContext } from "@cubby/schemas/context";
import { recordEmojiInput } from "@cubby/schemas/emoji";
import type { Entity } from "@cubby/schemas/entity";
import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { and, getTableColumns, inArray, sql } from "drizzle-orm";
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
  const field = entityKernelFacts[entity].recordEmojiField;
  if (!field) return data;
  if (!Object.hasOwn(data, field)) return data;
  return { ...data, [field]: recordEmojiInput.parse(data[field]) };
}

/** The kernel owns identity persistence independently of repository domain patches. */
export function repositoryRecordInput(entity: Entity, input: unknown) {
  const data = { ...z.record(z.string(), z.unknown()).parse(input) };
  const field = entityKernelFacts[entity].recordEmojiField;
  if (!field) return data;
  delete data[field];
  return data;
}

/**
 * Write a record's emoji. Where Cubby may also fill it, the write is recorded
 * as the actor's Decision too, so the async fill job leaves it alone.
 * Returns the parsed change so update callers can reuse it for auditing.
 */
export async function writeRecordEmoji(
  db: Database,
  actor: ActorContext,
  entity: keyof typeof SHORTCODE_TABLE,
  id: string,
  input: unknown,
  previous: string | null = null,
): Promise<{ field: string; value: string | null } | null> {
  const field = entityKernelFacts[entity].recordEmojiField;
  if (!field) return null;
  const data = z.record(z.string(), z.unknown()).parse(input);
  if (!Object.hasOwn(data, field)) return null;
  const value = recordEmojiInput.parse(data[field]);
  const table = SHORTCODE_TABLE[entity];
  await unwrapDb(db).execute(
    sql`UPDATE ${table} SET ${sql.identifier(field)} = ${value} WHERE ${table.id} = ${id} AND ${notDeleted(table)}`,
  );
  const plan = fieldsPlanOf(entity);
  if (previous !== value && plan?.writes.includes(field))
    await settleFieldEdits(db, actor, plan, id, {
      [field]: { from: previous, to: value },
    });
  return { field, value };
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
  const field = entityKernelFacts[entity].recordEmojiField;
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
  const field = entityKernelFacts[entity].recordEmojiField;
  if (!field || !rows.length) return [...rows];
  // A list read that projects the stored emoji already carries it; re-reading
  // it by shortcode cost every such page a round trip.
  const carried = z.object({ [field]: z.string().nullable() });
  if (rows.every((row) => carried.safeParse(row).success)) return [...rows];
  const codes = rows.map((row) => identity.parse(row).id);
  const byCode = await recordEmojiByCode(db, entity, codes);
  return rows.map((row, index) => {
    const emoji = byCode.get(codes[index]!) ?? null;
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
  const field = entityKernelFacts[entity].recordEmojiField;
  if (
    !field ||
    !Object.hasOwn(z.record(z.string(), z.unknown()).parse(input), field)
  )
    return undefined;
  return (await recordEmojiByCode(db, entity, [code])).get(code);
}
export async function auditRecordEmoji(
  db: Database,
  actor: ActorContext,
  entity: keyof typeof SHORTCODE_TABLE,
  id: string,
  previous: string | null | undefined,
  written: { field: string; value: string | null } | null,
) {
  if (!written || previous === undefined) return;
  if (written.value !== previous)
    await logAuditEntry(db, actor, {
      entityKind: auditEntitySchema.parse(entity),
      entityId: id,
      action: "update",
      changes: { [written.field]: { from: previous, to: written.value } },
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
  const field = entityKernelFacts[entity].recordEmojiField;
  if (!field || !Object.hasOwn(data, field)) return data;
  const value = recordEmojiInput.safeParse(data[field]);
  if (value.success) return { ...data, [field]: value.data };
  const previous = await recordEmojiBeforeUpdate(db, entity, code, {
    [field]: data[field],
  });
  if (previous === data[field]) {
    delete data[field];
    return data;
  }
  throw value.error;
}

/** Batched internal references also carry their record mark on search surfaces. */
export async function loadRecordEmojiReferences(
  db: Database,
  refs: readonly {
    entityKind: keyof typeof SHORTCODE_TABLE;
    entityId: string;
  }[],
): Promise<Map<string, string | null>> {
  const idsByKind = new Map<keyof typeof SHORTCODE_TABLE, string[]>();
  for (const { entityKind, entityId } of refs) {
    const ids = idsByKind.get(entityKind);
    if (ids) ids.push(entityId);
    else idsByKind.set(entityKind, [entityId]);
  }
  const values = await Promise.all(
    [...idsByKind].map(async ([entity, ids]) => {
      const field = entityKernelFacts[entity].recordEmojiField;
      if (!field) return [];
      const table = SHORTCODE_TABLE[entity];
      const columns: Record<string, PgColumn> = getTableColumns(table);
      const column = columns[field];
      if (!column)
        throw new Error(`Missing declared emoji column for ${entity}`);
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
