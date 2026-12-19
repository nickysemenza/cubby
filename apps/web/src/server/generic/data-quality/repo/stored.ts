import {
  dataCheck,
  dataCheckExemptible,
  dataChecksByEntity,
  dataException,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { workQueueGapViews } from "@cubby/schemas/work-queue";
import { and, eq, getTableName, inArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { historyHeldEmailSql } from "~/domains/email/server/repo/email-sql";
import type { Database, DrizzleTransaction } from "~/server/db";
import { readColumns } from "~/server/db/derived-capture";
import {
  entityStoredDerivedDeclarations,
  type EntityStoredDerivedDeclaration,
  storedDerived,
} from "~/server/db/derived-declarations";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
  sweepMarker,
  tableDirtyCompute,
} from "~/server/db/derived-write-schema";
import { invalidateQualityOverview } from "~/server/db/freshness/client";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryAfterCommit } from "~/server/db/repository-access.boundary";
import { dataExceptionRecord } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  isResearchOutcome,
  researchDuplicateReason,
  researchDistinctReason,
  researchWaitReasons,
} from "~/server/generic/data-quality/repo/exception-reasons";
import { liveQualityRow } from "~/server/generic/data-quality/repo/registry";
import type { ScoredTable } from "~/server/generic/data-quality/repo/registry";

import { storedEntryFor } from "./entry";
import { currentQualityException } from "./sql";
import type {
  QualityDirtyPredicate,
  QualityEvaluation,
  StoredEntityChecks,
} from "./stored-registry";
import { heldHistoryChecks, visibleQualityChecksSql } from "./stored-sql";

const publishedQualityRows = z.array(
  z.object({
    id: z.string(),
    shortcode: z.string(),
    checks: z.record(z.string(), entityQualityCheckState),
  }),
);
const writtenEntityRows = z.array(z.object({ entityId: z.string() }));

type ReaderDb = Database | DrizzleTransaction;
export type StoredEvaluation = QualityEvaluation & {
  exceptions: z.infer<typeof dataException>[];
  researchWaits?: ResearchWait[];
};

type ResearchWait = Pick<z.infer<typeof dataException>, "check" | "reason">;

const rawQualityExceptionSchema = z.object({
  entityKind: z.enum(scoredEntities),
  entityId: z.string(),
  check: z.string(),
  reason: z.string(),
  note: z.string().nullable(),
  recordedAt: z.string(),
  waitCurrent: z.boolean(),
});

export type RawQualityException = z.infer<typeof rawQualityExceptionSchema>;

export type QualityExceptionScope = {
  kind: ScoredEntity;
  ids: readonly string[];
};

export type QualityDirtyChecks = {
  /** Sweeps and open tables where any `DerivedDirtyTarget` row marks stale. */
  readonly unconditionalComputes: readonly string[];
  /** Captured tables where `op = 'update'` marks stale only on watched columns, NULL columns, or broad writes. */
  readonly columnScopedTables: readonly {
    readonly compute: string;
    readonly table: string;
    readonly columns: readonly string[];
  }[];
  /** Captured tables with a sound custom SQL predicate over the `DerivedDirtyTarget` row alias. */
  readonly predicateScopedTables: readonly {
    readonly compute: string;
    readonly table: string;
    readonly predicate: QualityDirtyPredicate;
  }[];
};

const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);

const dirtyChecksCache = new Map<ScoredEntity, QualityDirtyChecks>();

/**
 * Sound `DerivedDirtyTarget` invalidation checks for `quality.<entity>`,
 * combining the manifest's `storedDerived(entity, "dataQuality")` inputs (and
 * transitive `dependsOn`) with any evaluator-declared `watchedColumns` and
 * `dirtyPredicates` on `StoredEntityChecks`.
 */
