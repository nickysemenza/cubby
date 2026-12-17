import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { clearDerivedDrainWake } from "~/server/db/db-pg-tracing";
import {
  derivedWriteOpSchema,
  sweepMarker,
} from "~/server/db/derived-write-schema";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryAfterCommit,
  repositoryQueries as getDb,
  repositoryTransactionDatabase,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import type { DerivedWrite } from "~/server/generic/derived/repo/write-targets";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

const captureSetting = (value: "off" | "on") =>
  sql.raw(`SELECT set_config('cubby.derived_capture', '${value}', true)`);

/**
 * Run a derived publisher's writes with capture off: what they change reaches
 * its dependents through `dependsOn`, not another drain. The setting is
 * transaction-local and turned back on after the publish, whether it
 * succeeds or throws to a caller that carries on in the same transaction.
 * The literal statements let the driver bridge see the window
 * (`db-pg-tracing.ts`).
 */
export async function withoutDerivedCapture<T>(
  tx: RepositoryQueryInput,
  publish: () => Promise<T>,
): Promise<T> {
  await getDb(tx).execute(captureSetting("off"));
  let result: T;
  try {
    result = await publish();
  } catch (error) {
    // An aborted transaction refuses the reset, but it cannot commit either,
    // and a rollback to a savepoint restores the setting itself.
    await getDb(tx)
      .execute(captureSetting("on"))
      .catch(() => undefined);
    throw error;
  }
  await getDb(tx).execute(captureSetting("on"));
  return result;
}

/** Ask for the drain; a running drain rechecks after it releases its lease. */
async function wakeDerivedDrain(): Promise<boolean> {
  return enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "derived_drain",
  });
}

/**
 * Record a refresh owed without a write, for a repair that found values its
 * own earlier writes left behind: the drain treats it as the rows' creation.
 */
export async function requestDerivedRefresh(
  db: Database,
  write: { table: string; ids: readonly string[] },
): Promise<void> {
  if (!write.ids.length) return;
  await getDb(db).execute(sql`
    INSERT INTO "DerivedWrite" ("table", op, ids)
    VALUES (${write.table}, 'insert', ${uuidArrayParam(write.ids)})`);
  await repositoryAfterCommit(
    db,
    async () => {
      await wakeDerivedDrain();
    },
    "derived.drain-wake",
  );
}

const SWEEP = sqlEnumConstant(derivedWriteOpSchema, "sweep");

/** The `DerivedWrite` table name under which a pending sweep of `target` waits. */

/**
 * Hand one declaration to a keyset sweep. The marker keeps its values stale
 * until a sweep that started after it completes, so a request a running
 * sweep absorbs is not lost.
 */
export async function requestTargetSweep(
  db: Database,
  target: string,
): Promise<void> {
  await getDb(db).execute(sql`
    INSERT INTO "DerivedWrite" ("table", op) VALUES (${sweepMarker(target)}, ${SWEEP})`);
  await enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "derived_target_sweep",
    target,
  });
}

/** The newest pending sweep marker of `target`, which a starting sweep covers. */
export async function latestSweepMarker(
  db: Database,
  target: string,
): Promise<number> {
  const { rows } = await getDb(db).execute<{ seq: string | null }>(sql`
    SELECT max(seq)::text AS seq FROM "DerivedWrite" WHERE "table" = ${sweepMarker(target)}`);
  return Number(rows[0]?.seq ?? 0);
}

/** Clear the markers a completed sweep covered; newer ones wait for the next sweep. */
export async function settleSweepMarkers(
  db: Database,
  target: string,
  upTo: number,
): Promise<void> {
  await getDb(db).execute(sql`
    DELETE FROM "DerivedWrite" WHERE "table" = ${sweepMarker(target)} AND seq <= ${upTo}`);
}

