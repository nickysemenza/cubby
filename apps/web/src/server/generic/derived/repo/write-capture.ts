import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { derivedWriteOpSchema } from "~/server/db/derived-write-schema";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryAfterCommit,
  repositoryQueries as getDb,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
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
 * transaction-local, so a publish that fails takes it down with its savepoint;
 * one that succeeds turns capture back on for the rest of the transaction.
 * The literal statements let the driver bridge see the window
 * (`db-pg-tracing.ts`).
 */
export async function withoutDerivedCapture<T>(
  tx: RepositoryQueryInput,
  publish: () => Promise<T>,
): Promise<T> {
  await getDb(tx).execute(captureSetting("off"));
  const result = await publish();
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

const capturedRow = z.object({
  seq: z.coerce.number(),
  table: z.string(),
  op: derivedWriteOpSchema,
  ids: z.array(z.string()).nullable(),
  columns: z.array(z.string()).nullable(),
  previous: z.record(z.string(), z.array(z.string())).nullable(),
});
export type CapturedWrite = z.infer<typeof capturedRow>;

/** The oldest pending captured writes. */
export async function readCapturedWrites(
  db: Database,
  limit: number,
): Promise<CapturedWrite[]> {
  const { rows } = await getDb(db).execute<Record<string, unknown>>(sql`
    SELECT seq, "table", op, ids::text[] AS ids, columns, previous
    FROM "DerivedWrite" ORDER BY seq LIMIT ${limit}`);
  return z.array(capturedRow).parse(rows);
}

/** Forget exactly the captured writes a drain refreshed. */
export async function deleteCapturedWrites(
  db: Database,
  seqs: readonly number[],
): Promise<void> {
  if (!seqs.length) return;
  await getDb(db).execute(sql`
    DELETE FROM "DerivedWrite" WHERE seq = ANY(${columnArrayParam(seqs)})`);
}

export async function capturedWritesPending(db: Database): Promise<boolean> {
  const { rows } = await getDb(db).execute<{ pending: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM "DerivedWrite") AS pending`);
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
  return rows[0]?.holder === holder;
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