export function qualityDirtyChecks(entity: ScoredEntity): QualityDirtyChecks {
  const cached = dirtyChecksCache.get(entity);
  if (cached) return cached;
  const declaration = storedDerived(entity, "dataQuality");
  if (!declaration) {
    const empty: QualityDirtyChecks = {
      unconditionalComputes: [],
      columnScopedTables: [],
      predicateScopedTables: [],
    };
    dirtyChecksCache.set(entity, empty);
    return empty;
  }
  const entry = storedEntryFor(entity);
  const byTarget = new Map(
    entityStoredDerivedDeclarations().map((item) => [item.target, item]),
  );
  const sweeps = new Set<string>();
  const tables = new Map<
    string,
    {
      rootOpen: boolean;
      transitiveRead: boolean;
      transitiveOpen: boolean;
      narrowColumns: Set<string>;
    }
  >();
  const seen = new Set<string>();
  const visit = (
    decl: EntityStoredDerivedDeclaration | undefined,
    isRoot: boolean,
  ) => {
    if (!decl || seen.has(decl.target)) return;
    seen.add(decl.target);
    sweeps.add(sweepMarker(decl.target));
    for (const input of decl.inputs) {
      if (input.capture === false) continue;
      const state = tables.get(input.table) ?? {
        rootOpen: false,
        transitiveRead: false,
        transitiveOpen: false,
        narrowColumns: new Set<string>(),
      };
      if (!isRoot) state.transitiveRead = true;
      const cols = readColumns(input);
      if (cols === null) {
        if (isRoot) state.rootOpen = true;
        else state.transitiveOpen = true;
      } else {
        for (const col of cols) state.narrowColumns.add(col);
      }
      tables.set(input.table, state);
    }
    for (const dependency of decl.dependsOn) {
      visit(byTarget.get(`${dependency.entity}.${dependency.key}`), false);
    }
  };
  visit(declaration, true);

  const unconditionalComputes = new Set<string>(sweeps);
  const columnScopedTables: Array<{
    compute: string;
    table: string;
    columns: readonly string[];
  }> = [];
  const predicateScopedTables: Array<{
    compute: string;
    table: string;
    predicate: QualityDirtyPredicate;
  }> = [];

  for (const table of [...tables.keys()].sort()) {
    const state = tables.get(table)!;
    const compute = tableDirtyCompute(table);
    const predicate = entry.dirtyPredicates?.[table];
    if (predicate && !state.transitiveRead) {
      predicateScopedTables.push({ compute, table, predicate });
      continue;
    }
    const declaredWatched = entry.watchedColumns?.[table];
    if (state.transitiveOpen) {
      unconditionalComputes.add(compute);
      continue;
    }
    if (declaredWatched) {
      const merged = new Set<string>([
        ...declaredWatched,
        ...state.narrowColumns,
      ]);
      columnScopedTables.push({
        compute,
        table,
        columns: [...merged].sort(),
      });
      continue;
    }
    if (!state.rootOpen) {
      columnScopedTables.push({
        compute,
        table,
        columns: [...state.narrowColumns].sort(),
      });
      continue;
    }
    unconditionalComputes.add(compute);
  }

  const result: QualityDirtyChecks = {
    unconditionalComputes: [...unconditionalComputes].sort(),
    columnScopedTables,
    predicateScopedTables,
  };
  dirtyChecksCache.set(entity, result);
  return result;
}

/** Whether `entity` has any column- or predicate-scoped dirty checks narrower than coarse table presence. */
export function hasScopedDirtyChecks(entity: ScoredEntity): boolean {
  const checks = qualityDirtyChecks(entity);
  return (
    checks.columnScopedTables.length > 0 ||
    checks.predicateScopedTables.length > 0
  );
}

/**
 * Sound `EXISTS (...)` SQL boolean probing `"DerivedDirtyTarget"` for `entity`.
 * Anchors on `w.compute = ANY(allComputes)` so PostgreSQL uses the PK index
 * `(compute, entityId)` and applies column/predicate filters only to matching rows.
 */