const capturedRow = z.object({
  seq: z.coerce.number(),
  table: z.string(),
  op: derivedWriteOpSchema.exclude(["sweep"]),
  ids: z.array(z.string()).nullable(),
  columns: z.array(z.string()).nullable(),
  previous: z.record(z.string(), z.array(z.string())).nullable(),
  createdAt: z.coerce.date(),
});
export type CapturedWrite = z.infer<typeof capturedRow>;

/** The oldest pending captured writes. */
export async function readCapturedWrites(
  db: Database,
  limit: number,
): Promise<CapturedWrite[]> {
  const { rows } = await getDb(db).execute<Record<string, unknown>>(sql`
    SELECT seq, "table", op, ids::text[] AS ids, columns, previous, "createdAt"
    FROM "DerivedWrite" WHERE op <> ${SWEEP} ORDER BY seq LIMIT ${limit}`);
  return z.array(capturedRow).parse(rows);
}

const queueRow = z.object({
  table: z.string(),
  sweep: z.boolean(),
  rows: z.coerce.number(),
  oldestAgeMs: z.coerce.number(),
});

/** What waits on the derived drain now: captured writes by table, sweeps by target, and whether a drain holds the lease. */
export async function readDerivedQueue(db: Database): Promise<{
  pending: { table: string; rows: number; oldestAgeMs: number }[];
  sweeps: { target: string; requests: number; oldestAgeMs: number }[];
  draining: boolean;
}> {
  const [{ rows: queued }, { rows: lease }] = await Promise.all([
    getDb(db).execute<Record<string, unknown>>(sql`
      SELECT "table", op = ${SWEEP} AS sweep, count(*) AS rows,
        floor(extract(epoch FROM now() - min("createdAt")) * 1000) AS "oldestAgeMs"
      FROM "DerivedWrite" GROUP BY 1, 2 ORDER BY 4 DESC`),
    getDb(db).execute<{ draining: boolean }>(sql`
      SELECT holder IS NOT NULL AND "leasedUntil" > now() AS draining FROM "DerivedDrain"`),
  ]);
  const rows = z.array(queueRow).parse(queued);
  const marker = sweepMarker("");
  return {
    pending: rows
      .filter((row) => !row.sweep)
      .map(({ table, rows: count, oldestAgeMs }) => ({
        table,
        rows: count,
        oldestAgeMs,
      })),
    sweeps: rows
      .filter((row) => row.sweep)
      .map(({ table, rows: count, oldestAgeMs }) => ({
        target: table.slice(marker.length),
        requests: count,
        oldestAgeMs,
      })),
    draining: Boolean(lease[0]?.draining),
  };
}

/** Targets whose oldest sweep request has waited longer than `olderThanMs`. */
export async function overdueSweepTargets(
  db: Database,
  olderThanMs: number,
): Promise<string[]> {
  const marker = sweepMarker("");
  const { rows } = await getDb(db).execute<{ table: string }>(sql`
    SELECT "table" FROM "DerivedWrite" WHERE op = ${SWEEP}
    GROUP BY "table" HAVING min("createdAt") < now() - make_interval(secs => ${olderThanMs / 1000})`);
  return rows.map((row) => row.table.slice(marker.length));
}

/** The drain's lease lapsed and another drain may hold it: stop without publishing. */
export class DrainLeaseLost extends Error {
  constructor() {
    super("Derived drain lease lapsed");
  }
}

/**
 * Inside a publish transaction, prove the lease is still this drain's and
 * extend it. The row lock holds off a would-be successor until the publish
 * commits, so a drain whose lease lapsed can never overwrite a newer result.
 */
export async function renewDrainLease(
  tx: RepositoryQueryInput,
  holder: string,
  leaseMs: number,
): Promise<void> {
  const { rows } = await getDb(tx).execute<{ holder: string }>(sql`
    UPDATE "DerivedDrain" SET "leasedUntil" = now() + ${leaseMs} * interval '1 millisecond'
    WHERE id = 1 AND holder = ${holder}::uuid AND "leasedUntil" > now()
    RETURNING holder::text`);
  if (!rows.length) throw new DrainLeaseLost();
}

