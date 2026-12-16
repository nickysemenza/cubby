import { entityRefKey } from "@cubby/schemas/entity";
/** Central, batched boundary between public shortcodes and private UUIDs. */
import { type ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
  type EntityId,
  type EntityRef,
  parseEntityId,
  parseEntityRef,
} from "@cubby/schemas/identifiers";
import {
  parseShortcode,
  parseShortcodeFor,
  type ShortcodeFor,
} from "@cubby/schemas/values/shortcode";
import {
  and,
  eq,
  getTableColumns,
  inArray,
  sql,
  type InferSelectModel,
} from "drizzle-orm";
import { uniq } from "es-toolkit";
import { z } from "zod";

import { notDeleted } from "~/server/db/helpers/predicates";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { repositoryReadBinding } from "~/server/entity-kernel/read.boundary";
import { describeUnresolvableCode } from "~/server/entity-kernel/repo/entity-identity";
import { createAppError } from "~/server/errors/app-error";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import type {
  ShortcodeTable,
  ShortcodeTableFor,
} from "~/server/generic/shortcode/repo/shortcode-tables";

export type { EntityRef } from "@cubby/schemas/identifiers";

const nameSchema = z.string();
const emojiSchema = z.string().nullable();

/** Accepts legacy codes; `parseShortcode` normalizes them before lookup. */
export async function resolveShortcode(
  db: RepositoryQueryInput,
  code: string,
): Promise<EntityRef | null> {
  const parsed = parseShortcode(code);
  if (!parsed) return null;
  const [row] = await resolveParsed(db, parsed.type, [parsed.shortcode]);
  return row ? parseEntityRef(row.entity, row.id) : null;
}

/** Resolves only live rows of the expected entity; a mismatched prefix is null. */
export async function resolveLiveShortcode<E extends ShortcodeEntity>(
  db: RepositoryQueryInput,
  code: string,
  entity: E,
): Promise<EntityId<E> | null> {
  const parsed = parseShortcode(code);
  if (!parsed || parsed.type !== entity) return null;

  const table: ShortcodeTable = SHORTCODE_TABLE[entity];
  const rows = await unwrapDb(db)
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.shortcode, parsed.shortcode), notDeleted(table)))
    .limit(1);
  const row = rows[0];
  return row ? parseEntityId(entity, row.id) : null;
}

/** Invalid, cross-entity, and soft-deleted codes are absent from the result. */
export async function resolveLiveShortcodes<E extends ShortcodeEntity>(
  db: RepositoryQueryInput,
  codes: readonly string[],
  entity: E,
): Promise<Map<string, EntityId<E>>> {
  const originalsByCanonical = new Map<string, string[]>();
  for (const code of codes) {
    const parsed = parseShortcode(code);
    if (!parsed || parsed.type !== entity) continue;
    const originals = originalsByCanonical.get(parsed.shortcode);
    if (originals) originals.push(code);
    else originalsByCanonical.set(parsed.shortcode, [code]);
  }
  if (originalsByCanonical.size === 0) return new Map();

  const table: ShortcodeTable = SHORTCODE_TABLE[entity];
  const rows = await unwrapDb(db)
    .select({ id: table.id, shortcode: table.shortcode })
    .from(table)
    .where(
      and(
        inArray(table.shortcode, [...originalsByCanonical.keys()]),
        notDeleted(table),
      ),
    );

  const resolved = new Map<string, EntityId<E>>();
  for (const row of rows) {
    const shortcode = parseShortcodeFor(entity, row.shortcode);
    for (const originalCode of originalsByCanonical.get(shortcode) ?? []) {
      resolved.set(originalCode, parseEntityId(entity, row.id));
    }
  }
  return resolved;
}

async function missingShortcode(
  db: RepositoryQueryInput,
  entity: ShortcodeEntity,
  code: string,
) {
  return createAppError(
    ENTITY_NOT_FOUND_REASON[entity],
    (await describeUnresolvableCode(db, entity, code)) ??
      `${ENTITY_LABEL[entity]} not found: ${code}`,
  );
}

