/**
 * The declared `capabilities.resolve`: names → live rows, one implementation
 * for every resolvable entity. One exact pass matches every requested name
 * case-insensitively against the declared stored columns (`text-array`
 * columns by element); misses get one batched lexical pass (contains, token
 * OR, trigram) when the entity declares `candidates`, and — only when the caller asks and the declaration
 * allows it — a race-safe find-or-create.
 *
 * Kept free of kernel/service imports: repositories call `resolveNames`
 * directly (inside their own transactions), and the kernel's `resolve`
 * action wraps it in the kernel-owned write transaction.
 */
import type { ActorContext } from "@cubby/schemas/context";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { isAuditableEntity } from "@cubby/schemas/entity-manifest";
import { type EntityId, parseEntityId } from "@cubby/schemas/identifiers";
import {
  fuzzyExcludedEntityKinds,
  searchableEntitySchema,
} from "@cubby/schemas/search";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import {
  and,
  getTableColumns,
  getTableName,
  inArray,
  type InferInsertModel,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import { findPgError } from "~/server/errors/db-errors";
import { generatedEntityResolveCapabilities } from "~/server/generated/entity-kernel-entities.gen";
import {
  logAuditEntries,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import {
  anyTokenNameTsQuerySql,
  anyTokenNoteTsQuerySql,
  buildAnyPrefixTsQuery,
  buildAnyTokenTagSpec,
  fuzzyEntityKindSql,
  searchDocumentNotesSimpleVectorSql,
  searchDocumentVectorSql,
} from "~/server/generic/search/repo/search-lexical";
import {
  SHORTCODE_TABLE,
  type ShortcodeTable,
  type ShortcodeTableFor,
} from "~/server/generic/shortcode/repo/shortcode-tables";
import {
  findOrCreateWithShortcode,
  insertManyWithShortcode,
} from "~/server/generic/shortcode/repo/shortcode-utils";
import {
  nameMatchesAnySql,
  textArrayMatchesAnySql,
  textArraySomeSql,
} from "~/server/lib/name-alias-match";

export type ResolvableEntity = keyof typeof generatedEntityResolveCapabilities;

type Db = Database | DrizzleTransaction;

export interface ResolveRequest<E extends ResolvableEntity> {
  name: string;
  /** Extra stored-column equality a match must satisfy (a plant's crop). */
  where?: Readonly<Record<string, string>>;
  /** Insert values beyond the name, read only when this name is created. */
  values?: () => Promise<Partial<InferInsertModel<ShortcodeTableFor<E>>>>;
}

interface ResolvedRow<E extends ResolvableEntity> {
  id: EntityId<E>;
  shortcode: string;
  name: string;
  /** The row's stored match values in declared order (its name, aliases). */
  matchValues: string[];
  created: boolean;
}

export interface ResolvedName<E extends ResolvableEntity> {
  /** The request's name, trimmed. */
  name: string;
  row: ResolvedRow<E> | null;
  /** Further exact matches (ambiguity) or, for a miss, contains-matches. */
  candidates: Array<{ id: EntityId<E>; shortcode: string; name: string }>;
}

type ResolveOptions =
  | { create: false }
  /** `actor` records each created row's audit entry. */
  | { create: true; actor: ActorContext };

const matchRowSchema = z.object({
  id: z.string(),
  shortcode: z.string(),
  name: z.string(),
  values: z.array(
    z.union([z.string(), z.array(z.string().nullable())]).nullable(),
  ),
  scope: z.record(z.string(), z.string().nullable()),
});
const candidateRowSchema = z.object({
  key: z.string(),
  id: z.string(),
  shortcode: z.string(),
  name: z.string(),
});
const probeRowSchema = z.object({
  key: z.string(),
  complete: z.boolean(),
  id: z.string().nullable(),
  shortcode: z.string().nullable(),
  name: z.string().nullable(),
});
type MatchRow = z.infer<typeof matchRowSchema> & { matchValues: string[] };

/** One stored column of the entity, and whether it is a `text[]` column. */
interface StoredColumn {
  key: string;
  column: PgColumn;
  array: boolean;
}

/** The entity's resolve columns, resolved once per call. */
const resolvePlan = (entity: ResolvableEntity) => {
  const capability: {
    readonly match: readonly string[];
    readonly createMissing: boolean;
    readonly candidates?: number;
    readonly scope: readonly string[];
  } = generatedEntityResolveCapabilities[entity];
  const table: ShortcodeTable = SHORTCODE_TABLE[entity];
  const columns = getTableColumns(table);
  const column = (key: string): StoredColumn => {
    const stored = entityFieldModels[entity].storage.find(
      (entry) => entry.key === key,
    );
    const found = columns[key];
    if (!found || !stored)
      throw new Error(`${entity}.${key} is not a stored resolve column`);
    return { key, column: found, array: stored.kind === "text-array" };
  };
  const match = capability.match.map(column);
  const [name] = match;
  const createdAt = columns.createdAt;
  if (!name || !createdAt)
    throw new Error(`${entity} declares no resolvable name column`);
  return {
    entity,
    capability,
    table,
    column,
    match,
    name,
    createdAt,
    scope: [...capability.scope].map((key) => column(key).column),
  };
};
type ResolvePlan = ReturnType<typeof resolvePlan>;

const keyOf = (
  normalizedName: string,
  where: Readonly<Record<string, string>> = {},
) =>
  `${normalizedName}\u0000${JSON.stringify(
    Object.entries(where).sort(([a], [b]) => a.localeCompare(b)),
  )}`;

const exactPredicate = (plan: ResolvePlan, lowered: readonly string[]) =>
  or(
    ...plan.match.map(({ column, array }) =>
      array
        ? textArrayMatchesAnySql(column, lowered)
        : nameMatchesAnySql(column, lowered),
    ),
  );

const liveInScope = (plan: ResolvePlan): SQL[] => [
  notDeleted(plan.table),
  ...plan.scope.map((column) => isNull(column)),
];

/** Live in-scope rows matching `where`, oldest first, with match values. */
const selectMatches = async (
  db: Db,
  plan: ResolvePlan,
  where: SQL | undefined,
  scopeKeys: readonly string[],
): Promise<MatchRow[]> => {
  const rows = await unwrapDb(db)
    .select({
      id: plan.table.id,
      shortcode: plan.table.shortcode,
      name: plan.name.column,
      values: sql`jsonb_build_array(${sql.join(
        plan.match.map(({ column }) => sql`${column}`),
        sql`, `,
      )})`,
      scope: sql`jsonb_build_object(${sql.join(
        scopeKeys.map(
          (key) => sql`${key}::text, ${plan.column(key).column}::text`,
        ),
        sql`, `,
      )})`,
    })
    .from(plan.table)
    .where(and(...liveInScope(plan), where))
    // The oldest row wins among several exact matches.
    .orderBy(plan.createdAt, plan.table.shortcode);
  return rows.map((raw) => {
    const row = matchRowSchema.parse(raw);
    return {
      ...row,
      matchValues: row.values.flat().flatMap((value) => (value ? [value] : [])),
    };
  });
};

const resolvedRow = <E extends ResolvableEntity>(
  entity: E,
  row: MatchRow,
  created: boolean,
): ResolvedRow<E> => ({
  id: parseEntityId(entity, row.id),
  shortcode: row.shortcode,
  name: row.name,
  matchValues: row.matchValues,
  created,
});

/** Find-or-create one miss, race-safe on the entity's unique name index. */
const createMiss = async <E extends ResolvableEntity>(
  db: Db,
  plan: ResolvePlan & { entity: E },
  miss: ResolveRequest<E>,
  actor: ActorContext,
): Promise<ResolvedRow<E>> => {
  const where = and(
    ...liveInScope(plan),
    exactPredicate(plan, [miss.name.toLowerCase()]),
    ...Object.entries(miss.where ?? {}).map(
      ([key, value]) => sql`${plan.column(key).column} = ${value}`,
    ),
  );
  const { row, created } = await findOrCreateWithShortcode(db, plan.entity, {
    where,
    values: async () =>
      // SAFETY: the name plus empty declared `text[]` match columns are the
      // entity's required inserts beyond the minted shortcode; the compiler
      // checks the match columns are the entity's own stored text columns,
      // and `values` is typed by the same entity's insert model.
      ({
        ...Object.fromEntries(
          plan.match.map(({ key, array }) => [key, array ? [] : miss.name]),
        ),
        ...(await miss.values?.()),
      }) as never,
  });
  const id = z.object({ id: z.string() }).parse(row).id;
  if (created && isAuditableEntity(plan.entity))
    await logAuditEntry(db, actor, {
      entityKind: plan.entity,
      entityId: id,
      action: "create",
    });
  const [stored] = await selectMatches(
    db,
    plan,
    sql`${plan.table.id} = ${id}`,
    [],
  );
  if (!stored) throw new Error(`${plan.entity} ${id} vanished after create`);
  return resolvedRow(plan.entity, stored, created);
};

/**
 * Create several misses with one insert, one audit insert and one read-back.
 * Scoped misses and misses with lazy insert values use find-or-create in
 * request order. A previous create may satisfy a later lookup, in which case
 * the later callback must never run.
 */
const createMisses = async <E extends ResolvableEntity>(
  db: Db,
  plan: ResolvePlan & { entity: E },
  misses: readonly ResolveRequest<E>[],
  actor: ActorContext,
): Promise<ResolvedRow<E>[]> => {
  const oneAtATime = async () => {
    const rows: ResolvedRow<E>[] = [];
    for (const miss of misses)
      rows.push(await createMiss(db, plan, miss, actor));
    return rows;
  };
  if (
    misses.length < 2 ||
    misses.some((miss) => miss.values || Object.keys(miss.where ?? {}).length)
  )
    return oneAtATime();
  const values = misses.map((miss) =>
    Object.fromEntries(
      plan.match.map(({ key, array }) => [key, array ? [] : miss.name]),
    ),
  );
  let created;
  try {
    created = await insertManyWithShortcode(
      db,
      plan.entity,
      // SAFETY: as in `createMiss`, the name plus empty declared `text[]`
      // match columns are the entity's required inserts beyond the minted
      // shortcode. Entities needing extra values use createMiss above.
      values as never,
    );
  } catch (error) {
    if (findPgError(error)?.code !== "23505") throw error;
    return oneAtATime();
  }
  const ids = created.map((row) => z.object({ id: z.string() }).parse(row).id);
  if (isAuditableEntity(plan.entity))
    await logAuditEntries(
      db,
      actor,
      ids.map((id) => ({
        entityKind: plan.entity,
        entityId: id,
        action: "create" as const,
      })),
    );
  const rows = new Map(
    (await selectMatches(db, plan, inArray(plan.table.id, ids), [])).map(
      (row) => [row.id, row],
    ),
  );
  return ids.map((id) => {
    const row = rows.get(id);
    if (!row) throw new Error(`${plan.entity} ${id} vanished after create`);
    return resolvedRow(plan.entity, row, true);
  });
};

/**
 * One batched candidate pass for every miss — not a round trip per name.
 * Best tier first: the stored name/aliases contain the request, the request
 * contains the stored name ("Organic Example Fruit" finds "Example Fruit"),
 * any request token prefixes the row's search vector (ranked by how many),
 * then a trigram-similar title. The search-document arms are additive: a row
 * not yet indexed still matches through the stored columns.
 *
 * Strategy (exact-result, bounded I/O):
 * 1. Scan the entity table once into a narrow pool, shortlist each key's
 *    stored matches (tiers 0-1, keeping all ties at rank <= limit) plus the
 *    top `probeK` remaining rows by `similarity(name, key)`, and fetch
 *    `SearchDocument` only for those shortlisted ids. Because ranking orders
 *    by `(tier, similarity(name, key))` first, any key that already has
 *    `limit` tier 0-2 hits strictly above the probe's `cutoff_sim` (or no
 *    unprobed rows) is mathematically complete without scanning
 *    `SearchDocument` indexes or detoasting non-candidate vectors.
 * 2. Only incomplete keys (typically rare/unmatched names, punctuation-only
 *    queries, or body-only matches with zero name similarity) fall back to
 *    per-key GIN token search (tiers 0-2, pruned to `rank <= limit` before
 *    fetching search documents) and — only for keys still under `limit` with
 *    `char_length >= 3` — trigram search (tier 3).
 */
const candidatesFor = async <E extends ResolvableEntity>(
  db: Db,
  plan: ResolvePlan & { entity: E },
  limit: number,
  lowered: readonly string[],
): Promise<Map<string, ResolvedName<E>["candidates"]>> => {
  // A resolvable entity that declares `candidates` must be indexed for search.
  const entityKind = searchableEntitySchema.parse(plan.entity);
  const column = (alias: string, col: PgColumn) =>
    sql.raw(`${alias}.${JSON.stringify(col.name)}`);
  const nameCol = (alias: string) => column(alias, plan.name.column);
  const matchProjection = sql.join(
    plan.match.map(({ column: match }) => column("t", match)),
    sql`, `,
  );
  const containsOn = (alias: string) =>
    or(
      ...plan.match.map(({ column: match, array }) =>
        array
          ? sql`(COALESCE(cardinality(${column(alias, match)}), 0) > 0 AND ${textArraySomeSql(
              column(alias, match),
              (value) => sql`${value} ILIKE m.pattern`,
            )})`
          : sql`${column(alias, match)} ILIKE m.pattern`,
      ),
    );
  const containedOn = (alias: string) =>
    sql`(${sql.raw(alias)}."_resolve_name_len" >= 3 AND strpos(m.key, ${sql.raw(alias)}."_resolve_lower_name") > 0)`;
  const scopedOn = (alias: string) =>
    sql.join(
      plan.scope.map((scope) => sql` AND ${column(alias, scope)} IS NULL`),
      sql``,
    );
  const table = sql.identifier(getTableName(plan.table));
  const poolCte = sql`
    SELECT
      t."id" AS id,
      t."shortcode" AS shortcode,
      ${matchProjection},
      lower(${nameCol("t")}) AS "_resolve_lower_name",
      char_length(${nameCol("t")}) AS "_resolve_name_len"
    FROM ${table} t
    WHERE ${notDeleted("t")}${scopedOn("t")}`;
  const probeK = Math.max(32, limit * 8);

  const byKey = new Map<string, ResolvedName<E>["candidates"]>();
  const appendRow = (row: {
    key: string;
    id: string;
    shortcode: string;
    name: string;
  }) => {
    const list = byKey.get(row.key);
    const entry = {
      id: parseEntityId(plan.entity, row.id),
      shortcode: row.shortcode,
      name: row.name,
    };
    if (list) list.push(entry);
    else byKey.set(row.key, [entry]);
  };

  const searchDocsCte = (source: "shortlist" | "surviving") => sql`
    unique_ids AS MATERIALIZED (
      SELECT DISTINCT id FROM ${sql.raw(source)}
    ),
    docs AS MATERIALIZED (
      SELECT
        u.id,
        ${searchDocumentVectorSql("sd")} AS search_vector,
        sd."normalizedText" AS normalized_text
      FROM unique_ids u
      JOIN LATERAL (
        SELECT
          sd.title,
          sd.subtitle,
          sd.aliases,
          sd.keywords,
          sd.body,
          sd."imageText",
          sd."normalizedText"
        FROM "SearchDocument" sd
        WHERE sd."entityKind" = ${entityKind}
          AND sd."entityId" = u.id
          AND ${notDeleted("sd")}
        LIMIT 1
      ) sd ON true
    )`;

  // Pass 1: single scan of the entity table + targeted SearchDocument lookups.
  // Binds all request rows in one JSONB parameter so 200-name batches stay O(1)
  // in bind parameters regardless of token count.
  const pass1Reqs = lowered.map((key) => ({
    key,
    pattern: ilikeContains(key),
    any_prefix_tsq: buildAnyPrefixTsQuery(key),
  }));
  const probeResult = await unwrapDb(db).execute(
    sql`
    WITH reqs AS MATERIALIZED (
      SELECT
        r.key,
        to_tsquery('simple', NULLIF(r.any_prefix_tsq, '')) AS simple_tsq,
        r.pattern
      FROM jsonb_to_recordset(${JSON.stringify(pass1Reqs)}::jsonb) AS r(
        key text,
        pattern text,
        any_prefix_tsq text
      )
    ),
    pool AS MATERIALIZED (${poolCte}),
    shortlist AS MATERIALIZED (
      SELECT
        m.key,
        m.simple_tsq,
        s.id,
        s.shortcode,
        s.name,
        s.stored_tier,
        s.name_sim,
        s.cutoff_sim,
        s.rest_overflow
      FROM reqs m
      CROSS JOIN LATERAL (
        WITH stored AS MATERIALIZED (
          SELECT
            p.id,
            p.shortcode,
            ${nameCol("p")} AS name,
            CASE WHEN ${containsOn("p")} THEN 0 ELSE 1 END AS stored_tier,
            similarity(${nameCol("p")}, m.key) AS name_sim
          FROM pool p
          WHERE ${containsOn("p")} OR ${containedOn("p")}
        ),
        stored_ranked AS (
          SELECT
            id, shortcode, name, stored_tier, name_sim,
            rank() OVER (ORDER BY stored_tier ASC, name_sim DESC) AS rk
          FROM stored
        ),
        stored_meta AS (
          SELECT count(*) AS cnt FROM stored
        ),
        rest_top AS MATERIALIZED (
          SELECT
            p.id,
            p.shortcode,
            ${nameCol("p")} AS name,
            similarity(${nameCol("p")}, m.key) AS name_sim
          FROM pool p
          WHERE (SELECT cnt FROM stored_meta) < ${limit}
            AND NOT EXISTS (SELECT 1 FROM stored st WHERE st.id = p.id)
          ORDER BY similarity(${nameCol("p")}, m.key) DESC, p.id ASC
          LIMIT ${probeK + 1}
        ),
        rest_numbered AS (
          SELECT
            id, shortcode, name, name_sim,
            row_number() OVER (ORDER BY name_sim DESC, id ASC) AS rn,
            count(*) OVER () AS fetched,
            min(name_sim) OVER () AS min_sim
          FROM rest_top
        )
        SELECT
          sr.id, sr.shortcode, sr.name, sr.stored_tier, sr.name_sim,
          NULL::real AS cutoff_sim,
          false AS rest_overflow
        FROM stored_ranked sr
        WHERE sr.rk <= ${limit}
        UNION ALL
        SELECT
          rn.id, rn.shortcode, rn.name, 2 AS stored_tier, rn.name_sim,
          rn.min_sim AS cutoff_sim,
          (rn.fetched > ${probeK}) AS rest_overflow
        FROM rest_numbered rn
        WHERE rn.rn <= ${probeK}
      ) s
    ),
    ${searchDocsCte("shortlist")},
    evaluated AS MATERIALIZED (
      SELECT
        s.key,
        s.id,
        s.shortcode,
        s.name,
        s.stored_tier,
        s.name_sim,
        s.cutoff_sim,
        s.rest_overflow,
        CASE
          WHEN s.stored_tier < 2 THEN s.stored_tier
          WHEN d.search_vector @@ s.simple_tsq THEN 2
          WHEN char_length(s.key) >= 3 AND d.normalized_text % s.key THEN 3
          ELSE NULL
        END AS final_tier,
        COALESCE(ts_rank_cd(d.search_vector, s.simple_tsq), 0) AS ts_rank,
        COALESCE(similarity(d.normalized_text, s.key), 0) AS norm_sim
      FROM shortlist s
      LEFT JOIN docs d ON d.id = s.id
    ),
    status AS (
      SELECT
        r.key,
        (
          COALESCE(st.stored_cnt, 0) >= ${limit}
          OR NOT COALESCE(st.rest_overflow, false)
          OR COALESCE(st.proven_cnt, 0) >= ${limit}
        ) AS complete
      FROM reqs r
      LEFT JOIN (
        SELECT
          key,
          count(*) FILTER (WHERE stored_tier < 2) AS stored_cnt,
          bool_or(rest_overflow) AS rest_overflow,
          count(*) FILTER (
            WHERE final_tier <= 2
              AND (stored_tier < 2 OR name_sim > cutoff_sim)
          ) AS proven_cnt
        FROM evaluated
        GROUP BY key
      ) st ON st.key = r.key
    )
    SELECT
      st.key AS key,
      st.complete AS complete,
      e.id AS id,
      e.shortcode AS shortcode,
      e.name AS name
    FROM status st
    LEFT JOIN LATERAL (
      SELECT sub.id, sub.shortcode, sub.name, row_number() OVER () AS rn
      FROM (
        SELECT ev.id, ev.shortcode, ev.name
        FROM evaluated ev
        WHERE ev.key = st.key AND ev.final_tier IS NOT NULL
        ORDER BY
          ev.final_tier ASC,
          ev.name_sim DESC,
          ev.ts_rank DESC,
          ev.norm_sim DESC,
          ev.name ASC,
          ev.shortcode ASC,
          ev.id ASC
        LIMIT ${limit}
      ) sub
    ) e ON st.complete
    ORDER BY st.key, e.rn NULLS LAST
  `,
    "objects",
  );

  const incompleteSet = new Set<string>();
  for (const row of z.array(probeRowSchema).parse(probeResult)) {
    if (!row.complete) {
      incompleteSet.add(row.key);
      continue;
    }
    if (row.id !== null && row.shortcode !== null && row.name !== null)
      appendRow({
        key: row.key,
        id: row.id,
        shortcode: row.shortcode,
        name: row.name,
      });
  }
  const incomplete = lowered.filter((key) => incompleteSet.has(key));
  if (incomplete.length === 0) return byKey;

  // Pass 2a: Tiers 0-2 for incomplete keys. Request inputs bind as one JSONB
  // recordset (`O(1)` bind parameters), lateral joins scan kind-scoped
  // `nameTags`/`noteTags` GIN indexes (plus simple-text notes only for
  // stopword prefixes), and each candidate is verified against
  // `searchDocumentVectorSql` before ranking so >12-char prefixes and stem
  // expansions never leak false positives.
  const pass2Reqs = incomplete.map((key) => {
    const spec = buildAnyTokenTagSpec(key);
    return {
      key,
      pattern: ilikeContains(key),
      any_prefix_tsq: spec?.anyPrefixTsQuery ?? "",
      stopword_tsq: spec?.stopwordTsQuery ?? null,
      words: spec?.words ?? [],
      name_prefixes: spec?.namePrefixes ?? [],
      note_words: spec?.noteWords ?? [],
      stem_candidates: spec?.stemCandidates ?? [],
    };
  });
  const hasStopwordPrefix = pass2Reqs.some((req) => req.stopword_tsq !== null);

  const fallback012Result = await unwrapDb(db).execute(
    sql`
    WITH reqs AS MATERIALIZED (
      SELECT
        r.key,
        r.pattern,
        to_tsquery('simple', NULLIF(r.any_prefix_tsq, '')) AS simple_tsq,
        to_tsquery('simple', NULLIF(r.stopword_tsq, '')) AS stopword_tsq,
        CASE
          WHEN cardinality(r.words) > 0
          THEN ${anyTokenNameTsQuerySql(entityKind, {
            words: sql`r.words`,
            namePrefixes: sql`r.name_prefixes`,
            stemCandidates: sql`r.stem_candidates`,
          })}
          ELSE NULL::tsquery
        END AS name_tsq,
        CASE
          WHEN cardinality(r.note_words) > 0
          THEN ${anyTokenNoteTsQuerySql(entityKind, {
            noteWords: sql`r.note_words`,
            stemCandidates: sql`r.stem_candidates`,
          })}
          ELSE NULL::tsquery
        END AS note_tsq
      FROM jsonb_to_recordset(${JSON.stringify(pass2Reqs)}::jsonb) AS r(
        key text,
        pattern text,
        any_prefix_tsq text,
        stopword_tsq text,
        words text[],
        name_prefixes text[],
        note_words text[],
        stem_candidates text[]
      )
    ),
    pool AS MATERIALIZED (${poolCte}),
    tier01 AS (
      SELECT
        m.key,
        p.id AS id,
        CASE WHEN ${containsOn("p")} THEN 0 ELSE 1 END AS tier
      FROM reqs m
      JOIN pool p ON ${containsOn("p")} OR ${containedOn("p")}
    ),
    tier2 AS (
      SELECT r.key, ts."entityId" AS id
      FROM reqs r
      CROSS JOIN LATERAL (
        SELECT ts."entityId"
        FROM "SearchDocument" ts
        WHERE ts."entityKind" = ${entityKind}
          AND ${notDeleted("ts")}
          AND ts."nameTags" @@ r.name_tsq
          AND ${searchDocumentVectorSql("ts")} @@ r.simple_tsq
      ) ts
      WHERE r.name_tsq IS NOT NULL
      UNION
      SELECT r.key, ts."entityId" AS id
      FROM reqs r
      CROSS JOIN LATERAL (
        SELECT ts."entityId"
        FROM "SearchDocument" ts
        WHERE ts."entityKind" = ${entityKind}
          AND ${notDeleted("ts")}
          AND ts."noteTags" @@ r.note_tsq
          AND ${searchDocumentVectorSql("ts")} @@ r.simple_tsq
      ) ts
      WHERE r.note_tsq IS NOT NULL${
        hasStopwordPrefix
          ? sql`
      UNION
      SELECT r.key, ts."entityId" AS id
      FROM reqs r
      CROSS JOIN LATERAL (
        SELECT ts."entityId"
        FROM "SearchDocument" ts
        WHERE ts."entityKind" = ${entityKind}
          AND ${notDeleted("ts")}
          AND ${searchDocumentNotesSimpleVectorSql("ts")} @@ r.stopword_tsq
          AND ${searchDocumentVectorSql("ts")} @@ r.simple_tsq
      ) ts
      WHERE r.stopword_tsq IS NOT NULL`
          : sql``
      }
    ),
    combined AS (
      SELECT key, id, min(tier) AS tier
      FROM (
        SELECT key, id, tier FROM tier01
        UNION ALL
        SELECT key, id, 2 AS tier FROM tier2
      ) raw_hits
      GROUP BY key, id
    ),
    ranked AS MATERIALIZED (
      SELECT
        c.key,
        p.id AS id,
        p.shortcode AS shortcode,
        ${nameCol("p")} AS name,
        c.tier,
        similarity(${nameCol("p")}, c.key) AS name_sim,
        rank() OVER (
          PARTITION BY c.key
          ORDER BY c.tier ASC, similarity(${nameCol("p")}, c.key) DESC
        ) AS rk
      FROM combined c
      JOIN pool p ON p.id = c.id
    ),
    surviving AS MATERIALIZED (
      SELECT key, id, shortcode, name, tier, name_sim
      FROM ranked
      WHERE rk <= ${limit}
    ),
    ${searchDocsCte("surviving")},
    ordered AS (
      SELECT
        s.key,
        s.id,
        s.shortcode,
        s.name,
        row_number() OVER (
          PARTITION BY s.key
          ORDER BY
            s.tier ASC,
            s.name_sim DESC,
            COALESCE(ts_rank_cd(d.search_vector, r.simple_tsq), 0) DESC,
            COALESCE(similarity(d.normalized_text, s.key), 0) DESC,
            s.name ASC,
            s.shortcode ASC,
            s.id ASC
        ) AS rn
      FROM surviving s
      JOIN reqs r ON r.key = s.key
      LEFT JOIN docs d ON d.id = s.id
    )
    SELECT key, id, shortcode, name
    FROM ordered
    WHERE rn <= ${limit}
    ORDER BY key, rn
  `,
    "objects",
  );

  for (const row of z.array(candidateRowSchema).parse(fallback012Result))
    appendRow(row);

  // Pass 2b: Tier 3 (`normalizedText % key`) only for incomplete keys that
  // still have fewer than `limit` hits and at least 3 characters. Because
  // every tier 0-2 hit sorts strictly ahead of tier 3 (and tier 3 rows have
  // `ts_rank_cd = 0` since `search_vector @@ simple_tsq` is false), we fetch
  // the top `limit` trigram matches per key and append the first non-duplicate
  // ones until `limit` is filled.
  const trigramKeys = incomplete.filter(
    (key) =>
      (byKey.get(key)?.length ?? 0) < limit && Array.from(key).length >= 3,
  );
  if (trigramKeys.length === 0) return byKey;

  const canUseGist = !(fuzzyExcludedEntityKinds as readonly string[]).includes(
    entityKind,
  );
  const tier3HitsCte =
    canUseGist && trigramKeys.length <= 2
      ? sql`hits AS MATERIALIZED (
          ${sql.join(
            trigramKeys.map(
              (key) => sql`
                SELECT
                  ${key}::text AS key,
                  tg."entityId" AS id,
                  tg."normalizedText" AS normalized_text
                FROM "SearchDocument" tg
                WHERE tg."entityKind" = ${entityKind}
                  AND ${fuzzyEntityKindSql(sql`tg."entityKind"`)}
                  AND ${notDeleted("tg")}
                  AND tg."normalizedText" % ${key}`,
            ),
            sql` UNION ALL `,
          )}
        )`
      : sql`entity_docs AS MATERIALIZED (
          SELECT
            sd."entityId" AS id,
            sd."normalizedText" AS normalized_text
          FROM "SearchDocument" sd
          WHERE sd."entityKind" = ${entityKind}
            AND ${notDeleted("sd")}
        ),
        hits AS MATERIALIZED (
          SELECT k.key AS key, d.id AS id, d.normalized_text AS normalized_text
          FROM unnest(${textArrayParam(trigramKeys)}) AS k(key)
          JOIN entity_docs d ON d.normalized_text % k.key
        )`;

  const tier3Result = await unwrapDb(db).execute(
    sql`
    WITH ${tier3HitsCte},
    ordered AS (
      SELECT
        h.key,
        t."id" AS id,
        t."shortcode" AS shortcode,
        ${nameCol("t")} AS name,
        row_number() OVER (
          PARTITION BY h.key
          ORDER BY
            similarity(${nameCol("t")}, h.key) DESC,
            COALESCE(similarity(h.normalized_text, h.key), 0) DESC,
            ${nameCol("t")} ASC,
            t."shortcode" ASC,
            t."id" ASC
        ) AS rn
      FROM hits h
      JOIN ${table} t
        ON t."id" = h.id
        AND ${notDeleted("t")}${scopedOn("t")}
    )
    SELECT key, id, shortcode, name
    FROM ordered
    WHERE rn <= ${limit}
    ORDER BY key, rn
  `,
    "objects",
  );

  for (const row of z.array(candidateRowSchema).parse(tier3Result)) {
    const existing = byKey.get(row.key) ?? [];
    if (existing.length >= limit) continue;
    if (existing.some((entry) => entry.id === row.id)) continue;
    appendRow(row);
  }
  return byKey;
};

/**
 * Resolve each request to a live row, in request order, skipping blank
 * names. Requests that differ only in casing or surrounding whitespace share
 * one lookup and, when created, one row.
 */
export async function resolveNames<E extends ResolvableEntity>(
  db: Db,
  entity: E,
  requests: readonly ResolveRequest<E>[],
  options: ResolveOptions,
): Promise<ResolvedName<E>[]> {
  const plan = { ...resolvePlan(entity), entity };
  const normalize =
    entity === "vendor"
      ? statementMerchantKey
      : (name: string) => name.toLowerCase();
  const unique = new Map<string, ResolveRequest<E>>();
  for (const request of requests) {
    const name = request.name.trim();
    const key = keyOf(normalize(name), request.where);
    if (name.length > 0 && !unique.has(key))
      unique.set(key, { ...request, name });
  }
  const pending = [...unique.values()];
  const scopeKeys = [
    ...new Set(pending.flatMap((r) => Object.keys(r.where ?? {}))),
  ];
  const rows =
    pending.length === 0
      ? []
      : await selectMatches(
          db,
          plan,
          entity === "vendor"
            ? undefined
            : exactPredicate(plan, [
                ...new Set(pending.map((r) => normalize(r.name))),
              ]),
          scopeKeys,
        );

  const rowsByKey = new Map<string, MatchRow[]>();
  for (const row of rows) {
    const keys = new Set<string>();
    if (entity === "vendor") {
      for (const value of row.matchValues) keys.add(normalize(value));
    } else {
      keys.add(row.name.toLowerCase());
      for (const value of row.matchValues) keys.add(value.toLowerCase());
    }
    for (const matchKey of keys) {
      const list = rowsByKey.get(matchKey);
      if (list) list.push(row);
      else rowsByKey.set(matchKey, [row]);
    }
  }

  const resolved = new Map<string, ResolvedName<E>>();
  const misses: ResolveRequest<E>[] = [];
  for (const [key, request] of unique) {
    const candidates = rowsByKey.get(normalize(request.name)) ?? [];
    const whereEntries = request.where ? Object.entries(request.where) : [];
    const matched =
      whereEntries.length === 0
        ? candidates
        : candidates.filter((row) =>
            whereEntries.every(
              ([column, value]) => row.scope[column] === value,
            ),
          );
    const [first, ...rest] = matched;
    if (first)
      resolved.set(key, {
        name: request.name,
        row: resolvedRow(entity, first, false),
        candidates: rest.map((row) => resolvedRow(entity, row, false)),
      });
    else misses.push(request);
  }

  if (options.create) {
    const created = await createMisses(db, plan, misses, options.actor);
    for (const [index, miss] of misses.entries())
      resolved.set(keyOf(normalize(miss.name), miss.where), {
        name: miss.name,
        row: created[index]!,
        candidates: [],
      });
  } else if (misses.length > 0 && plan.capability.candidates !== undefined) {
    const byKey = await candidatesFor(db, plan, plan.capability.candidates, [
      ...new Set(misses.map((miss) => miss.name.toLowerCase())),
    ]);
    for (const miss of misses)
      resolved.set(keyOf(normalize(miss.name), miss.where), {
        name: miss.name,
        row: null,
        candidates: byKey.get(miss.name.toLowerCase()) ?? [],
      });
  }

  return requests.flatMap((request) => {
    const name = request.name.trim();
    if (name.length === 0) return [];
    return [
      resolved.get(keyOf(normalize(name), request.where)) ?? {
        name,
        row: null,
        candidates: [],
      },
    ];
  });
}