/** Forget exactly the captured writes a drain refreshed, while it holds the lease. */
export async function deleteCapturedWrites(
  db: Database,
  seqs: readonly number[],
  fence: (tx: Database) => Promise<void>,
): Promise<void> {
  if (!seqs.length) return;
  await repositoryTransactionDatabase(db, async (tx) => {
    await fence(tx);
    await getDb(tx).execute(sql`
    DELETE FROM "DerivedWrite" WHERE seq = ANY(${columnArrayParam(seqs)})`);
  });
}

export async function capturedWritesPending(db: Database): Promise<boolean> {
  const { rows } = await getDb(db).execute<{ pending: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM "DerivedWrite" WHERE op <> ${SWEEP}) AS pending`);
  return rows[0]?.pending === true;
}

/**
 * Take the single drain lease, or report that another drain holds it. A lease
 * outlives a drain that dies holding it by at most `leaseMs`.
 */
export async function acquireDrainLease(
  db: Database,
  holder: string,
  leaseMs: number,
): Promise<boolean> {
  const { rows } = await getDb(db).execute<{ holder: string }>(sql`
    INSERT INTO "DerivedDrain" (id, holder, "leasedUntil")
    VALUES (1, ${holder}::uuid, now() + ${leaseMs} * interval '1 millisecond')
    ON CONFLICT (id) DO UPDATE SET holder = EXCLUDED.holder, "leasedUntil" = EXCLUDED."leasedUntil"
    WHERE "DerivedDrain"."leasedUntil" IS NULL OR "DerivedDrain"."leasedUntil" < now()
    RETURNING holder::text`);
  const acquired = rows[0]?.holder === holder;
  if (acquired) clearDerivedDrainWake();
  return acquired;
}

export async function releaseDrainLease(
  db: Database,
  holder: string,
): Promise<void> {
  await getDb(db).execute(sql`
    UPDATE "DerivedDrain" SET holder = NULL, "leasedUntil" = NULL
    WHERE id = 1 AND holder = ${holder}::uuid`);
}

/**
 * Merge captured writes into one refresh write per table: an insert or
 * delete counts as a creation (every input of the table reads it), and a
 * statement too large to list its rows marks the table broad.
 */
export function mergeCapturedWrites(rows: readonly CapturedWrite[]): {
  writes: DerivedWrite[];
  broadTables: string[];
} {
  const byTable = new Map<
    string,
    {
      ids: Set<string>;
      columns: Set<string>;
      created: boolean;
      broad: boolean;
      previous: Map<string, Set<string>>;
    }
  >();
  for (const row of rows) {
    const entry = byTable.get(row.table) ?? {
      ids: new Set<string>(),
      columns: new Set<string>(),
      created: false,
      broad: false,
      previous: new Map<string, Set<string>>(),
    };
    byTable.set(row.table, entry);
    if (row.ids === null) entry.broad = true;
    for (const id of row.ids ?? []) entry.ids.add(id);
    for (const column of row.columns ?? []) entry.columns.add(column);
    if (row.op !== "update") entry.created = true;
    for (const [column, values] of Object.entries(row.previous ?? {})) {
      const seen = entry.previous.get(column) ?? new Set<string>();
      for (const value of values) seen.add(value);
      entry.previous.set(column, seen);
    }
  }
  const writes: DerivedWrite[] = [];
  const broadTables: string[] = [];
  for (const [table, entry] of byTable) {
    if (entry.broad) broadTables.push(table);
    writes.push({
      table,
      ids: [...entry.ids],
      columns: [...entry.columns],
      created: entry.created,
      previous: Object.fromEntries(
        [...entry.previous].map(([column, values]) => [column, [...values]]),
      ),
    });
  }
  return { writes, broadTables };
}