/** A writer that needs stored rows for a batch resolves every live shortcode in one SELECT. */
export async function resolveRowsOrThrow<E extends ShortcodeEntity>(
  db: RepositoryQueryInput,
  entity: E,
  codes: readonly string[],
): Promise<Map<string, InferSelectModel<ShortcodeTableFor<E>>>> {
  if (codes.length === 0) return new Map();
  const originalsByCanonical = new Map<string, string[]>();
  const invalid: string[] = [];
  for (const code of codes) {
    const parsed = parseShortcode(code);
    if (!parsed || parsed.type !== entity) {
      invalid.push(code);
      continue;
    }
    const originals = originalsByCanonical.get(parsed.shortcode);
    if (originals) originals.push(code);
    else originalsByCanonical.set(parsed.shortcode, [code]);
  }
  const resolved = new Map<string, InferSelectModel<ShortcodeTableFor<E>>>();
  if (originalsByCanonical.size > 0) {
    const table: ShortcodeTable = SHORTCODE_TABLE[entity];
    const rows = await unwrapDb(db)
      .select(getTableColumns(table))
      .from(table)
      .where(
        and(
          inArray(table.shortcode, [...originalsByCanonical.keys()]),
          notDeleted(table),
        ),
      );
    for (const row of rows) {
      const shortcode = parseShortcodeFor(entity, String(row.shortcode));
      for (const originalCode of originalsByCanonical.get(shortcode) ?? []) {
        // SAFETY: the projection includes every column from SHORTCODE_TABLE[entity].
        resolved.set(
          originalCode,
          row as InferSelectModel<ShortcodeTableFor<E>>,
        );
      }
    }
  }
  const missing = uniq([
    ...invalid,
    ...codes.filter((code) => !resolved.has(code)),
  ]);
  if (missing.length > 0) {
    const explained = await Promise.all(
      missing.map((code) => describeUnresolvableCode(db, entity, code)),
    );
    const unexplained = missing.filter((_, index) => explained[index] === null);
    throw createAppError(
      ENTITY_NOT_FOUND_REASON[entity],
      [
        ...(unexplained.length > 0
          ? [`${ENTITY_LABEL[entity]} not found: ${unexplained.join(", ")}`]
          : []),
        ...explained.filter((line) => line !== null),
      ].join(" "),
    );
  }
  return resolved;
}

/** A writer that needs the stored row can resolve its live shortcode in the same SELECT. */
export async function resolveRowOrThrow<E extends ShortcodeEntity>(
  db: RepositoryQueryInput,
  entity: E,
  code: string,
): Promise<InferSelectModel<ShortcodeTableFor<E>>> {
  const parsed = parseShortcode(code);
  if (parsed?.type === entity) {
    const table: ShortcodeTable = SHORTCODE_TABLE[entity];
    const [row] = await unwrapDb(db)
      .select(getTableColumns(table))
      .from(table)
      .where(and(eq(table.shortcode, parsed.shortcode), notDeleted(table)))
      .limit(1);
    if (row) {
      // SAFETY: the projection includes every column from SHORTCODE_TABLE[entity].
      return row as InferSelectModel<ShortcodeTableFor<E>>;
    }
  }
  throw await missingShortcode(db, entity, code);
}

export async function resolveOrThrow<E extends ShortcodeEntity>(
  db: RepositoryQueryInput,
  entity: E,
  code: string,
): Promise<EntityId<E>> {
  const id = await resolveLiveShortcode(db, code, entity);
  if (id === null) throw await missingShortcode(db, entity, code);
  return id;
}

/** A missing just-created row is an invariant failure, not a client 404. */
export async function resolveCreatedOrInvariant<E extends ShortcodeEntity>(
  db: RepositoryQueryInput,
  entity: E,
  code: string,
): Promise<EntityId<E>> {
  const id = await resolveLiveShortcode(db, code, entity);
  if (!id) {
    throw new Error(
      `Created ${ENTITY_LABEL[entity].toLowerCase()} ${code} could not be resolved`,
    );
  }
  return id;
}

/** Throws with every missing code; returns IDs positionally with duplicates. */
export async function resolveAllOrThrow<E extends ShortcodeEntity>(
  db: RepositoryQueryInput,
  entity: E,
  codes: readonly string[],
): Promise<EntityId<E>[]> {
  if (codes.length === 0) return [];
  const resolved = await resolveLiveShortcodes(db, codes, entity);
  const missing = codes.filter((code) => !resolved.has(code));
  if (missing.length > 0) {
    const codes = uniq(missing);
    const explained = await Promise.all(
      codes.map((code) => describeUnresolvableCode(db, entity, code)),
    );
    const unexplained = codes.filter((_, index) => explained[index] === null);
    throw createAppError(
      ENTITY_NOT_FOUND_REASON[entity],
      [
        ...(unexplained.length > 0
          ? [`${ENTITY_LABEL[entity]} not found: ${unexplained.join(", ")}`]
          : []),
        ...explained.filter((line) => line !== null),
      ].join(" "),
    );
  }
  return codes.map((code) => resolved.get(code)!);
}

/** Drops unresolved codes while preserving the order of resolved ones. */
export async function resolveAllPresent<E extends ShortcodeEntity>(
  db: RepositoryQueryInput,
  entity: E,
  codes: readonly string[],
): Promise<EntityId<E>[]> {
  if (codes.length === 0) return [];
  const resolved = await resolveLiveShortcodes(db, codes, entity);
  return codes.flatMap((code) => {
    const id = resolved.get(code);
    return id === undefined ? [] : [id];
  });
}

