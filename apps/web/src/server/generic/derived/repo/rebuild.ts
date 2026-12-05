import { workQueueGapViews } from "@cubby/schemas/work-queue";
import { workQueueGapChecks } from "@cubby/schemas/work-queue-policy";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  entityStoredDerivedDeclarations,
  type EntityStoredDerivedDeclaration,
} from "~/server/db/derived-declarations";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { researchQualityGapWhere } from "~/server/db/quality-snapshot-schema";
import {
  repositoryBeforeCommit,
  repositoryQueries as getDb,
  repositoryTransactionDatabase,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  computedDecision,
  validateComputedResult,
  type DerivedComputed,
} from "~/server/generic/derived/repo/compute";
import type { SnapshotCursor } from "~/server/generic/derived/repo/snapshot-state";
import {
  DERIVED_SNAPSHOT_KEY,
  DERIVED_SNAPSHOT_PASS,
} from "~/server/generic/derived/repo/snapshot-state";
import { memberRunIdSql } from "~/server/kernel/pass-timing";
import {
  PASS_MEMBER_KEY,
  promotedPassCursorSql,
} from "~/server/kernel/pass-timing";
import { quietHoursWaitCause } from "~/server/kernel/quiet-hours";

const HISTORY_KEY = "history";
const RESTART_KEY = "restartCursor";

const nextCycleSql = (cursor: SQL) => sql`jsonb_build_object(
  ${HISTORY_KEY}::text, coalesce(${cursor}->${HISTORY_KEY}::text, '[]'::jsonb),
  'durationsMs', coalesce(${cursor}->'durationsMs', '[]'::jsonb),
  'cleanAt', ${cursor}->'cleanAt', 'failures', coalesce(${cursor}->'failures', '0'::jsonb))`;

const phases = ["facts", "quality", "search", "diagnostics"] as const;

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
  const result = await getDb(db).execute<{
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
    ORDER BY source.id LIMIT ${limit}`);
  return result.rows.map((row) => row.id);
}

type ResearchRevision = { id: string; revision: string };

/** Give edited records with a published Research gap one bounded page. */
export async function enumerateEditedResearch(
  db: Database,
  declarations: readonly EntityStoredDerivedDeclaration[],
  limit: number,
) {
  const candidates = workQueueGapViews.flatMap((view) => {
    if (view.family !== "research") return [];
    const declaration = declarations.find(
      (entry) => entry.compute === `quality.${view.entity}`,
    );
    if (!declaration) return [];
    return [
      sql`SELECT p.id, p."updatedAt"::text AS revision, ${declaration.target}::text AS target
      FROM (
        SELECT q."entityId", q."computedAt", q.checks
        FROM "QualitySnapshot" q
        WHERE q.kind = ${view.entity}
          AND ${researchQualityGapWhere(sql`q.kind`, sql`q.checks`)}
        OFFSET 0
      ) q
      JOIN ${sql.identifier(declaration.table)} p ON p.id = q."entityId"
      JOIN "Entity" identity ON identity.id = p.id AND identity.kind = ${view.entity}
      WHERE p."updatedAt" > q."computedAt"
        AND ${notDeleted("identity")} AND identity."mergedIntoId" IS NULL
        AND EXISTS (SELECT FROM unnest(${textArrayParam(workQueueGapChecks(view))}) AS field
          WHERE q.checks->>field = ${"gap"})`,
    ];
  });
  if (!candidates.length) return null;
  const { rows } = await getDb(db).execute<
    ResearchRevision & { target: string }
  >(sql`
    SELECT * FROM (${sql.join(candidates, sql` UNION ALL `)}) edited
    ORDER BY revision, id LIMIT ${limit}`);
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
    JOIN "QualitySnapshot" q ON q."entityId" = p.id AND q.kind = ${declaration.entity}
    JOIN "Entity" identity ON identity.id = p.id
    WHERE ${notDeleted("identity")} AND identity."mergedIntoId" IS NULL AND q."computedAt" < seen.revision`);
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

