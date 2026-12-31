import { scoredEntities, type ScoredEntity } from "@cubby/schemas/data-quality";
import { entitySchema } from "@cubby/schemas/entity";
import { NUTRITION_TOTALS_CALCULATION_VERSION } from "@cubby/schemas/nutrition";
import type { SearchableEntity } from "@cubby/schemas/search";
import { getTableName, sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { tableDirtyCompute } from "~/server/db/derived-compute-names";
import {
  entityStoredDerivedDeclarations,
  type EntityStoredDerivedDeclaration,
} from "~/server/db/derived-declarations";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { runAfterCommit } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryAfterCommit,
  repositoryQueries as getDb,
  repositoryTransactionDatabase,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { liveQualityRow } from "~/server/generic/data-quality/repo/registry";
import {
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
  assertSourceRevisionCommitFence,
  isSourceRevisionFresh,
  StaleSourceRevision,
  withoutDerivedCapture,
  type SourceRevisionFence,
} from "~/server/generic/derived/repo/write-capture";
import { SHORTCODE_TABLE } from "~/server/generic/shortcode/repo/shortcode-tables";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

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
/** Stored declarations a domain reconciler owns instead of a rebuild. */
export const reconciledDeclarations =
  (): readonly EntityStoredDerivedDeclaration[] =>
    entityStoredDerivedDeclarations().filter(
      (entry) => entry.reconciler && !entry.snapshotSource?.view,
    );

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

/**
 * Every captured source table `declaration` reads directly or transitively
 * through `dependsOn` (excluding `capture: false` inputs and views).
 */
export function contributingCaptureTables(
  declaration: EntityStoredDerivedDeclaration,
): string[] {
  if (declaration.snapshotSource?.view) return [];
  const byTarget = new Map(
    entityStoredDerivedDeclarations().map((entry) => [entry.target, entry]),
  );
  const tables = new Set<string>();
  const seen = new Set<string>();
  const visit = (entry: EntityStoredDerivedDeclaration | undefined) => {
    if (!entry || seen.has(entry.target)) return;
    seen.add(entry.target);
    for (const input of entry.inputs) {
      if (input.capture !== false) tables.add(input.table);
    }
    for (const dependency of entry.dependsOn) {
      visit(byTarget.get(`${dependency.entity}.${dependency.key}`));
    }
  };
  visit(declaration);
  return [...tables].sort();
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

/** Daily gap repair uses the same evaluator version as Work. Never downgrade a
 * publication made by a newer Worker during rollout. */
export async function enumerateOutdatedQuality(
  db: Database,
  start: ScoredEntity,
  after: string | undefined,
  limit: number,
  deadline?: number,
) {
  // A current kind costs one indexed probe, not a separate queue delivery.
  // Stop at the first publication page. Never carry a UUID into another kind.
  return withBackgroundStatementTimeout(db, async (tx) => {
    for (const kind of scoredEntities.slice(scoredEntities.indexOf(start))) {
      const { rulesVersion } = storedEntryFor(kind);
      const afterId = kind === start ? after : undefined;
      // One branch per older version: each reads the (kind, rulesVersion,
      // entityId) index in id order. A `rulesVersion <` range cannot, and
      // Postgres scanned every kind's snapshots by primary key instead.
      const older = sql.join(
        Array.from(
          { length: rulesVersion },
          (_, version) => sql`(
            SELECT q."entityId", q.kind
            FROM "QualitySnapshot" q
            WHERE q.kind = ${kind}
              AND q."rulesVersion" = ${version}
              ${afterId ? sql`AND q."entityId" > ${afterId}::uuid` : sql``}
            ORDER BY q."entityId")`,
        ),
        sql` UNION ALL `,
      );
      // OFFSET 0 keeps the liveness check a per-row probe; merged into the
      // join, it walks the kind's whole Entity range to reach a late id.
      const outdated = await getDb(tx).execute<{ id: string }>(sql`
        SELECT q."entityId" AS id
        FROM (${older}) q
        CROSS JOIN LATERAL (
          SELECT 1 FROM "Entity" e
          WHERE e.id = q."entityId" AND e.kind = q.kind
            AND ${notDeleted("e")}
            AND e."mergedIntoId" IS NULL
          OFFSET 0
        ) live
        ORDER BY q."entityId"
        LIMIT ${limit}`);
      let ids = outdated.rows.map((row) => row.id);
      if (ids.length < limit) {
        // Exact anti-join for missing live unmerged rows: never skip on equal
        // row counts, because soft-deleted entities can retain stale snapshots
        // that offset missing live rows. QualitySnapshot_entity_fk guarantees
        // (entityId, kind) matches Entity, so `q.kind` only narrows the read.
        // Proving nothing is missing reads the whole kind, so MATERIALIZED
        // compares the two sets once instead of probing once per record.
        const missing = await getDb(tx).execute<{ id: string }>(sql`
          WITH missing AS MATERIALIZED (
            SELECT e.id
            FROM "Entity" e
            WHERE e.kind = ${kind}
              AND ${notDeleted("e")}
              AND e."mergedIntoId" IS NULL
              ${afterId ? sql`AND e.id > ${afterId}::uuid` : sql``}
              AND NOT EXISTS (
                SELECT 1
                FROM "QualitySnapshot" q
                WHERE q."entityId" = e.id AND q.kind = ${kind}
              )
          )
          SELECT id FROM missing ORDER BY id LIMIT ${limit}`);
        if (missing.rows.length) {
          ids =
            ids.length === 0
              ? missing.rows.map((row) => row.id)
              : [...new Set([...ids, ...missing.rows.map((row) => row.id)])]
                  .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
                  .slice(0, limit);
        }
      }
      if (ids.length || (deadline !== undefined && Date.now() >= deadline))
        return { kind, ids };
    }
    return null;
  });
}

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
    WHERE ${notDeleted("identity")} ${afterId ? sql`AND source.id > ${afterId}::uuid AND identity.id > ${afterId}::uuid` : sql``}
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
  options?: {
    sourceRevisionFence?: SourceRevisionFence;
  },
): Promise<void> {
  if (
    options?.sourceRevisionFence &&
    !(await isSourceRevisionFresh(db, options.sourceRevisionFence))
  ) {
    throw new StaleSourceRevision();
  }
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
        decidedBy: value.decision,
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
    if (options?.sourceRevisionFence) {
      await assertSourceRevisionCommitFence(db, options.sourceRevisionFence);
    }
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
      AND (r."totalsComputedAt" IS NULL OR r.totals IS NULL
        OR r.totals ->> 'calculationVersion' IS DISTINCT FROM ${String(NUTRITION_TOTALS_CALCULATION_VERSION)})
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
  afterId?: string | null,
): Promise<string[]> {
  const { rows } = await withBackgroundStatementTimeout(db, (tx) =>
    getDb(tx).execute<{ id: string }>(sql`
      SELECT e.id::text AS id
      FROM "Entity" e
      JOIN ${sql.identifier(table)} source ON source.id = e.id
      WHERE e.kind = ${entity}
        AND ${notDeleted("e")}
        AND e."mergedIntoId" IS NULL
        AND ${notDeleted("source")}
        ${afterId ? sql`AND e.id > ${afterId}::uuid AND source.id > ${afterId}::uuid` : sql``}
        ${
          skippedIds.length > 0
            ? sql`AND e.id <> ALL(${uuidArrayParam(skippedIds)})`
            : sql``
        }
        AND NOT EXISTS (
          SELECT 1
          FROM "SearchDocument" sd
          WHERE sd."entityKind" = ${entity}
            AND sd."entityId" = e.id
            AND ${notDeleted("sd")}
        )
      ORDER BY e.id
      LIMIT ${limit}
    `),
  );
  return rows.map((row) => row.id);
}

/**
 * Isolate failed publication and its queued effects in the page's savepoint,
 * with the publisher's own writes left uncaptured.
 */
export function publishSnapshotPage<T>(
  db: Database,
  publish: (tx: Database) => Promise<T>,
): Promise<T> {
  return repositoryTransactionDatabase(db, (tx) =>
    withoutDerivedCapture(tx, () => publish(tx)),
  );
}

const SWEEP_OP = sqlEnumConstant(derivedWriteOpSchema, "sweep");

export type QualityTargetFence = {
  readonly kind: ScoredEntity;
  readonly tableCompute: string;
  readonly entityXmins: ReadonlyMap<string, string>;
  readonly dirtyVersions: ReadonlyMap<string, string>;
  readonly broadVersion: string;
};

/**
 * Read live target row `xmin`s and per-target `DerivedDirtyTarget` versions
 * for one quality catch-up page. When `lockRows` is true (inside publish TX),
 * acquires `FOR KEY SHARE` in sorted `id` order so concurrent hard deletions
 * (e.g. `compactOldUnrelatedEmails`) serialize cleanly without blocking
 * ordinary updates or livelocking on unrelated rows.
 */
export async function readQualityTargetState(
  db: Database,
  kind: ScoredEntity,
  ids: readonly string[],
  lockRows: boolean,
): Promise<{
  entityXmins: Map<string, string>;
  dirtyVersions: Map<string, string>;
  broadVersion: string;
}> {
  const entry = storedEntryFor(kind);
  const tableName = getTableName(entry.table);
  const tableIdent = sql.identifier(tableName);
  const tableCompute = tableDirtyCompute(tableName);
  const sortedIds = [...new Set(ids)].sort();

  const [entityRes, dirtyRes] = await Promise.all([
    getDb(db).execute<{ id: string; xmin: string }>(sql`
      SELECT ${tableIdent}.id::text AS id, ${tableIdent}.xmin::text AS xmin
      FROM ${tableIdent}
      JOIN "Entity" live
        ON live.id = ${tableIdent}.id
        AND live.kind = ${kind}
        AND ${notDeleted("live")}
        AND live."mergedIntoId" IS NULL
      WHERE ${tableIdent}.id = ANY(${uuidArrayParam(sortedIds)})
        AND ${liveQualityRow(entry.table)}
      ORDER BY ${tableIdent}.id ASC
      ${lockRows ? sql`FOR KEY SHARE OF ${tableIdent}` : sql``}
    `),
    getDb(db).execute<{ entityId: string; version: string }>(sql`
      SELECT d."entityId"::text AS "entityId", d.version::text AS version
      FROM "DerivedDirtyTarget" d
      WHERE d.compute = ${tableCompute}
        AND d.op <> ${SWEEP_OP}
        AND (
          d."entityId" = ANY(${uuidArrayParam(sortedIds)})
          OR d."entityId" = ${DERIVED_BROAD_ENTITY_ID}::uuid
        )
    `),
  ]);

  const entityXmins = new Map<string, string>(
    entityRes.rows.map((row) => [row.id, row.xmin]),
  );
  const dirtyVersions = new Map<string, string>();
  let broadVersion = "0";
  for (const row of dirtyRes.rows) {
    if (row.entityId === DERIVED_BROAD_ENTITY_ID) {
      broadVersion = row.version;
    } else {
      dirtyVersions.set(row.entityId, row.version);
    }
  }
  return { entityXmins, dirtyVersions, broadVersion };
}

export async function captureQualityTargetFence(
  db: Database,
  kind: ScoredEntity,
  ids: readonly string[],
): Promise<QualityTargetFence> {
  const tableName = getTableName(storedEntryFor(kind).table);
  const state = await readQualityTargetState(db, kind, ids, false);
  return {
    kind,
    tableCompute: tableDirtyCompute(tableName),
    ...state,
  };
}