export const bindShortcodeResolver = <E extends ShortcodeEntity>(
  entity: E,
) => ({
  one: (db: RepositoryQueryInput, code: string) =>
    resolveOrThrow(db, entity, code),
  all: (db: RepositoryQueryInput, codes: readonly string[]) =>
    resolveAllOrThrow(db, entity, codes),
  present: (db: RepositoryQueryInput, codes: readonly string[]) =>
    resolveAllPresent(db, entity, codes),
});

/** Resolves the requested code batch and keys results by canonical code. */
export async function resolveShortcodes(
  db: RepositoryQueryInput,
  codes: readonly string[],
): Promise<Map<string, EntityRef>> {
  const byEntity = new Map<ShortcodeEntity, string[]>();
  for (const code of codes) {
    const parsed = parseShortcode(code);
    if (!parsed) continue;
    const bucket = byEntity.get(parsed.type);
    if (bucket) bucket.push(parsed.shortcode);
    else byEntity.set(parsed.type, [parsed.shortcode]);
  }

  if (byEntity.size === 0) return new Map();
  const rows = await unwrapDb(db).execute<{
    entity: ShortcodeEntity;
    id: string;
    shortcode: string;
  }>(
    sql.join(
      [...byEntity].map(([entity, codes]) => {
        const table: ShortcodeTable = SHORTCODE_TABLE[entity];
        return sql`SELECT ${entity}::text AS entity, ${table.id} AS id, ${table.shortcode} AS shortcode
      FROM ${table} WHERE ${inArray(table.shortcode, codes)}`;
      }),
      sql` UNION ALL `,
    ),
  );
  return new Map(
    rows.rows.map((row) => [row.shortcode, parseEntityRef(row.entity, row.id)]),
  );
}

/** Reverse lookup, keyed by `entityRefKey` to prevent cross-entity collisions. */
export async function lookupShortcodes(
  db: RepositoryQueryInput,
  refs: readonly EntityRef[],
): Promise<Map<string, string>> {
  const byEntity = new Map<ShortcodeEntity, Set<string>>();
  for (const ref of refs) {
    const bucket = byEntity.get(ref.entity);
    if (bucket) bucket.add(ref.id);
    else byEntity.set(ref.entity, new Set([ref.id]));
  }

  const codes = new Map<string, string>();
  await Promise.all(
    [...byEntity].map(async ([entity, ids]) => {
      const table: ShortcodeTable = SHORTCODE_TABLE[entity];
      // Soft-deleted rows are included on purpose: a payload can legitimately
      // reference a row that was deleted after it was assembled, and rendering
      // its (tombstoned) code beats rendering a raw uuid.
      const rows = await unwrapDb(db)
        .select({ id: table.id, shortcode: table.shortcode })
        .from(table)
        .where(inArray(table.id, [...ids]));
      for (const row of rows) {
        const id = parseEntityId(entity, row.id);
        codes.set(
          entityRefKey(entity, id),
          parseShortcodeFor(entity, row.shortcode),
        );
      }
    }),
  );
  return codes;
}

/** Batched UUID-to-label lookup; rows without a label are omitted. */
export async function lookupEntityLabels(
  db: RepositoryQueryInput,
  refs: readonly EntityRef[],
): Promise<Map<string, string>> {
  const byEntity = new Map<ShortcodeEntity, Set<string>>();
  for (const ref of refs) {
    const bucket = byEntity.get(ref.entity);
    if (bucket) bucket.add(ref.id);
    else byEntity.set(ref.entity, new Set([ref.id]));
  }

  if (byEntity.size === 0) return new Map();
  const branches = await Promise.all(
    [...byEntity].map(async ([entity, ids]) => {
      const nameColumn = await (await repositoryReadBinding(entity)).title();
      if (!nameColumn) throw new Error(`No repository title for ${entity}`);
      const table: ShortcodeTable = SHORTCODE_TABLE[entity];
      // Include tombstones so old audit entries retain their labels.
      return sql`SELECT ${entity}::text AS entity, ${table.id} AS id, (${nameColumn})::text AS name
        FROM ${table} WHERE ${inArray(table.id, [...ids])}`;
    }),
  );
  const rows = await unwrapDb(db).execute<{
    entity: ShortcodeEntity;
    id: string;
    name: string | null;
  }>(sql.join(branches, sql` UNION ALL `));
  return new Map(
    rows.rows.flatMap((row) => {
      const name = nameSchema.safeParse(row.name);
      return name.success
        ? [
            [
              entityRefKey(row.entity, parseEntityId(row.entity, row.id)),
              name.data,
            ] as const,
          ]
        : [];
    }),
  );
}

