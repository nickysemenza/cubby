import {
  dataCheck,
  dataCheckExemptible,
  dataChecksByEntity,
  dataException,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import {
  entityQualityCheckState,
  type EntityQualityCheckState,
} from "@cubby/schemas/data-quality-shape";
import { workQueueGapViews } from "@cubby/schemas/work-queue";
import { and, eq, getTableName, inArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { historyHeldEmailSql } from "~/server/db/computed/mail-history";
import {
  hasActiveJobTelemetry,
  recordDatabaseJobOutcomes,
} from "~/server/db/db-observability";
import { readColumns } from "~/server/db/derived-capture";
import {
  sweepMarker,
  tableDirtyCompute,
} from "~/server/db/derived-compute-names";
import {
  entityStoredDerivedDeclarations,
  type EntityStoredDerivedDeclaration,
  storedDerived,
} from "~/server/db/derived-declarations";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { invalidateQualityOverview } from "~/server/db/freshness/client";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  boundTransaction,
  isTransaction,
  parentTransactionDatabase,
  unwrapDb,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryAfterCommit,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { dataExceptionRecord } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  loadProductQualityPublicationHooks,
  loadWorkQualityPublicationHooks,
} from "~/server/entity-kernel/plugins";
import {
  isResearchOutcome,
  researchDuplicateReason,
  researchDistinctReason,
  researchWaitReasons,
} from "~/server/generic/data-quality/repo/exception-reasons";
import { liveQualityRow } from "~/server/generic/data-quality/repo/registry";
import type { ScoredTable } from "~/server/generic/data-quality/repo/registry";
import {
  receiptOutcomeSql,
  settleWriteReceipts,
} from "~/server/generic/derived/repo/write-receipts";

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
const publicationRows = z.array(
  z.object({
    entityId: z.string(),
    /** `owed` marks that a write receipt waits on a record of the page. */
    outcome: z.enum(["changed", "removed", "owed"]),
    /** What the publishing statement saw (`pg_snapshot`), on the `owed` row. */
    snapshot: z.string().nullable(),
  }),
);

type ReaderDb = Database | DrizzleTransaction;
export type StoredEvaluation = QualityEvaluation & {
  exceptions: z.infer<typeof dataException>[];
};

type ResearchWait = Pick<z.infer<typeof dataException>, "check">;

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

type QualityExceptionScope = {
  kind: ScoredEntity;
  ids: readonly string[];
};

type QualityDirtyChecks = {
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
        transitiveRead: false,
        transitiveOpen: false,
        narrowColumns: new Set<string>(),
      };
      if (!isRoot) state.transitiveRead = true;
      const cols = readColumns(input);
      if (cols === null) {
        if (!isRoot) state.transitiveOpen = true;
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
    // Only narrow tables explicitly audited in `entry.watchedColumns`; leave
    // all other tables unconditional so latent manifest omissions stay safe.
    const declaredWatched = entry.watchedColumns?.[table];
    if (declaredWatched && !state.transitiveOpen) {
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

export const qualityExceptionJsonSql = () => sql`json_build_object(
      'entityKind', ${dataExceptionRecord.entityKind},
      'entityId', ${dataExceptionRecord.entityId}::text,
      'check', ${dataExceptionRecord.check},
      'reason', ${dataExceptionRecord.reason},
      'note', ${dataExceptionRecord.note},
      'recordedAt', to_char(${dataExceptionRecord.updatedAt}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'waitCurrent', ${currentQualityException()}
    )`;

/** Scalar JSON subquery reading live `DataException` rows across scopes in one statement. */
export function exceptionsJsonSubquerySql(
  scopes: readonly QualityExceptionScope[],
): SQL {
  const predicate = exceptionsScopesWhere(scopes);
  if (!predicate) return sql`'[]'::json`;
  return sql`COALESCE((
    SELECT json_agg(${qualityExceptionJsonSql()})
    FROM "DataException"
    WHERE ${predicate}
  ), '[]'::json)`;
}

export function parseQualityExceptions(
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
  return parseQualityExceptions(rows);
}

function selectExceptions(
  db: ReaderDb,
  kind: ScoredEntity,
  ids: readonly string[],
  researchOnly = false,
) {
  return unwrapDb(db)
    .select({
      entityId: dataExceptionRecord.entityId,
      check: dataExceptionRecord.check,
      reason: dataExceptionRecord.reason,
      note: dataExceptionRecord.note,
      recordedAt:
        sql<string>`to_char(${dataExceptionRecord.updatedAt},'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`.as(
          "recordedAt",
        ),
      waitCurrent: currentQualityException().as("waitCurrent"),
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

async function loadExceptions(
  db: ReaderDb,
  kind: ScoredEntity,
  ids: readonly string[],
  researchOnly = false,
) {
  return ids.length ? selectExceptions(db, kind, ids, researchOnly) : [];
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
  const [rows, exceptions] = await Promise.all([
    entry.evaluate(db, ids),
    preloadedExceptions ??
      loadExceptionsBatch(db, [{ kind: entry.entity, ids }]),
  ]);
  return rows.map((row) =>
    applyLiveExceptions(
      entry.entity,
      row,
      exceptions.get(qualityExceptionKey(entry.entity, row.id)) ?? [],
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
  preloaded?: ReadonlyArray<[string, SQL<EntityQualityCheckState>]>,
): SQL {
  if (entry.liveChecksOverlay) {
    return sql` || ${entry.liveChecksOverlay(entry.table)}`;
  }
  const live =
    preloaded ?? Object.entries(entry.liveChecks?.(entry.table) ?? {});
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
  return sql`(NOT (${historyHeldEmailSql(getTableName(t))})
    AND q.checks->>'email_relevance_undecided' = ${notApplicable})`;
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
  const overlay = liveChecksOverlaySql(entry, live);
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

type QualityPublication = {
  entityId: string;
  kind: ScoredEntity;
  rulesVersion: number;
  checks: QualityEvaluation["checks"];
  researchWaits?: ResearchWait[];
  observedAt?: string;
  /** The transactions visible when exceptions were read (`pg_snapshot`). */
  observedSnapshot?: string;
};

export async function prepareQualityPublications(
  db: ReaderDb,
  kind: ScoredEntity,
  ids: readonly string[],
): Promise<QualityPublication[]> {
  if (!ids.length) return [];
  const entry = storedEntryFor(kind);
  const [clock] = await unwrapDb(db).execute<{ at: string }>(
    sql`SELECT (clock_timestamp() AT TIME ZONE 'UTC')::text AS at`,
    "objects",
  );
  if (!clock)
    throw new Error("Quality publication could not read the database clock.");
  type Exceptions = Awaited<ReturnType<typeof selectExceptions>>;
  const [rows, [source]] = await Promise.all([
    entry.evaluate(db, ids),
    unwrapDb(db).execute<{
      snapshot: string;
      exceptions: Exceptions;
    }>(
      sql`SELECT pg_current_snapshot()::text AS snapshot,
      coalesce(jsonb_agg(to_jsonb(e)), '[]'::jsonb) AS exceptions
    FROM (${selectExceptions(db, kind, ids)}) e`,
      "objects",
    ),
  ]);
  if (!source)
    throw new Error(
      "Quality publication could not read its exception snapshot.",
    );
  const exceptionsById = new Map<string, Exceptions>();
  for (const exception of source.exceptions) {
    const own = exceptionsById.get(exception.entityId);
    if (own) own.push(exception);
    else exceptionsById.set(exception.entityId, [exception]);
  }
  // Loaders need not promise source-row order; publication comparisons do.
  return rows
    .map((row) => {
      const { checks, exceptions } = applyLiveExceptions(
        kind,
        row,
        exceptionsById.get(row.id) ?? [],
      );
      const researchWaits = exceptions.flatMap(({ check, reason }) =>
        isResearchOutcome(reason) &&
        checks[check] === "waived" &&
        row.checks[check] === "gap"
          ? [{ check }]
          : [],
      );
      return {
        entityId: row.id,
        kind,
        rulesVersion: entry.rulesVersion,
        checks,
        researchWaits,
        observedAt: clock.at,
        observedSnapshot: source.snapshot,
      };
    })
    .sort((a, b) => a.entityId.localeCompare(b.entityId));
}

/**
 * What a publication did to each record of its page, for the write receipts
 * waiting on them. Read after it in its transaction, which holds every
 * snapshot row it tried to write, so the outcomes are final and a refused
 * publication takes them back.
 */
const publishedPage = (
  rows: readonly QualityPublication[],
  changed: readonly string[],
  removed: { ids: readonly string[]; snapshot: string | null },
) => sql`
  SELECT p."entityId", p."observedSnapshot", CASE
    WHEN p."entityId" = ANY(${uuidArrayParam(changed)}) THEN ${receiptOutcomeSql("changed")}
    WHEN q."computedAt" > p."observedAt" OR q."rulesVersion" > p."rulesVersion" THEN ${receiptOutcomeSql("superseded")}
    WHEN (q.kind, q."rulesVersion", q.checks) = (p.kind, p."rulesVersion", p.checks)
      AND EXISTS (SELECT FROM "Entity" live WHERE live.id = p."entityId"
        AND ${notDeleted("live")} AND live."mergedIntoId" IS NULL)
      THEN ${receiptOutcomeSql("unchanged")}
  END AS outcome
  FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
    AS p("entityId" uuid, kind text, "rulesVersion" integer, checks jsonb, "observedAt" timestamp, "observedSnapshot" pg_snapshot)
  JOIN "QualitySnapshot" q ON q."entityId" = p."entityId"
  UNION ALL
  SELECT id, ${removed.snapshot}::pg_snapshot, ${receiptOutcomeSql("removed")} FROM unnest(${uuidArrayParam(removed.ids)}) AS gone(id)`;

function recordQualityPublicationAfterCommit(
  db: ReaderDb,
  ids: readonly string[],
  changed: number,
) {
  const qualityAttempted = new Set(ids).size;
  return repositoryAfterCommit(db, async () => {
    recordDatabaseJobOutcomes({ qualityAttempted, qualityChanged: changed });
  });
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
  if (!isTransaction(db) && !boundTransaction(db))
    return repositoryTransactionDatabase(db, (tx) =>
      publishQualitySnapshots(tx, { kind, ids, rows, outdatedOnly }),
    );
  const observed = rows.flatMap((row) =>
    row.observedAt ? [{ id: row.entityId, at: row.observedAt }] : [],
  );
  const newer = observed.length
    ? (
        await unwrapDb(db).execute<{ id: string; owed: boolean }>(sql`
    SELECT q."entityId" AS id, EXISTS (
      SELECT FROM "DerivedWriteReceiptTarget" t WHERE t."entityId" = q."entityId"
    ) AS owed FROM "QualitySnapshot" q
    JOIN jsonb_to_recordset(${JSON.stringify(observed)}::jsonb) AS read(id uuid, at timestamp)
      ON q."entityId" = read.id
    WHERE q.kind = ${kind} AND q."computedAt" > read.at`)
      ).rows
    : [];
  const superseded = new Set(newer.map(({ id }) => id));
  const { table } = storedEntryFor(kind);
  // Only a managed transaction can enroll these counts at the outer commit.
  const measurePublication =
    hasActiveJobTelemetry() && parentTransactionDatabase(db) !== undefined;
  const covered = ids.filter((id) => !superseded.has(id));
  if (!covered.length) {
    if (newer.some(({ owed }) => owed))
      await settleWriteReceipts(
        db,
        publishedPage(rows, [], { ids: [], snapshot: null }),
      );
    await wakeAfterProductQualityPublication(
      db,
      kind,
      newer.map(({ id }) => id),
    );
    if (measurePublication)
      await recordQualityPublicationAfterCommit(db, ids, 0);
    return [];
  }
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
      for (const exception of current) {
        if (exception.entityId !== row.entityId || !exception.waitCurrent)
          continue;
        const wait = dataException.parse(exception);
        if (dataCheckExemptible[wait.check] && checks[wait.check] === "gap")
          checks[wait.check] = "waived";
      }
      return { ...row, checks };
    });
  const publicationInput = settled.map(
    ({ entityId, kind, rulesVersion, checks, observedAt }) => ({
      entityId,
      kind,
      rulesVersion,
      checks,
      observedAt,
    }),
  );
  // Hold FOR KEY SHARE on Email rows before publishing so concurrent
  // unrelated-Email compaction (which holds FOR UPDATE and hard-deletes
  // Email rows) cannot race with snapshot insertion and resurrect a deleted
  // QualitySnapshot. Other entity kinds are never hard-deleted by compaction
  // and rely on non-blocking concurrent soft-delete + sweep settlement.
  if (kind === "email" && covered.length > 0) {
    await unwrapDb(db).execute(sql`
      SELECT 1 FROM ${table}
      WHERE ${table.id} = ANY(${uuidArrayParam(covered)})
      ORDER BY ${table.id} ASC
      FOR KEY SHARE
    `);
  }
  const result = await unwrapDb(db).execute(
    sql`
    WITH input AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(publicationInput)}::jsonb)
        AS r("entityId" uuid, kind text, "rulesVersion" integer, checks jsonb, "observedAt" timestamp)
    ), removed AS (
      DELETE FROM "QualitySnapshot" q WHERE ${!outdatedOnly} AND q.kind = ${kind} AND q."entityId" = ANY(${uuidArrayParam(covered)})
        -- A missing preparation row may predate a restore and a newer
          -- publication. Only remove a snapshot if the record is still gone.
        AND (NOT EXISTS (SELECT 1 FROM ${table} WHERE ${table.id}=q."entityId" AND ${liveQualityRow(table)})
          OR NOT EXISTS (SELECT 1 FROM "Entity" live WHERE live.id = q."entityId"
            AND ${notDeleted("live")} AND live."mergedIntoId" IS NULL))
      RETURNING q."entityId"
    ), written AS (
      INSERT INTO "QualitySnapshot" ("entityId", kind, "rulesVersion", checks, "computedAt")
      SELECT r."entityId", r.kind, r."rulesVersion", r.checks, coalesce(r."observedAt", clock_timestamp() AT TIME ZONE 'UTC')
      FROM input r JOIN "Entity" live ON live.id = r."entityId" AND live.kind = r.kind
        AND ${notDeleted("live")} AND live."mergedIntoId" IS NULL
      WHERE EXISTS (
        SELECT 1 FROM ${table}
        WHERE ${table.id} = r."entityId" AND ${liveQualityRow(table)}
      )
      ON CONFLICT ("entityId") DO UPDATE SET
        kind = EXCLUDED.kind, "rulesVersion" = EXCLUDED."rulesVersion",
        checks = EXCLUDED.checks, "computedAt" = EXCLUDED."computedAt"
      WHERE "QualitySnapshot"."rulesVersion" <= EXCLUDED."rulesVersion"
        AND (NOT ${outdatedOnly} OR "QualitySnapshot"."rulesVersion" < EXCLUDED."rulesVersion")
        AND "QualitySnapshot"."computedAt" <= EXCLUDED."computedAt"
        AND ("QualitySnapshot".kind, "QualitySnapshot"."rulesVersion", "QualitySnapshot".checks)
        IS DISTINCT FROM (EXCLUDED.kind, EXCLUDED."rulesVersion", EXCLUDED.checks)
      RETURNING "entityId"
    ) SELECT "entityId", ${receiptOutcomeSql("changed")} AS outcome, NULL AS snapshot FROM written
      UNION ALL SELECT "entityId", ${receiptOutcomeSql("removed")}, NULL FROM removed
      UNION ALL (SELECT t."entityId", 'owed', pg_current_snapshot()::text FROM "DerivedWriteReceiptTarget" t
        WHERE t."entityId" = ANY(${uuidArrayParam(ids)}) LIMIT 1)`,
    "objects",
  );
  const outcomes = publicationRows.parse(result);
  const idsOf = (outcome: (typeof outcomes)[number]["outcome"]) =>
    outcomes.flatMap((row) => (row.outcome === outcome ? [row.entityId] : []));
  const written = idsOf("changed");
  const removed = idsOf("removed");
  const owed = outcomes.find((row) => row.outcome === "owed");
  if (owed)
    await settleWriteReceipts(
      db,
      publishedPage(
        [...settled, ...rows.filter((row) => superseded.has(row.entityId))],
        written,
        { ids: removed, snapshot: owed.snapshot },
      ),
    );
  const changed = [...written, ...removed];
  if (settled.length) {
    const { reconcilePublishedWorkPriorities } =
      await loadWorkQualityPublicationHooks();
    await reconcilePublishedWorkPriorities(
      unwrapDb(db),
      kind,
      settled.map(({ entityId }) => entityId),
    );
  }
  await wakeAfterProductQualityPublication(
    db,
    kind,
    rows.map(({ entityId }) => entityId),
  );
  if (changed.length)
    await repositoryAfterCommit(
      db,
      invalidateQualityOverview,
      "observability.quality",
    );
  if (measurePublication)
    await recordQualityPublicationAfterCommit(db, ids, changed.length);
  return changed;
}

async function wakeAfterProductQualityPublication(
  db: ReaderDb,
  kind: ScoredEntity,
  ids: readonly string[],
) {
  if (kind !== "product" || ids.length === 0) return;
  const { wakeCatalogOnQualityPublication } =
    await loadProductQualityPublicationHooks();
  await wakeCatalogOnQualityPublication(db, ids);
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
    const live = await evaluateLiveQuality(
      db,
      storedEntryFor(kind),
      rows.map((row) => row.id),
    );
    for (const { shortcode, checks } of live) {
      failing.set(
        shortcode,
        new Set(
          Object.entries(checks).flatMap(([check, state]) =>
            state === "gap" ? [check] : [],
          ),
        ),
      );
    }
  }
  return failing;
}