export function qualityDirtyExistsSql(entity: ScoredEntity): SQL {
  const checks = qualityDirtyChecks(entity);
  const allComputes = [
    ...checks.unconditionalComputes,
    ...checks.columnScopedTables.map((t) => t.compute),
    ...checks.predicateScopedTables.map((t) => t.compute),
  ].sort();
  if (allComputes.length === 0) return sql`false`;
  if (
    checks.columnScopedTables.length === 0 &&
    checks.predicateScopedTables.length === 0
  ) {
    return sql`EXISTS (
      SELECT 1 FROM "DerivedDirtyTarget" w
      WHERE w.compute = ANY(${textArrayParam(allComputes)})
    )`;
  }
  const updateOp = sqlEnumConstant(
    derivedWriteOpSchema,
    derivedWriteOpSchema.enum.update,
  );
  const branches: SQL[] = [];
  if (checks.unconditionalComputes.length > 0) {
    branches.push(
      sql`w.compute = ANY(${textArrayParam(checks.unconditionalComputes)})`,
    );
  }
  for (const { compute, columns } of checks.columnScopedTables) {
    branches.push(
      sql`(w.compute = ${compute} AND (w.op <> ${updateOp} OR w.columns IS NULL OR w."entityId" = ${DERIVED_BROAD_ENTITY_ID_SQL} OR EXISTS (SELECT 1 FROM unnest(w.columns) AS col WHERE col = ANY(${textArrayParam(columns)}))))`,
    );
  }
  for (const { compute, predicate } of checks.predicateScopedTables) {
    branches.push(sql`(w.compute = ${compute} AND ${predicate("w")})`);
  }
  return sql`EXISTS (
    SELECT 1 FROM "DerivedDirtyTarget" w
    WHERE w.compute = ANY(${textArrayParam(allComputes)})
      AND (${sql.join(branches, sql` OR `)})
  )`;
}

export const qualityExceptionKey = (kind: ScoredEntity, id: string) =>
  `${kind}:${id}`;

const groupExceptionsByKey = (
  rows: readonly RawQualityException[],
): Map<string, RawQualityException[]> => {
  const byKey = new Map<string, RawQualityException[]>();
  for (const row of rows) {
    const key = qualityExceptionKey(row.entityKind, row.entityId);
    const list = byKey.get(key);
    if (list) list.push(row);
    else byKey.set(key, [row]);
  }
  return byKey;
};

/** SQL predicate selecting live `DataException` rows across multiple entity scopes. */
const exceptionsScopesWhere = (scopes: readonly QualityExceptionScope[]) => {
  const active = scopes.filter((scope) => scope.ids.length > 0);
  if (active.length === 0) return null;
  const branches = active.map(({ kind, ids }) =>
    and(
      eq(dataExceptionRecord.entityKind, kind),
      sql`${dataExceptionRecord.entityId} = ANY(${uuidArrayParam(ids)})`,
      sql`${dataExceptionRecord.check} = ANY(${textArrayParam([...dataChecksByEntity[kind].options])})`,
    ),
  );
  return branches.length === 1 ? branches[0]! : or(...branches)!;
};

/** Scalar JSON subquery reading live `DataException` rows across scopes in one statement. */
export function exceptionsJsonSubquerySql(
  scopes: readonly QualityExceptionScope[],
): SQL {
  const predicate = exceptionsScopesWhere(scopes);
  if (!predicate) return sql`'[]'::json`;
  return sql`COALESCE((
    SELECT json_agg(json_build_object(
      'entityKind', ${dataExceptionRecord.entityKind},
      'entityId', ${dataExceptionRecord.entityId}::text,
      'check', ${dataExceptionRecord.check},
      'reason', ${dataExceptionRecord.reason},
      'note', ${dataExceptionRecord.note},
      'recordedAt', to_char(${dataExceptionRecord.updatedAt}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'waitCurrent', ${currentQualityException()}
    ))
    FROM "DataException"
    WHERE ${predicate}
  ), '[]'::json)`;
}

export function parseExceptionsJson(
  raw: unknown,
): Map<string, RawQualityException[]> {
  return groupExceptionsByKey(z.array(rawQualityExceptionSchema).parse(raw));
}