export type ReferenceLookupValue<E extends ShortcodeEntity = ShortcodeEntity> =
  {
    id: ShortcodeFor<E>;
    name: string | null;
    emoji: string | null;
  };

export type ReferenceLookupBucket<E extends ShortcodeEntity = ShortcodeEntity> =
  {
    target: E;
    includeDeleted: boolean;
    ids: string[];
    needsName: boolean;
    needsEmoji: boolean;
    map: Map<string, ReferenceLookupValue<E>>;
  };

/**
 * Resolve every demanded FK lookup bucket in one UNION ALL round trip,
 * skipping target title/emoji expressions when only shortcodes are projected.
 */
export async function lookupReferenceBuckets<E extends ShortcodeEntity>(
  db: RepositoryQueryInput,
  buckets: readonly ReferenceLookupBucket<E>[],
): Promise<void> {
  const active = buckets.filter((bucket) => bucket.ids.length > 0);
  if (active.length === 0) return;
  const branches = await Promise.all(
    active.map(async (bucket, index) => {
      const table: ShortcodeTable = SHORTCODE_TABLE[bucket.target];
      let nameExpr = sql`NULL::jsonb`;
      if (bucket.needsName) {
        const title = await (
          await repositoryReadBinding(bucket.target)
        ).title();
        if (!title) throw new Error(`No repository title for ${bucket.target}`);
        nameExpr = sql`to_jsonb(${title})`;
      }
      const emojiColumn = bucket.needsEmoji
        ? getTableColumns(table).emoji
        : undefined;
      const emojiExpr = emojiColumn
        ? sql`(${emojiColumn})::text`
        : sql`NULL::text`;
      const where = and(
        inArray(table.id, bucket.ids),
        bucket.includeDeleted ? undefined : notDeleted(table),
      );
      return sql`SELECT ${index}::int AS bucket, ${table.id}::text AS id, ${table.shortcode}::text AS shortcode, ${nameExpr} AS name, ${emojiExpr} AS emoji FROM ${table} WHERE ${where}`;
    }),
  );
  const result = await unwrapDb(db).execute<{
    bucket: number | string;
    id: string;
    shortcode: string;
    name: unknown;
    emoji: unknown;
  }>(sql.join(branches, sql` UNION ALL `));
  for (const row of result.rows) {
    const bucket = active[Number(row.bucket)];
    if (!bucket) continue;
    const name = nameSchema.safeParse(row.name);
    bucket.map.set(String(row.id), {
      id: parseShortcodeFor(bucket.target, String(row.shortcode)),
      name: name.success ? name.data : null,
      emoji: emojiSchema.parse(row.emoji ?? null),
    });
  }
}

/**
 * FK display pairs — `{id: shortcode, name}` keyed by uuid — in one query for
 * a page of rows. By default a soft-deleted target is absent, so its field
 * reads null exactly like a per-row `findFirst(notDeleted)`; `includeDeleted`
 * is for a required FK whose target may be tombstoned after the fact.
 */
export async function lookupEntityReferences<E extends ShortcodeEntity>(
  db: RepositoryQueryInput,
  entity: E,
  ids: readonly (string | null | undefined)[],
  opts: { includeDeleted?: boolean } = {},
): Promise<
  Map<
    string,
    { id: ShortcodeFor<E>; name: string | null; emoji?: string | null }
  >
> {
  const wanted = uniq(ids.filter((id): id is string => typeof id === "string"));
  const result = new Map<string, ReferenceLookupValue<E>>();
  await lookupReferenceBuckets<E>(db, [
    {
      target: entity,
      ids: wanted,
      includeDeleted: opts.includeDeleted ?? false,
      needsName: true,
      needsEmoji: true,
      map: result,
    },
  ]);
  return result;
}

interface ResolvedRow<E extends ShortcodeEntity> {
  entity: E;
  id: EntityId<E>;
  shortcode: ShortcodeFor<E>;
}

async function resolveParsed<E extends ShortcodeEntity>(
  db: RepositoryQueryInput,
  entity: E,
  codes: readonly string[],
): Promise<ResolvedRow<E>[]> {
  if (codes.length === 0) return [];
  const table: ShortcodeTable = SHORTCODE_TABLE[entity];
  // No `notDeleted` filter: resolution answers "what does this code name",
  // which stays true after a soft delete. Callers that need a LIVE row (every
  // detail route) get their 404 from the subsequent `getByID`, which does
  // filter — and that split is deliberate, so scanning the label on a bin you
  // deleted says "this location was deleted" rather than "no such code".
  const rows = await unwrapDb(db)
    .select({ id: table.id, shortcode: table.shortcode })
    .from(table)
    .where(inArray(table.shortcode, [...codes]));
  return rows.map((row) => ({
    entity,
    id: parseEntityId(entity, row.id),
    shortcode: parseShortcodeFor(entity, row.shortcode),
  }));
}
