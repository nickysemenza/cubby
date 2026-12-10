import { entitySchema } from "@cubby/schemas/entity";
import {
  searchableEntitySchema,
  type SearchableEntity,
} from "@cubby/schemas/search";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  entityStoredDerivedDeclarations,
  type EntityStoredDerivedDeclaration,
} from "~/server/db/derived-declarations";
import { runAfterCommit } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryAfterCommit,
  repositoryQueries as getDb,
  repositoryTransactionDatabase,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  computedDecision,
  validateComputedResult,
  type DerivedComputed,
} from "~/server/generic/derived/repo/compute";
import {
  DERIVED_CATCH_UP_PASS,
  DERIVED_SNAPSHOT_PASS,
  type DirtySearchRef,
  type SnapshotCursor,
} from "~/server/generic/derived/repo/snapshot-state";
import {
  matchColumns,
  type DerivedWrite,
  type StoredInput,
} from "~/server/generic/derived/repo/write-targets";
import { SHORTCODE_TABLE } from "~/server/generic/shortcode/repo/shortcode-tables";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  DERIVED_REFRESH_MAX_IDS,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

const DERIVED_REFRESH_KEY = "derived.refresh";

const BACKGROUND_STATEMENT_TIMEOUT_MS = 60_000;

/**
 * Run a background read inside a transaction whose `statement_timeout` is
 * capped locally without loosening a tighter outer limit, so an owner role
 * with no timeout cannot pin an origin slot for minutes.
 */
function withBackgroundStatementTimeout<T>(
  db: Database,
  work: (tx: Database) => Promise<T>,
): Promise<T> {
  return repositoryTransactionDatabase(db, async (tx) => {
    await getDb(tx).execute(sql`
      SELECT set_config(
        'statement_timeout',
        least(
          (SELECT nullif(setting::int, 0) FROM pg_settings WHERE name = 'statement_timeout'),
          ${BACKGROUND_STATEMENT_TIMEOUT_MS}
        )::text,
        true
      )`);
    return work(tx);
  });
}

/**
 * Household diagnostics run right after `facts` and before `quality` / `search`:
 * they are one small fixed-anchor page, so placing them ahead of the 226k-row
 * `email.dataQuality` sweep keeps them fresh while letting them read the
 * current cycle's facts.
 */
const phases = ["facts", "diagnostics", "quality", "search"] as const;

