import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { and, getTableColumns, inArray, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { canonicalUuids, uuidArrayParam } from "~/server/db/helpers/query";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";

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
