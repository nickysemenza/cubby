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
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { historyHeldEmailSql } from "~/domains/email/server/repo/email-sql";
import type { Database, DrizzleTransaction } from "~/server/db";
import { invalidateQualityOverview } from "~/server/db/freshness/client";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryAfterCommit } from "~/server/db/repository-access.boundary";
import { dataExceptionRecord } from "~/server/db/retained-tables";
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
import type { QualityEvaluation, StoredEntityChecks } from "./stored-registry";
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
        inArray(dataExceptionRecord.entityId, [...ids]),
        inArray(dataExceptionRecord.check, [
          ...dataChecksByEntity[kind].options,
        ]),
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

/** Apply each receipt only while its evidence still holds. */
export async function evaluateLiveQuality(
  db: ReaderDb,
  entry: StoredEntityChecks<ScoredEntity, ScoredTable>,
  ids: readonly string[],
): Promise<StoredEvaluation[]> {
  if (!ids.length) return [];
  const [rows, exceptions] = await Promise.all([
    entry.evaluate(db, ids),
    loadExceptions(db, entry.entity, ids),
  ]);
  return rows.map((row) => {
    const own = exceptions.filter((exception) => exception.entityId === row.id);
    const recorded = own.map((exception) => dataException.parse(exception));
    const waived = new Set(
      recorded
        .filter(
          (e, index) => dataCheckExemptible[e.check] && own[index]?.waitCurrent,
        )
        .map((e) => e.check),
    );
    return {
      ...row,
      exceptions: recorded,
      researchWaits: recorded.filter(
        (e) =>
          isResearchOutcome(e.reason) &&
          waived.has(e.check) &&
          row.checks[e.check] === "gap",
      ),
      checks: Object.fromEntries(
        Object.entries(row.checks).map(([key, state]) => [
          key,
          state === "gap" && waived.has(dataCheck.parse(key))
            ? "waived"
            : state,
        ]),
      ),
    };
  });
}

/** Missing publications are unassessed, never synchronously repaired by a read. */
export async function loadPublishedQuality(
  db: ReaderDb,
  kind: ScoredEntity,
  ids: readonly string[],
): Promise<StoredEvaluation[]> {
  if (!ids.length) return [];
  const entry = storedEntryFor(kind);
  const t = entry.table;
  const live = Object.entries(entry.liveChecks?.(t) ?? {});
  const overlay = live.length
    ? sql` || jsonb_build_object(${sql.join(
        live.flatMap(([key, expression]) => [sql`${key}::text`, expression]),
        sql`, `,
      )})`
    : sql``;
  const [result, exceptions] = await Promise.all([
    unwrapDb(db).execute(
      sql`SELECT ${t.id}::text AS id, ${t.shortcode} AS shortcode,
      ${visibleQualityChecksSql(kind, t, sql`(CASE WHEN q.checks IS NULL THEN '{}'::jsonb ELSE q.checks${overlay} END)`)} AS checks
      FROM ${t} LEFT JOIN "QualitySnapshot" q ON q."entityId" = ${t.id} AND q.kind = ${kind} AND q."rulesVersion" = ${entry.rulesVersion}
      WHERE ${t.id} = ANY(${uuidArrayParam(ids)}) AND ${liveQualityRow(t)}`,
      "objects",
    ),
    loadExceptions(db, kind, ids),
  ]);
  return publishedQualityRows.parse(result).map((row) => {
    const own = exceptions.filter((exception) => exception.entityId === row.id);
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