/** Whether the singleton bulk pass is still owed. */
export async function rebuildActive(db: Database): Promise<boolean> {
  const result = await getDb(db).execute<{
    active: boolean;
  }>(sql`SELECT EXISTS (
    SELECT 1 FROM "Pass" WHERE name = ${DERIVED_SNAPSHOT_PASS} AND key = ${DERIVED_SNAPSHOT_KEY}
      AND "doneAt" IS NULL AND "cancelledAt" IS NULL) AS active`);
  return result.rows[0]?.active ?? false;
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

let rebuildInputs: Map<string, Set<string> | null> | undefined;

/** Only declared inputs of a bulk computation can owe a new snapshot. */
export async function requestSnapshotForWrite(
  db: Database,
  table: string,
  columns: readonly string[],
  created: boolean,
  onQueued: (tx: RepositoryQueryInput) => Promise<void>,
) {
  if (!rebuildInputs) {
    rebuildInputs = new Map();
    for (const entry of rebuildDeclarations()) {
      for (const input of entry.inputs) {
        const known = rebuildInputs.get(input.table);
        if (known === null) continue;
        rebuildInputs.set(
          input.table,
          input.columns ? new Set([...(known ?? []), ...input.columns]) : null,
        );
      }
    }
  }
  const fields = rebuildInputs.get(table);
  if (
    fields === undefined ||
    (!created && fields && !columns.some((column) => fields.has(column)))
  )
    return;
  await repositoryBeforeCommit(
    db,
    async (tx) => {
      if (await enqueueRebuild(tx, { force: false }, true)) await onQueued(tx);
    },
    { phase: "publication", key: DERIVED_SNAPSHOT_PASS },
  );
}

async function enqueueRebuild(
  db: RepositoryQueryInput,
  options: { force?: boolean; runId?: string },
  coalesce = false,
) {
  const force = options.force ?? true;
  const keepsRetry = sql`"Pass"."doneAt" IS NULL AND "Pass"."cancelledAt" IS NULL
    AND NOT ${force} AND ("Pass"."transientFailures" > 0
      OR "Pass".attempts >= "Pass"."maxAttempts")`;
  const promote = (cursor: SQL) =>
    force ? promotedPassCursorSql(cursor) : cursor;
  const changed = await getDb(db).execute<{
    key: string;
  }>(sql`INSERT INTO "Pass" (name, key, "runId", cursor,"waitCause")
    VALUES (${DERIVED_SNAPSHOT_PASS}, ${DERIVED_SNAPSHOT_KEY}, ${options.runId ?? null}::uuid, ${promote(sql`'{}'::jsonb`)},${quietHoursWaitCause(sql`now()::timestamp`, sql`NOT ${force} AND NOT ${memberRunIdSql(sql`${options.runId ?? null}::uuid`)}`)})
    ON CONFLICT (name, key) DO UPDATE SET
      "admittedAt" = CASE WHEN ${force} THEN now() WHEN "Pass"."doneAt" IS NULL AND "Pass"."cancelledAt" IS NULL THEN "Pass"."admittedAt" END,
      cursor = ${promote(sql`(CASE
        WHEN "Pass"."doneAt" IS NOT NULL OR "Pass"."cancelledAt" IS NOT NULL
          THEN ${nextCycleSql(sql`"Pass".cursor`)}
        WHEN NOT ${force} AND "Pass".cursor->>'startedAt' IS NOT NULL
          THEN "Pass".cursor || jsonb_build_object(${RESTART_KEY}::text, '{}'::jsonb)
        ELSE "Pass".cursor END)`)},
      "runId" = coalesce(excluded."runId", "Pass"."runId"), "doneAt" = NULL, "cancelledAt" = NULL,
      attempts = CASE WHEN ${keepsRetry} THEN "Pass".attempts ELSE 0 END,
      "transientFailures" = CASE WHEN ${keepsRetry} THEN "Pass"."transientFailures" ELSE 0 END,
      "waitCause" = CASE WHEN ${keepsRetry} THEN "Pass"."waitCause" WHEN "Pass"."admittedAt" IS NULL OR "Pass"."doneAt" IS NOT NULL OR "Pass"."cancelledAt" IS NOT NULL THEN excluded."waitCause" END,
      "lastError" = CASE WHEN ${keepsRetry} THEN "Pass"."lastError" END,
      "availableAt" = CASE WHEN ${keepsRetry} THEN "Pass"."availableAt"
        WHEN "Pass"."doneAt" IS NULL AND "Pass"."cancelledAt" IS NULL THEN least("Pass"."availableAt", now())
        ELSE now() END,
      "updatedAt" = now()
      ${
        coalesce
          ? sql`WHERE "Pass"."doneAt" IS NOT NULL OR "Pass"."cancelledAt" IS NOT NULL OR
        ("Pass".cursor->>'startedAt' IS NOT NULL AND NOT "Pass".cursor ? ${RESTART_KEY})`
          : sql``
      }
      RETURNING key`);
  return changed.rows.length > 0;
}

/**
 * Save preparation attempts under the live Pass so isolate deaths remain
 * resumable. It writes only the Pass row, so it fences the claim without the
 * household write gate.
 */
export async function recordSnapshotCursor(
  db: Database,
  claim: { fence(tx: Database): Promise<void> },
  cursor: SnapshotCursor,
): Promise<void> {
  await repositoryTransactionDatabase(db, async (tx) => {
    await claim.fence(tx);
    await getDb(tx)
      // New snapshot requests and promotions may arrive while a page prepares.
      .execute(sql`UPDATE "Pass" SET cursor = ${JSON.stringify(cursor)}::jsonb
        || jsonb_strip_nulls(jsonb_build_object(
          ${PASS_MEMBER_KEY}::text, cursor->${PASS_MEMBER_KEY},
          ${RESTART_KEY}::text, cursor->${RESTART_KEY}))
      WHERE name = ${DERIVED_SNAPSHOT_PASS} AND key = ${DERIVED_SNAPSHOT_KEY}`);
  });
}

/** Keep the just-finished cycle's coverage when the kernel installs a pending restart. */
export async function carrySnapshotHistoryIntoRestart(
  db: Database,
  cursor: SnapshotCursor,
): Promise<void> {
  await getDb(db).execute(sql`UPDATE "Pass"
    SET cursor = jsonb_set(cursor, ARRAY[${RESTART_KEY}]::text[],
      ${nextCycleSql(sql`(${JSON.stringify(cursor)}::jsonb)`)})
    WHERE name = ${DERIVED_SNAPSHOT_PASS} AND key = ${DERIVED_SNAPSHOT_KEY}
      AND cursor ? ${RESTART_KEY}`);
}

/** Isolate failed publication and its queued effects in the page's savepoint. */
export function publishSnapshotPage<T>(
  db: Database,
  publish: (tx: Database) => Promise<T>,
): Promise<T> {
  return repositoryTransactionDatabase(db, publish);
}
