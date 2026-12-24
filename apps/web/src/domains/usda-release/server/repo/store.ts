import {
  dataTypeEnum,
  type FoodLookupParam,
  type FoodSummary,
  toFoodSummaryCompact,
} from "@cubby/schemas/usda-food";
import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { z } from "zod";

import {
  releaseManifest,
  releaseCounts,
  releaseStatus,
  type FoodSearchPage,
  type FoodSearchArgs,
  type ReleaseCounts,
  type ReleaseStatus,
  releaseShardLine,
  shardKey,
  usdaBarcodeKey,
  type ReleaseId,
  type ReleaseManifest,
} from "../../release";
import { toFtsFallbackQuery, toFtsQuery } from "./fts-query";
import {
  dataTypePredicate,
  dataTypePriorityCase,
  foodSourceTierCase,
  matchQualityBindings,
  matchQualityCase,
  sqlDirection,
  sqlOrderBy,
} from "./search-sql";
import { food as foodTable, foodAlias, releaseState } from "./sql-schema";

type SqlValue = ArrayBuffer | string | number | null;

/** The slice of Durable Object SQLite storage the store uses. */
export interface ReleaseSql {
  exec(
    query: string,
    ...bindings: SqlValue[]
  ): { toArray(): Record<string, SqlValue>[] };
  readonly databaseSize: number;
}

// A shard that fails this many times in a row fails the release, so a missing
// object or a persistent R2 error surfaces instead of loading forever.
export const MAX_SHARD_ATTEMPTS = 3;

/**
 * Maximum FTS5 candidate rows ranked per search query. Bounding candidates by
 * FTS5 BM25 rank before evaluating multi-term `CASE` tie-breaks prevents broad
 * searches over 543k foods from exhausting Worker CPU, and allows a single
 * window-function query to return both the page and bounded count without a
 * second full FTS5 scan.
 */
export const FTS_CANDIDATE_LIMIT = 500;

const stateRow = z.object({
  release: z.string(),
  state: releaseStatus.shape.state,
  manifest: z.string().nullable(),
  next_shard: z.number(),
  attempts: z.number(),
  error: z.string().nullable(),
  started_at: z.string(),
  ready_at: z.string().nullable(),
});
type StateRow = z.infer<typeof stateRow>;

const countRow = z.object({ count: z.number() });
const searchPageRow = z.object({
  summary: z.string(),
  total_count: z.number(),
});

const MAX_SQL_VARIABLES = 100;

export class ShardLoadError extends Error {}