/** Load live `DataException` rows for multiple `(entity, ids)` scopes in one query. */
export async function loadExceptionsBatch(
  db: ReaderDb,
  scopes: readonly QualityExceptionScope[],
): Promise<Map<string, RawQualityException[]>> {
  const predicate = exceptionsScopesWhere(scopes);
  if (!predicate) return new Map();
  const rows = await unwrapDb(db)
    .select({
      entityKind: dataExceptionRecord.entityKind,
      entityId: dataExceptionRecord.entityId,
      check: dataExceptionRecord.check,
      reason: dataExceptionRecord.reason,
      note: dataExceptionRecord.note,
      recordedAt: sql<string>`to_char(${dataExceptionRecord.updatedAt},'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      waitCurrent: currentQualityException(),
    })
    .from(dataExceptionRecord)
    .where(predicate);
  return groupExceptionsByKey(z.array(rawQualityExceptionSchema).parse(rows));
}

async function loadExceptions(
  db: ReaderDb,
  kind: ScoredEntity,
  ids: readonly string[],
  researchOnly = false,
) {
  if (!ids.length) return [];
  return unwrapDb(db)
    .select({
      entityId: dataExceptionRecord.entityId,
      check: dataExceptionRecord.check,
      reason: dataExceptionRecord.reason,
      note: dataExceptionRecord.note,
      recordedAt: sql<string>`to_char(${dataExceptionRecord.updatedAt},'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      waitCurrent: currentQualityException(),
    })
    .from(dataExceptionRecord)
    .where(
      and(
        eq(dataExceptionRecord.entityKind, kind),
        sql`${dataExceptionRecord.entityId} = ANY(${uuidArrayParam(ids)})`,
        sql`${dataExceptionRecord.check} = ANY(${textArrayParam([...dataChecksByEntity[kind].options])})`,
        researchOnly
          ? inArray(dataExceptionRecord.reason, [
              ...researchWaitReasons,
              researchDuplicateReason,
              researchDistinctReason,
            ])
          : undefined,
      ),
    );
}

/** Overlay live `DataException` waiver states onto raw or clean-snapshot checks. */
export function applyLiveExceptions(
  kind: ScoredEntity,
  row: QualityEvaluation,
  own: readonly Pick<
    RawQualityException,
    "check" | "reason" | "note" | "recordedAt" | "waitCurrent"
  >[],
  fromSnapshot = false,
): StoredEvaluation {
  const recorded = own.map((exception) => dataException.parse(exception));
  const waived = new Set(
    recorded
      .filter(
        (e, index) => dataCheckExemptible[e.check] && own[index]?.waitCurrent,
      )
      .map((e) => e.check),
  );
  const keys = fromSnapshot
    ? dataChecksByEntity[kind].options
    : (Object.keys(row.checks) as Array<keyof typeof row.checks>);
  return {
    ...row,
    exceptions: recorded,
    researchWaits: recorded.filter(
      (e) =>
        isResearchOutcome(e.reason) &&
        waived.has(e.check) &&
        (row.checks[e.check] === "gap" ||
          (fromSnapshot && row.checks[e.check] === "waived")),
    ),
    checks: Object.fromEntries(
      keys.map((key) => {
        const state = row.checks[key] ?? "not_applicable";
        if (state === "gap" && waived.has(dataCheck.parse(key)))
          return [key, "waived" as const];
        // A clean snapshot stores "waived" only when the underlying check was "gap".
        // If its receipt expired or was removed, the live state returns to "gap".
        if (
          fromSnapshot &&
          state === "waived" &&
          !waived.has(dataCheck.parse(key))
        )
          return [key, "gap" as const];
        return [key, state];
      }),
    ),
  };
}

/** Apply each receipt only while its evidence still holds. */
export async function evaluateLiveQuality(
  db: ReaderDb,
  entry: StoredEntityChecks<ScoredEntity, ScoredTable>,
  ids: readonly string[],
  preloadedExceptions?: ReadonlyMap<string, RawQualityException[]>,
): Promise<StoredEvaluation[]> {
  if (!ids.length) return [];
  if (preloadedExceptions) {
    const rows = await entry.evaluate(db, ids);
    return rows.map((row) =>
      applyLiveExceptions(
        entry.entity,
        row,
        preloadedExceptions.get(qualityExceptionKey(entry.entity, row.id)) ??
          [],
      ),
    );
  }
  const [rows, exceptions] = await Promise.all([
    entry.evaluate(db, ids),
    loadExceptions(db, entry.entity, ids),
  ]);
  return rows.map((row) =>
    applyLiveExceptions(
      entry.entity,
      row,
      exceptions.filter((exception) => exception.entityId === row.id),
    ),
  );
}

/** Whether a record carries display-image overrides not captured in `DerivedDirtyTarget`. */
export const mediaOverrideExistsSql = (idExpr: SQL) => sql<boolean>`(
  EXISTS (SELECT 1 FROM "EntityImagePreference" dq_img_pref WHERE dq_img_pref."entityId" = ${idExpr})
  OR EXISTS (SELECT 1 FROM "EntityHiddenImage" dq_img_hidden WHERE dq_img_hidden."entityId" = ${idExpr})
)`;

/** Overlay `liveChecks` onto a published snapshot JSONB column, if declared. */
export function liveChecksOverlaySql(
  entry: StoredEntityChecks<ScoredEntity, ScoredTable>,
): SQL {
  const live = Object.entries(entry.liveChecks?.(entry.table) ?? {});
  return live.length
    ? sql` || jsonb_build_object(${sql.join(
        live.flatMap(([key, expression]) => [sql`${key}::text`, expression]),
        sql`, `,
      )})`
    : sql``;
}

/** Email snapshots published under history-hold must re-evaluate live if the switch turned off. */
export function historyHoldMismatchSql(
  kind: ScoredEntity,
  t: ScoredTable,
): SQL {
  if (kind !== "email") return sql`false`;
  const notApplicable = sqlEnumConstant(
    entityQualityCheckState,
    entityQualityCheckState.enum.not_applicable,
  );
  return sql`(NOT (${historyHeldEmailSql(getTableName(t))}) AND (${sql.join(
    heldHistoryChecks.map(
      (check) => sql`q.checks->>${check} = ${notApplicable}`,
    ),
    sql` OR `,
  )}))`;
}

/** Missing publications are unassessed, never synchronously repaired by a read. */
export async function loadPublishedQuality(
  db: ReaderDb,
  kind: ScoredEntity,
  ids: readonly string[],
  preloadedExceptions?: ReadonlyMap<string, RawQualityException[]>,
): Promise<StoredEvaluation[]> {
  if (!ids.length) return [];
  const entry = storedEntryFor(kind);
  const t = entry.table;
  const live = Object.entries(entry.liveChecks?.(t) ?? {});
  const overlay = liveChecksOverlaySql(entry);
  const querySnapshots = () =>
    unwrapDb(db).execute(
      sql`SELECT ${t.id}::text AS id, ${t.shortcode} AS shortcode,
      ${visibleQualityChecksSql(kind, t, sql`(CASE WHEN q.checks IS NULL THEN '{}'::jsonb ELSE q.checks${overlay} END)`)} AS checks
      FROM ${t} LEFT JOIN "QualitySnapshot" q ON q."entityId" = ${t.id} AND q.kind = ${kind} AND q."rulesVersion" = ${entry.rulesVersion}
      WHERE ${t.id} = ANY(${uuidArrayParam(ids)}) AND ${liveQualityRow(t)}`,
      "objects",
    );
  const [result, ownMap] = preloadedExceptions
    ? [await querySnapshots(), preloadedExceptions]
    : await Promise.all([
        querySnapshots(),
        loadExceptionsBatch(db, [{ kind, ids }]),
      ]);
  return publishedQualityRows.parse(result).map((row) => {
    const own = ownMap.get(qualityExceptionKey(kind, row.id)) ?? [];
    const checks = { ...row.checks };
    for (const exception of own) {
      if (
        live.some(([check]) => check === exception.check) &&
        checks[exception.check] === "gap" &&
        dataCheckExemptible[dataCheck.parse(exception.check)] &&
        exception.waitCurrent
      )
        checks[exception.check] = "waived";
    }
    return {
      ...row,
      checks: Object.fromEntries(
        dataChecksByEntity[kind].options.map((key) => [
          key,
          checks[key] ?? "not_applicable",
        ]),
      ),
      exceptions: own.map((exception) => dataException.parse(exception)),
    };
  });
}

export type QualityPublication = {
  entityId: string;
  kind: ScoredEntity;
  rulesVersion: number;
  checks: QualityEvaluation["checks"];
  researchWaits?: ResearchWait[];
  observedAt?: string;
};

export async function prepareQualityPublications(
  db: ReaderDb,
  kind: ScoredEntity,
  ids: readonly string[],
): Promise<QualityPublication[]> {
  const entry = storedEntryFor(kind);
  const [clock] = await unwrapDb(db).execute<{ at: string }>(
    sql`SELECT (clock_timestamp() AT TIME ZONE 'UTC')::text AS at`,
    "objects",
  );
  if (!clock)
    throw new Error("Quality publication could not read the database clock.");
  const observedAt = clock.at;
  // Loaders need not promise source-row order; publication comparisons do.
  return (await evaluateLiveQuality(db, entry, ids))
    .map((row) => ({
      entityId: row.id,
      kind,
      rulesVersion: entry.rulesVersion,
      checks: row.checks,
      researchWaits: row.researchWaits,
      observedAt,
    }))
    .sort((a, b) => a.entityId.localeCompare(b.entityId));
}

/** Publish changed check states, and remove absent/tombstoned outputs from the same page. */
export async function publishQualitySnapshots(
  db: ReaderDb,
  {
    kind,
    ids,
    rows,
    outdatedOnly = false,
  }: {
    outdatedOnly?: boolean;
    kind: ScoredEntity;
    ids: readonly string[];
    rows: readonly QualityPublication[];
  },
): Promise<readonly string[]> {
  if (!ids.length) return [];
  const observed = rows.flatMap((row) =>
    row.observedAt ? [{ id: row.entityId, at: row.observedAt }] : [],
  );
  const superseded = new Set(
    observed.length
      ? (
          await unwrapDb(db).execute<{ id: string }>(sql`
    SELECT q."entityId" AS id FROM "QualitySnapshot" q
    JOIN jsonb_to_recordset(${JSON.stringify(observed)}::jsonb) AS read(id uuid, at timestamp)
      ON q."entityId" = read.id
    WHERE q.kind = ${kind} AND q."computedAt" > read.at`)
        ).rows.map(({ id }) => id)
      : [],
  );
  const { table } = storedEntryFor(kind);
  const covered = ids.filter((id) => !superseded.has(id));
  if (!covered.length) return [];
  // A batch can prepare before a session writes its research outcome.
  // Use the current receipt when publishing the prepared check states.
  const researches = workQueueGapViews.some(
    (view) => view.entity === kind && view.family === "research",
  );
  const current = researches
    ? await loadExceptions(db, kind, covered, true)
    : [];
  // The switch can change after the checks were prepared.
  const held =
    kind === "email"
      ? new Set(
          (
            await unwrapDb(db).execute<{ id: string }>(sql`
        SELECT "Email".id FROM "Email"
        WHERE "Email".id = ANY(${uuidArrayParam(covered)}) AND ${historyHeldEmailSql()}`)
          ).rows.map(({ id }) => id),
        )
      : undefined;
  const settled = rows
    .filter((row) => !superseded.has(row.entityId))
    .map((row) => {
      const checks = { ...row.checks };
      for (const wait of row.researchWaits ?? []) checks[wait.check] = "gap";
      if (held?.has(row.entityId))
        for (const check of heldHistoryChecks) checks[check] = "not_applicable";
      const researchWaits = current.flatMap((exception) => {
        if (
          exception.entityId !== row.entityId ||
          !exception.waitCurrent ||
          !isResearchOutcome(exception.reason)
        )
          return [];
        const wait = dataException.parse(exception);
        if (checks[wait.check] !== "gap") return [];
        checks[wait.check] = "waived";
        return [wait];
      });
      return { ...row, checks, researchWaits };
    });
  const result = await unwrapDb(db).execute(
    sql`
    WITH input AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(settled)}::jsonb)
        AS r("entityId" uuid, kind text, "rulesVersion" integer, checks jsonb, "observedAt" timestamp)
    ), removed AS (
      DELETE FROM "QualitySnapshot" q WHERE ${!outdatedOnly} AND q.kind = ${kind} AND q."entityId" = ANY(${uuidArrayParam(covered)})
        -- A missing preparation row may predate a restore and a newer
          -- publication. Only remove a snapshot if the record is still gone.
        AND (NOT EXISTS (SELECT 1 FROM ${table} WHERE ${table.id}=q."entityId" AND ${liveQualityRow(table)})
          OR NOT EXISTS (SELECT 1 FROM "Entity" live WHERE live.id = q."entityId" AND ${notDeleted("live")}))
      RETURNING q."entityId"
    ), written AS (
      INSERT INTO "QualitySnapshot" ("entityId", kind, "rulesVersion", checks, "computedAt")
      SELECT r."entityId", r.kind, r."rulesVersion", r.checks, coalesce(r."observedAt", clock_timestamp() AT TIME ZONE 'UTC')
      FROM input r JOIN "Entity" live ON live.id = r."entityId" AND live.kind = r.kind
        AND ${notDeleted("live")} AND (NOT ${outdatedOnly} OR live."mergedIntoId" IS NULL)
      ON CONFLICT ("entityId") DO UPDATE SET
        kind = EXCLUDED.kind, "rulesVersion" = EXCLUDED."rulesVersion",
        checks = EXCLUDED.checks, "computedAt" = EXCLUDED."computedAt"
      WHERE "QualitySnapshot"."rulesVersion" <= EXCLUDED."rulesVersion"
        AND (NOT ${outdatedOnly} OR "QualitySnapshot"."rulesVersion" < EXCLUDED."rulesVersion")
        AND "QualitySnapshot"."computedAt" <= EXCLUDED."computedAt"
        AND ("QualitySnapshot".kind, "QualitySnapshot"."rulesVersion", "QualitySnapshot".checks)
        IS DISTINCT FROM (EXCLUDED.kind, EXCLUDED."rulesVersion", EXCLUDED.checks)
      RETURNING "entityId"
    ) SELECT "entityId" FROM written UNION ALL SELECT "entityId" FROM removed`,
    "objects",
  );
  const changed = writtenEntityRows.parse(result).map((row) => row.entityId);
  if (changed.length)
    await repositoryAfterCommit(
      db,
      invalidateQualityOverview,
      "observability.quality",
    );
  return changed;
}

/**
 * The checks each named record fails now, evaluated live without publishing
 * (a read never repairs a publication). A worklist reads its page through it
 * so a write that closed a gap drops the row before the next bulk cycle.
 */
export async function liveFailingChecks(
  db: ReaderDb,
  records: readonly { entity: string; shortcode: string }[],
): Promise<Map<string, Set<string>>> {
  const scored = records.flatMap((record) => {
    const entity = scoredEntities.find((kind) => kind === record.entity);
    return entity ? [{ entity, shortcode: record.shortcode }] : [];
  });
  if (!scored.length) return new Map();
  const identities = await unwrapDb(db).execute<{
    id: string;
    kind: string;
    shortcode: string;
  }>(sql`SELECT live.id::text, live.kind, live.shortcode FROM "Entity" live
    WHERE live.shortcode = ANY(${textArrayParam(scored.map((record) => record.shortcode))}) AND ${notDeleted("live")}`);
  const failing = new Map<string, Set<string>>();
  for (const kind of new Set(scored.map((record) => record.entity))) {
    const rows = identities.rows.filter((row) => row.kind === kind);
    const live = await prepareQualityPublications(
      db,
      kind,
      rows.map((row) => row.id),
    );
    for (const publication of live) {
      const shortcode = rows.find(
        (row) => row.id === publication.entityId,
      )?.shortcode;
      if (!shortcode) continue;
      failing.set(
        shortcode,
        new Set(
          Object.entries(publication.checks).flatMap(([check, state]) =>
            state === "gap" ? [check] : [],
          ),
        ),
      );
    }
  }
  return failing;
}