/** Manifest dependencies order each phase. Self-dependencies describe domain graphs, not scheduler work. */
export function rebuildDeclarations(): readonly EntityStoredDerivedDeclaration[] {
  const declarations = entityStoredDerivedDeclarations().filter(
    (entry) => !entry.snapshotSource?.view && !entry.reconciler,
  );
  const byTarget = new Map(declarations.map((entry) => [entry.target, entry]));
  const ordered: EntityStoredDerivedDeclaration[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (entry: EntityStoredDerivedDeclaration) => {
    if (visited.has(entry.target)) return;
    if (visiting.has(entry.target))
      throw new Error(`Cyclic rebuild declarations: ${entry.target}`);
    visiting.add(entry.target);
    for (const dependency of entry.dependsOn) {
      const target = `${dependency.entity}.${dependency.key}`;
      if (target === entry.target) continue;
      const source = byTarget.get(target);
      if (source) visit(source);
    }
    visiting.delete(entry.target);
    visited.add(entry.target);
    ordered.push(entry);
  };
  for (const phase of phases)
    for (const entry of declarations)
      if ((entry.rebuildPhase ?? "facts") === phase) visit(entry);
  return ordered;
}

const workInputUnpublished = (
  declaration: EntityStoredDerivedDeclaration,
): SQL => {
  switch (declaration.compute) {
    case "product.price":
      return sql`NOT EXISTS (
        SELECT FROM "ProductReadSnapshot" p WHERE p."entityId" = source.id AND p."priceComputedAt" IS NOT NULL
      )`;
    case "product.conversionCoverage":
      return sql`NOT EXISTS (
        SELECT FROM "ProductConversionCoverage" p WHERE p."productId" = source.id
      )`;
    default:
      return sql`NOT EXISTS (
        SELECT FROM "QualitySnapshot" q WHERE q."entityId" = source.id AND q.kind = ${declaration.entity}
      )`;
  }
};

/** Enumerate one bounded page; the Pass owns attempts and position. */
export async function enumerateSnapshotPage(
  db: Database,
  declaration: EntityStoredDerivedDeclaration,
  afterId: string | null,
  limit: number,
  unpublishedSince?: string,
): Promise<string[]> {
  const result = await withBackgroundStatementTimeout(db, (tx) =>
    getDb(tx).execute<{
      id: string;
    }>(sql`SELECT source.id FROM ${sql.identifier(declaration.table)} source
    JOIN "Entity" identity ON identity.id = source.id AND identity.kind = ${declaration.entity}
    WHERE ${notDeleted("identity")} ${afterId ? sql`AND source.id > ${afterId}::uuid` : sql``}
    ${
      unpublishedSince
        ? sql`AND identity."createdAt" >= ${unpublishedSince}::timestamptz
          AND identity."mergedIntoId" IS NULL AND ${workInputUnpublished(declaration)}`
        : sql``
    }
    ORDER BY source.id LIMIT ${limit}`),
  );
  return result.rows.map((row) => row.id);
}

type ResearchRevision = { id: string; revision: string };

/** Give recently edited or unsnapshotted quality-scored records one bounded page. */
export async function enumerateEditedResearch(
  db: Database,
  declarations: readonly EntityStoredDerivedDeclaration[],
  limit: number,
  since?: string | null,
) {
  // Bound the priority interrupt to recent edits so it never hash-joins every
  // historical Entity and QualitySnapshot row across all tables every 20 pages;
  // older stale rows are covered by the regular keyset sweep.
  const cutoff = since
    ? sql`greatest((${since}::timestamptz AT TIME ZONE 'UTC') - interval '24 hours', (now() AT TIME ZONE 'UTC') - interval '72 hours')`
    : sql`(now() AT TIME ZONE 'UTC') - interval '24 hours'`;
  const candidates = declarations.flatMap((declaration) => {
    const entityTable = Object.entries(SHORTCODE_TABLE).find(
      ([key]) => key === declaration.entity,
    )?.[1];
    if (
      declaration.rebuildPhase !== "quality" ||
      !entityTable ||
      !("updatedAt" in entityTable)
    )
      return [];
    return [
      sql`(SELECT p.id, p."updatedAt"::text AS revision, ${declaration.target}::text AS target
      FROM ${sql.identifier(declaration.table)} p
      JOIN "Entity" identity ON identity.id = p.id AND identity.kind = ${declaration.entity}
      LEFT JOIN "QualitySnapshot" q ON q."entityId" = p.id AND q.kind = ${declaration.entity}
      WHERE p."updatedAt" >= ${cutoff}
        AND ${notDeleted("identity")} AND identity."mergedIntoId" IS NULL
        AND (q."computedAt" IS NULL OR p."updatedAt" > q."computedAt")
      ORDER BY p."updatedAt", p.id
      LIMIT ${limit})`,
    ];
  });
  if (!candidates.length) return null;
  const { rows } = await withBackgroundStatementTimeout(db, (tx) =>
    getDb(tx).execute<ResearchRevision & { target: string }>(sql`
      SELECT * FROM (${sql.join(candidates, sql` UNION ALL `)}) edited
      ORDER BY revision, id LIMIT ${limit}`),
  );
  const target = rows[0]?.target;
  const declaration = declarations.find((entry) => entry.target === target);
  return declaration
    ? { declaration, revisions: rows.filter((row) => row.target === target) }
    : null;
}

/** Recheck the observed revision inside the existing fenced publication. */
export async function publishEditedResearch(
  tx: Database,
  declaration: EntityStoredDerivedDeclaration,
  revisions: readonly ResearchRevision[],
  publish: (ids: readonly string[]) => Promise<number | void>,
) {
  const query = getDb(tx);
  const { rows } = await query.execute<{ id: string }>(sql`
    SELECT p.id FROM jsonb_to_recordset(${JSON.stringify(revisions)}::jsonb) AS seen(id uuid, revision timestamp)
    JOIN ${sql.identifier(declaration.table)} p ON p.id = seen.id AND p."updatedAt" = seen.revision
    LEFT JOIN "QualitySnapshot" q ON q."entityId" = p.id AND q.kind = ${declaration.entity}
    JOIN "Entity" identity ON identity.id = p.id
    WHERE ${notDeleted("identity")} AND identity."mergedIntoId" IS NULL
      AND (q."computedAt" IS NULL OR q."computedAt" < seen.revision)`);
  const ids = rows.map((row) => row.id);
  if (!ids.length) return;
  const result = await publish(ids);
  // A fresh read can leave the checks unchanged. Advance its observation time
  // so the same source revision cannot occupy the next priority page.
  await query.execute(sql`UPDATE "QualitySnapshot" SET "computedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    WHERE kind = ${declaration.entity} AND "entityId" = ANY(${uuidArrayParam(ids)})`);
  return result;
}

/** Publish each result to the typed columns its entity declares. */
export async function publishRebuiltValues(
  db: RepositoryQueryInput,
  declaration: EntityStoredDerivedDeclaration,
  ids: readonly string[],
  values: ReadonlyMap<string, DerivedComputed>,
): Promise<void> {
  const rows = ids.flatMap((id) => {
    const raw = values.get(id);
    if (!raw) return [];
    const value = validateComputedResult({
      target: declaration.target,
      computed: raw,
    });
    return [
      {
        entityId: id,
        value: value.value,
        decidedBy: computedDecision(value),
        sortNumber: declaration.sort === "number" ? value.sort : null,
        sortText: declaration.sort === "text" ? value.sort : null,
        sortDate: declaration.sort === "date" ? value.sort : null,
      },
    ];
  });
  const source = declaration.snapshotSource;
  if (source && !source.view) {
    if (typeof source.value !== "string" || !source.decidedBy || !source.sort)
      throw new Error(
        `Incomplete writable snapshot declaration: ${declaration.target}`,
      );
    const valueColumn = sql.identifier(source.value);
    const decisionColumn = sql.identifier(source.decidedBy);
    const sortColumn = sql.identifier(source.sort);
    const computedColumn = sql.identifier(source.computedAt);
    const table = sql.identifier(source.table);
    const valueSql =
      source.storage === "number"
        ? sql`(r.value #>> '{}')::double precision`
        : source.storage === "text"
          ? sql`r.value #>> '{}'`
          : sql`r.value`;
    const sortSql =
      declaration.sort === "number"
        ? sql`r."sortNumber"`
        : declaration.sort === "date"
          ? sql`r."sortDate"`
          : sql`r."sortText"`;
    await getDb(db).execute(sql`
      INSERT INTO ${table} ("entityId", kind, ${valueColumn}, ${decisionColumn}, ${sortColumn}, ${computedColumn})
      SELECT r."entityId", ${declaration.entity}, ${valueSql}, r."decidedBy", ${sortSql}, now() AT TIME ZONE 'UTC'
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) r("entityId" uuid, value jsonb, "decidedBy" jsonb, "sortNumber" double precision, "sortText" text, "sortDate" timestamp)
      JOIN "Entity" e ON e.id = r."entityId" AND e.kind = ${declaration.entity} AND ${notDeleted("e")}
      ON CONFLICT ("entityId") DO UPDATE SET ${valueColumn} = EXCLUDED.${valueColumn}, ${decisionColumn} = EXCLUDED.${decisionColumn},
        ${sortColumn} = EXCLUDED.${sortColumn}, ${computedColumn} = EXCLUDED.${computedColumn}
      WHERE (${table}.${valueColumn}, ${table}.${decisionColumn}, ${table}.${sortColumn})
        IS DISTINCT FROM (EXCLUDED.${valueColumn}, EXCLUDED.${decisionColumn}, EXCLUDED.${sortColumn})`);
    const missing = ids.filter((id) => !values.has(id));
    if (missing.length)
      await getDb(db)
        .execute(sql`UPDATE ${table} SET ${valueColumn} = NULL, ${decisionColumn} = NULL, ${sortColumn} = NULL, ${computedColumn} = NULL
      WHERE "entityId" = ANY(${uuidArrayParam(missing)})`);
    return;
  }
  if (source?.view) return;
  throw new Error(`Missing writable snapshot: ${declaration.target}`);
}

/** Direct queue jobs do not maintain a singleton DO pass state. */
async function rebuildActive(_db?: Database): Promise<boolean> {
  return false;
}

/** A daytime check requests a fresh cycle after any resumed cycle. Repairs promote the current cycle. */
export async function requestDerivedRebuild(
  db: Database,
  options: { force?: boolean; runId?: string } = {},
): Promise<{ existing: boolean }> {
  const existing = await rebuildActive(db);
  await enqueueRebuild(db, options);
  return { existing };
}

const MAX_DIRTY_SEARCH_REFS = 100;

type CatchUpRequestItem = {
  memberRequested: boolean;
  dirtySearchRefs: readonly DirtySearchRef[];
};

function mergeDirtySearchRefs(
  ...lists: readonly (readonly DirtySearchRef[])[]
): DirtySearchRef[] {
  const seen = new Set<string>();
  const merged: DirtySearchRef[] = [];
  for (const list of lists) {
    for (const ref of list) {
      const key = `${ref.entityKind}:${ref.entityId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(ref);
      if (merged.length >= MAX_DIRTY_SEARCH_REFS) return merged;
    }
  }
  return merged;
}

/**
 * Schedule the immediate catalog-lane catch-up for updated `SearchDocument`
 * rows, stale `Recipe.totals`, stale `MealRecipe.decisionTotals`, and missing
 * `SearchDocument` rows. Coalesces
 * per transaction via `runAfterCommit` and adds zero SQL statements to the
 * caller's write transaction.
 */
export async function requestDerivedCatchUp(
  db: RepositoryQueryInput,
  options: {
    memberRequested?: boolean;
    dirtySearchRefs?: readonly DirtySearchRef[];
  } = {},
): Promise<boolean> {
  let scheduled = false;
  await runAfterCommit<CatchUpRequestItem>(db, {
    key: DERIVED_CATCH_UP_PASS,
    items: [
      {
        memberRequested: options.memberRequested === true,
        dirtySearchRefs: options.dirtySearchRefs ?? [],
      },
    ],
    flush: async (_committedDb, items) => {
      const requestedDirty = mergeDirtySearchRefs(
        ...items.map((item) => item.dirtySearchRefs),
      );
      if (requestedDirty.length > 0) {
        scheduled = await enqueueBackgroundJob({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "derived_catch_up",
          cursor: {
            phase: "recipe_totals",
            afterRecipeId: null,
            afterMealRecipeId: null,
            kindIndex: 0,
            skippedIds: [],
            dirtySearchRefs: requestedDirty,
            processed: 0,
          },
        });
        return;
      }
      scheduled = await enqueueBackgroundJob({
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "derived_catch_up",
      });
    },
  });
  return scheduled;
}

type RebuildInputIndex = {
  /** Declared trigger columns per written table; null reads every column. */
  columns: Map<string, Set<string> | null>;
  /** Non-`id` match columns per table, whose pre-write values matter. */
  matchColumns: Map<string, Set<string>>;
};
let rebuildInputs: RebuildInputIndex | undefined;

function rebuildInputIndex(): RebuildInputIndex {
  if (rebuildInputs) return rebuildInputs;
  const index: RebuildInputIndex = {
    columns: new Map(),
    matchColumns: new Map(),
  };
  for (const entry of rebuildDeclarations()) {
    // SAFETY: StoredInput only widens the manifest's declared input shape.
    for (const input of entry.inputs as readonly StoredInput[]) {
      const known = index.columns.get(input.table);
      if (known !== null)
        index.columns.set(
          input.table,
          input.columns ? new Set([...(known ?? []), ...input.columns]) : null,
        );
      const match = matchColumns(input);
      if (match && match[0] !== "id" && !input.json) {
        const columns = index.matchColumns.get(input.table) ?? new Set();
        columns.add(match[0]);
        index.matchColumns.set(input.table, columns);
      }
    }
  }
  rebuildInputs = index;
  return index;
}

type RefreshRequestItem = DerivedWrite;

/**
 * A write to a declared rebuild input owes a targeted refresh of the records
 * it reaches, resolved and recomputed off the request after commit. Full
 * snapshot sweeps stay with the daily rebuild and explicit requests.
 */
async function requestRefreshForWrite(
  db: Database,
  write: {
    table: string;
    ids: readonly string[];
    columns: readonly string[];
    created: boolean;
    before: readonly WrittenRow[];
  },
) {
  const index = rebuildInputIndex();
  const fields = index.columns.get(write.table);
  if (
    fields === undefined ||
    (!write.created &&
      fields &&
      !write.columns.some((column) => fields.has(column)))
  )
    return;
  const previous: Record<string, string[]> = {};
  for (const column of index.matchColumns.get(write.table) ?? []) {
    const values = write.before.flatMap((row) => {
      const value = row[column];
      return typeof value === "string" || typeof value === "number"
        ? [String(value)]
        : [];
    });
    if (values.length) previous[column] = [...new Set(values)];
  }
  await runAfterCommit<RefreshRequestItem>(db, {
    key: DERIVED_REFRESH_KEY,
    items: [
      {
        table: write.table,
        ids: write.ids,
        columns: write.columns,
        created: write.created,
        previous,
      },
    ],
    flush: async (_committedDb, items) => {
      const byTable = new Map<string, RefreshRequestItem[]>();
      for (const item of items)
        byTable.set(item.table, [...(byTable.get(item.table) ?? []), item]);
      for (const [table, writes] of byTable) {
        const ids = [...new Set(writes.flatMap((item) => item.ids))];
        const columns = [...new Set(writes.flatMap((item) => item.columns))];
        const created = writes.some((item) => item.created);
        const previousValues: Record<string, string[]> = {};
        for (const item of writes)
          for (const [column, values] of Object.entries(item.previous ?? {}))
            previousValues[column] = [
              ...new Set([...(previousValues[column] ?? []), ...values]),
            ].slice(0, DERIVED_REFRESH_MAX_IDS);
        for (
          let offset = 0;
          offset < ids.length;
          offset += DERIVED_REFRESH_MAX_IDS
        ) {
          await enqueueBackgroundJob({
            version: BACKGROUND_JOB_MESSAGE_VERSION,
            kind: "derived_refresh",
            table,
            ids: ids.slice(offset, offset + DERIVED_REFRESH_MAX_IDS),
            columns,
            ...(created ? { created } : {}),
            ...(Object.keys(previousValues).length
              ? { previous: previousValues }
              : {}),
          });
        }
      }
    },
  });
}

const RECIPE_TOTAL_TABLES = new Set([
  "Recipe",
  "RecipeSection",
  "RecipeSectionIngredient",
]);

type WrittenRow = Readonly<Record<string, unknown>> & { id: unknown };

/**
 * What an ordinary entity writer just wrote, inside its transaction: a write
 * to a declared rebuild input owes a targeted refresh of the records it
 * reaches, and a searchable or recipe-total write owes a catch-up. Both are
 * scheduled after commit and add no statement to the write.
 */
export async function requestDerivedForWrite(
  db: Database,
  write: {
    table: string;
    entity: string;
    ids: readonly string[];
    columns: readonly string[];
    created?: boolean;
    before?: readonly WrittenRow[];
    after?: readonly WrittenRow[];
  },
): Promise<void> {
  if (!write.ids.length || !(write.created || write.columns.length)) return;
  const before = new Map(
    (write.before ?? []).map((row) => [String(row.id), row]),
  );
  const after = write.after ?? [];
  const columns =
    after.length === write.ids.length && before.size === write.ids.length
      ? write.columns.filter((column) =>
          after.some((row) => {
            const old = before.get(String(row.id));
            return (
              !old ||
              !(column in old) ||
              !(column in row) ||
              !Object.is(old[column], row[column])
            );
          }),
        )
      : write.columns;
  if (!write.created && !columns.length) return;
  await requestRefreshForWrite(db, {
    table: write.table,
    ids: write.ids,
    columns,
    created: !!write.created,
    before: write.before ?? [],
  });
  const searchable = searchableEntitySchema.safeParse(write.entity);
  if (!searchable.success && !RECIPE_TOTAL_TABLES.has(write.table)) return;
  await requestDerivedCatchUp(db, {
    dirtySearchRefs:
      searchable.success && !write.created && write.ids.length <= 20
        ? write.ids.map((entityId) => ({
            entityKind: searchable.data,
            entityId,
          }))
        : undefined,
  });
}

async function enqueueRebuild(
  db: Database,
  options: { force?: boolean; runId?: string },
): Promise<boolean> {
  const force = options.force ?? true;
  let scheduled = false;
  await repositoryAfterCommit(
    db,
    async () => {
      scheduled = await enqueueBackgroundJob({
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "derived_snapshot",
        reason: force ? "manual" : "write",
      });
    },
    DERIVED_SNAPSHOT_PASS,
  );
  return scheduled;
}

/**
 * Verify the caller's live claim fence before continuing derived snapshot work.
 */
export async function recordSnapshotCursor(
  db: Database,
  claim: { fence(tx: Database): Promise<void>; token?: string },
  _cursor: SnapshotCursor,
): Promise<void> {
  await claim.fence(db);
}

/** Compatibility no-op now that derived snapshots run directly off `BACKGROUND_QUEUE`. */
export async function carrySnapshotHistoryIntoRestart(
  _db: Database,
  _cursor: SnapshotCursor,
): Promise<void> {
  // No-op: HouseholdMachineryDO pass restarts are retired.
}

/** Enumerate stale recipes (`totalsComputedAt IS NULL OR totals IS NULL`) via partial index. */
export async function enumerateStaleRecipeTotals(
  db: Database,
  afterRecipeId: string | null,
  limit: number,
): Promise<string[]> {
  const { rows } = await getDb(db).execute<{ id: string }>(sql`
    SELECT r.id::text AS id
    FROM "Recipe" r
    JOIN "Entity" e ON e.id = r.id AND e.kind = ${entitySchema.enum.recipe}
    WHERE ${notDeleted("r")}
      AND ${notDeleted("e")}
      AND e."mergedIntoId" IS NULL
      AND (r."totalsComputedAt" IS NULL OR r.totals IS NULL)
      ${afterRecipeId ? sql`AND r.id > ${afterRecipeId}::uuid` : sql``}
    ORDER BY r.id
    LIMIT ${limit}
  `);
  return rows.map((row) => row.id);
}

/** Enumerate live unmerged rows of one searchable entity missing a live SearchDocument. */
export async function enumerateUnindexedSearchEntities(
  db: Database,
  entity: SearchableEntity,
  table: string,
  skippedIds: readonly string[],
  limit: number,
): Promise<string[]> {
  const { rows } = await getDb(db).execute<{ id: string }>(sql`
    SELECT source.id::text AS id
    FROM ${sql.identifier(table)} source
    JOIN "Entity" e ON e.id = source.id AND e.kind = ${entity}
    WHERE ${notDeleted("source")}
      AND ${notDeleted("e")}
      AND e."mergedIntoId" IS NULL
      ${
        skippedIds.length > 0
          ? sql`AND source.id <> ALL(${uuidArrayParam(skippedIds)})`
          : sql``
      }
      AND NOT EXISTS (
        SELECT 1
        FROM "SearchDocument" sd
        WHERE sd."entityKind" = ${entity}
          AND sd."entityId" = source.id
          AND ${notDeleted("sd")}
      )
    LIMIT ${limit}
  `);
  return rows.map((row) => row.id);
}

/** Isolate failed publication and its queued effects in the page's savepoint. */
export function publishSnapshotPage<T>(
  db: Database,
  publish: (tx: Database) => Promise<T>,
): Promise<T> {
  return repositoryTransactionDatabase(db, publish);
}