function parseSummary(text: string): FoodSummary {
  // SAFETY: every stored summary passed `releaseShardLine` when its shard was
  // loaded into this same object; re-validating each read costs the hot path.
  return JSON.parse(text) as FoodSummary;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

export class UsdaReleaseStore {
  constructor(
    private readonly sql: ReleaseSql,
    private readonly transaction: <T>(fn: () => T) => T,
    private readonly db: Pick<
      DrizzleSqliteDODatabase,
      "select" | "insert" | "update" | "delete"
    >,
  ) {}

  private stateRow(): StateRow | null {
    const row = this.db.select().from(releaseState).get();
    return row ? stateRow.parse(row) : null;
  }

  private manifest(row: StateRow): ReleaseManifest | null {
    return row.manifest
      ? releaseManifest.parse(JSON.parse(row.manifest))
      : null;
  }

  hasStarted() {
    return this.stateRow() !== null;
  }

  /** Starts loading `manifest`'s shards from the first one. */
  begin(release: ReleaseId, manifest: ReleaseManifest) {
    if (manifest.release !== release) {
      throw new Error(
        `Manifest for ${manifest.release} found under release ${release}`,
      );
    }
    this.db
      .insert(releaseState)
      .values({
        id: 1,
        release,
        state: "loading",
        manifest: JSON.stringify(manifest),
        started_at: new Date().toISOString(),
      })
      .run();
  }

  isLoading() {
    return this.stateRow()?.state === "loading";
  }

  status(): ReleaseStatus {
    const row = this.stateRow();
    if (!row) throw new Error("USDA release load has not started");
    return {
      release: row.release,
      state: row.state,
      shardsLoaded: row.next_shard,
      shardCount: this.manifest(row)?.shardCount ?? null,
      error: row.error,
      databaseBytes: this.sql.databaseSize,
      startedAt: row.started_at,
      readyAt: row.ready_at,
    };
  }

  /**
   * Claims an attempt at the next shard and returns its R2 key, or null when
   * nothing is pending. The attempt is counted before any work, so an
   * invocation the platform kills mid-shard still uses one up; a shard whose
   * attempts are spent fails the release here.
   */
  beginShardAttempt(): string | null {
    const row = this.stateRow();
    if (row?.state !== "loading") return null;
    const key = shardKey(row.release, row.next_shard);
    if (row.attempts >= MAX_SHARD_ATTEMPTS) {
      this.db
        .update(releaseState)
        .set({
          state: "failed",
          error: `${key} did not load after ${row.attempts} attempts${row.error ? `; last error: ${row.error}` : ""}`,
        })
        .where(eq(releaseState.id, 1))
        .run();
      return null;
    }
    this.db
      .update(releaseState)
      .set({ attempts: sql`${releaseState.attempts} + 1` })
      .where(eq(releaseState.id, 1))
      .run();
    return key;
  }

  /** Returns a failed load to loading from its last committed shard. */
  resume() {
    this.db
      .update(releaseState)
      .set({ state: "loading", attempts: 0, error: null })
      .where(and(eq(releaseState.id, 1), eq(releaseState.state, "failed")))
      .run();
  }

  /**
   * Loads one shard and advances progress in a single transaction, so an
   * eviction between shards neither repeats nor skips one.
   */
  applyShard(key: string, text: string) {
    this.transaction(() => {
      const row = this.stateRow();
      if (
        row?.state !== "loading" ||
        shardKey(row.release, row.next_shard) !== key
      )
        return;
      const lines = text.split("\n");
      for (const [index, line] of lines.entries()) {
        if (!line.trim()) continue;
        let parsed;
        try {
          parsed = releaseShardLine.parse(JSON.parse(line));
        } catch (error) {
          throw new ShardLoadError(
            `${key} line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        this.insert(parsed.food, parsed.supersededFdcIds);
      }
      const manifest = this.manifest(row);
      const next = row.next_shard + 1;
      const done = manifest !== null && next >= manifest.shardCount;
      this.db
        .update(releaseState)
        .set({
          next_shard: next,
          attempts: 0,
          error: null,
          state: done ? "ready" : "loading",
          ready_at: done ? new Date().toISOString() : null,
        })
        .where(eq(releaseState.id, 1))
        .run();
    });
  }

  /**
   * Counts a failed shard attempt; returns whether the load should retry. A
   * `permanent` failure (an invalid line) fails the release at once.
   */
  recordShardFailure(failure: {
    message: string;
    permanent: boolean;
  }): boolean {
    const row = this.stateRow();
    if (!row) return false;
    const failed = failure.permanent || row.attempts >= MAX_SHARD_ATTEMPTS;
    this.db
      .update(releaseState)
      .set({ error: failure.message, state: failed ? "failed" : "loading" })
      .where(eq(releaseState.id, 1))
      .run();
    return !failed;
  }

  private insert(food: FoodSummary, superseded: number[]) {
    const branded = food.brandedFoodInfo;
    const value = {
      fdc_id: food.fdc_id,
      data_type: food.foodInfo.data_type,
      description: food.foodInfo.description,
      barcode_key: branded ? usdaBarcodeKey(branded.gtin_upc) : null,
      ndb_number: food.legacyFoodInfo?.ndb_number ?? null,
      summary: JSON.stringify(food),
    };
    this.db
      .insert(foodTable)
      .values(value)
      .onConflictDoUpdate({ target: foodTable.fdc_id, set: value })
      .run();
    // Drizzle has no FTS5 virtual-table write builder. Contentless FTS keeps
    // its existing rowid mapping and weighted rank configuration.
    this.sql.exec(
      "INSERT INTO food_search (rowid, description, brand_name, brand_owner) VALUES (?, ?, ?, ?)",
      food.fdc_id,
      food.foodInfo.description,
      branded?.brand_name ?? "",
      branded?.brand_owner ?? "",
    );
    for (const old of superseded) {
      this.db
        .insert(foodAlias)
        .values({ fdc_id: old, current_fdc_id: food.fdc_id })
        .onConflictDoUpdate({
          target: foodAlias.fdc_id,
          set: { current_fdc_id: food.fdc_id },
        })
        .run();
    }
  }

  /** Throws the raw load state unless the release is ready to serve. */
  assertReady() {
    const status = this.status();
    if (status.state === "ready") return;
    const progress = `${status.shardsLoaded}/${status.shardCount ?? "?"} shards`;
    throw new Error(
      status.state === "failed"
        ? `USDA release ${status.release} failed to load after ${progress}: ${status.error}`
        : `USDA release ${status.release} is loading: ${progress}${status.error ? ` (retrying after: ${status.error})` : ""}`,
    );
  }

  counts(): ReleaseCounts {
    this.assertReady();
    const row = this.stateRow();
    const manifest = row && this.manifest(row);
    if (!manifest) throw new Error("USDA release is ready without a manifest");
    return releaseCounts.parse(manifest);
  }

  private summariesByColumn(
    column: "fdc_id" | "barcode_key" | "ndb_number",
    values: Array<string | number>,
  ): Map<string | number, FoodSummary> {
    const out = new Map<string | number, FoodSummary>();
    for (const chunk of chunks([...new Set(values)], MAX_SQL_VARIABLES)) {
      // `fdc_id DESC` with first-wins keeps the newest record when a barcode or
      // NDB number is shared by several current foods.
      const selected = foodTable[column];
      const rows = this.db
        .select({ key: selected, summary: foodTable.summary })
        .from(foodTable)
        .where(inArray(selected, chunk))
        .orderBy(desc(foodTable.fdc_id))
        .all();
      for (const { key, summary } of rows) {
        if (key !== null && !out.has(key)) out.set(key, parseSummary(summary));
      }
    }
    return out;
  }

  private currentIds(ids: number[]): Map<number, number> {
    const out = new Map<number, number>();
    for (const chunk of chunks([...new Set(ids)], MAX_SQL_VARIABLES)) {
      const rows = this.db
        .select()
        .from(foodAlias)
        .where(inArray(foodAlias.fdc_id, chunk))
        .all();
      for (const alias of rows) out.set(alias.fdc_id, alias.current_fdc_id);
    }
    return out;
  }

  lookupBatch(lookups: FoodLookupParam[]): Array<FoodSummary | null> {
    this.assertReady();
    const fdcIds = lookups.flatMap((l) => (l.kind === "fdc" ? [l.fdc_id] : []));
    const aliases = this.currentIds(fdcIds);
    const resolvedId = (id: number) => aliases.get(id) ?? id;
    const byId = this.summariesByColumn("fdc_id", fdcIds.map(resolvedId));
    const byBarcode = this.summariesByColumn(
      "barcode_key",
      lookups.flatMap((l) => {
        const key = l.kind === "upc" ? usdaBarcodeKey(l.gtin_upc) : null;
        return key ? [key] : [];
      }),
    );
    const byNdb = this.summariesByColumn(
      "ndb_number",
      lookups.flatMap((l) => (l.kind === "ndb" ? [l.ndb_number] : [])),
    );
    return lookups.map((lookup) => {
      if (lookup.kind === "fdc")
        return byId.get(resolvedId(lookup.fdc_id)) ?? null;
      if (lookup.kind === "ndb") return byNdb.get(lookup.ndb_number) ?? null;
      const key = usdaBarcodeKey(lookup.gtin_upc);
      return (key && byBarcode.get(key)) || null;
    });
  }

  getFood(fdcId: number): FoodSummary | null {
    return this.lookupBatch([{ kind: "fdc", fdc_id: fdcId }])[0] ?? null;
  }

  search(args: FoodSearchArgs): FoodSearchPage {
    this.assertReady();
    const andQuery = toFtsQuery(args.nameFilter ?? "");
    let page = this.searchPage(args, andQuery);
    // The fallback decision is the AND *count*, not the page: an empty page
    // past the end of a non-empty result is paging, not a miss.
    if (andQuery && page.count === 0) {
      const fallback = toFtsFallbackQuery(args.nameFilter ?? "");
      if (fallback) page = this.searchPage(args, fallback);
    }
    return page;
  }

  private listPage(args: FoodSearchArgs): FoodSearchPage {
    const types = dataTypePredicate(
      "data_type",
      args.dataTypeFilter,
      args.foodsOnly,
      args.dataTypes,
    );
    for (const value of types.values) dataTypeEnum.parse(value);
    const where = types.values.length
      ? inArray(foodTable.data_type, types.values)
      : undefined;
    const column =
      args.orderBy === "fdc_id"
        ? foodTable.fdc_id
        : args.orderBy === "data_type"
          ? foodTable.data_type
          : foodTable.description;
    const order =
      args.orderBy === "relevance" || args.direction === "asc"
        ? asc(column)
        : desc(column);
    const rows = this.db
      .select({ summary: foodTable.summary })
      .from(foodTable)
      .where(where)
      .orderBy(order, asc(foodTable.fdc_id))
      .limit(args.pageSize)
      .offset(args.pageIndex * args.pageSize)
      .all();
    const total = this.db
      .select({ count: count() })
      .from(foodTable)
      .where(where)
      .get();
    return {
      data: rows.map((row) => toFoodSummaryCompact(parseSummary(row.summary))),
      count: total?.count ?? 0,
    };
  }

  private searchPage(args: FoodSearchArgs, ftsQuery: string): FoodSearchPage {
    if (!ftsQuery) return this.listPage(args);
    // MATCH, rank and the weighted FTS5 tie-break expressions are kept together
    // as raw SQL because Drizzle does not model virtual FTS tables.
    const types = dataTypePredicate(
      "f.data_type",
      args.dataTypeFilter,
      args.foodsOnly,
      args.dataTypes,
    );
    for (const value of types.values) dataTypeEnum.parse(value);

    // Bound candidates to top FTS5 BM25 hits before running multi-term CASE
    // tie-breaks or reading `f.summary` JSON blobs. When no data_type filter
    // applies, bound inside `food_search` directly before touching `food`.
    const candidateCte = types.sql
      ? `WITH candidates AS (
          SELECT f.fdc_id, f.data_type, f.description, food_search.rank AS fts_rank
          FROM food_search
          JOIN food f ON f.fdc_id = food_search.rowid
          WHERE food_search MATCH ? AND ${types.sql}
          ORDER BY food_search.rank, f.fdc_id
          LIMIT ?
        )`
      : `WITH fts_hits AS (
          SELECT rowid AS fdc_id, rank AS fts_rank
          FROM food_search
          WHERE food_search MATCH ?
          ORDER BY rank, rowid
          LIMIT ?
        ),
        candidates AS (
          SELECT f.fdc_id, f.data_type, f.description, h.fts_rank
          FROM fts_hits h
          JOIN food f ON f.fdc_id = h.fdc_id
        )`;
    const candidateBindings: SqlValue[] = [
      ftsQuery,
      ...types.values,
      FTS_CANDIDATE_LIMIT,
    ];

    const orderValues: SqlValue[] = [];
    let order: string;
    if (args.orderBy === "relevance") {
      orderValues.push(...matchQualityBindings(args.nameFilter?.trim() ?? ""));
      // Textual fit leads, then whole/reference foods ahead of branded rows,
      // then FTS5 BM25 + description brevity + fine data-type priority; fdc_id
      // is the deterministic paging tie-break.
      order = `${matchQualityCase("description")}, ${foodSourceTierCase("data_type")}, fts_rank, LENGTH(description), ${dataTypePriorityCase("data_type")}, fdc_id`;
    } else {
      order = `${sqlOrderBy(args.orderBy)} ${sqlDirection(args.direction)}, fdc_id`;
    }

    const offset = args.pageIndex * args.pageSize;
    const rows = this.sql
      .exec(
        `${candidateCte},
        ranked AS (
          SELECT
            fdc_id,
            COUNT(*) OVER () AS total_count,
            ROW_NUMBER() OVER (ORDER BY ${order}) AS sort_ord
          FROM candidates
          ORDER BY sort_ord
          LIMIT ? OFFSET ?
        )
        SELECT f.summary, r.total_count
        FROM ranked r
        JOIN food f ON f.fdc_id = r.fdc_id
        ORDER BY r.sort_ord`,
        ...candidateBindings,
        ...orderValues,
        args.pageSize,
        offset,
      )
      .toArray();

    let totalCount: number;
    if (rows.length > 0) {
      totalCount = searchPageRow.parse(rows[0]).total_count;
    } else if (offset === 0) {
      totalCount = 0;
    } else {
      // Paging past the end of a non-empty candidate set still reports the
      // bounded candidate count so `search()` does not confuse it with an AND
      // miss.
      const [count] = this.sql
        .exec(
          `${candidateCte} SELECT count(*) AS count FROM candidates`,
          ...candidateBindings,
        )
        .toArray();
      totalCount = countRow.parse(count).count;
    }

    return {
      data: rows.map((row) =>
        toFoodSummaryCompact(parseSummary(searchPageRow.parse(row).summary)),
      ),
      count: totalCount,
    };
  }
}
