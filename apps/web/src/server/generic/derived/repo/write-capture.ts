import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { clearDerivedDrainWake } from "~/server/db/db-pg-tracing";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
  sweepMarker,
  tableDirtyCompute,
} from "~/server/db/derived-write-schema";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryAfterCommit,
  repositoryQueries as getDb,
  repositoryTransactionDatabase,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { findPgError } from "~/server/errors/db-errors";
import type { DerivedWrite } from "~/server/generic/derived/repo/write-targets";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

const captureSetting = (value: "off" | "on") =>
  sql.raw(`SELECT set_config('cubby.derived_capture', '${value}', true)`);

const TABLE_PREFIX = tableDirtyCompute("");
const SWEEP_PREFIX = sweepMarker("");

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
export async function wakeDerivedDrain(): Promise<boolean> {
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
  const compute = tableDirtyCompute(write.table);
  await getDb(db).execute(sql`
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
    SELECT ${compute}, id, 'insert', clock_timestamp()
    FROM unnest(${uuidArrayParam(write.ids)}) AS id
    ON CONFLICT (compute, "entityId") DO UPDATE SET
      op = 'insert',
      columns = NULL,
      version = DEFAULT,
      "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt")`);
  await repositoryAfterCommit(
    db,
    async () => {
      await wakeDerivedDrain();
    },
    "derived.drain-wake",
  );
}

const SWEEP = sqlEnumConstant(derivedWriteOpSchema, "sweep");

/**
 * Hand one declaration to a keyset sweep. The coalesced marker keeps its
 * values stale until a sweep that started after `version` completes, so a
 * request a running sweep absorbs is not lost. When handed off from a drain,
 * pass `dirtyAt` from the triggering captured writes so freshness age is
 * preserved rather than reset to `clock_timestamp()`.
 */
export async function requestTargetSweep(
  db: Database,
  target: string,
  dirtyAt?: Date,
): Promise<void> {
  const dirtyAtSql = dirtyAt
    ? sql`${dirtyAt.toISOString()}::timestamptz`
    : sql`clock_timestamp()`;
  await getDb(db).execute(sql`
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
    VALUES (${sweepMarker(target)}, ${DERIVED_BROAD_ENTITY_ID}::uuid, ${SWEEP}, ${dirtyAtSql})
    ON CONFLICT (compute, "entityId") DO UPDATE SET
      op = ${SWEEP},
      version = DEFAULT,
      "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt")`);
  await enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "derived_target_sweep",
    target,
  });
}

/** The newest pending sweep marker's monotonic version of `target`. */
export async function latestSweepMarker(
  db: Database,
  target: string,
): Promise<number> {
  const { rows } = await getDb(db).execute<{ version: string | null }>(sql`
    SELECT coalesce(max(version), 0)::text AS version
    FROM "DerivedDirtyTarget"
    WHERE compute = ${sweepMarker(target)}`);
  return Number(rows[0]?.version ?? 0);
}

/** The oldest pending sweep marker's `dirtyAt` of `target`, preserving unserved age across dependent handoffs. */
export async function oldestSweepMarkerDirtyAt(
  db: Database,
  target: string,
): Promise<Date | undefined> {
  const { rows } = await getDb(db).execute<{ dirtyAt: Date | null }>(sql`
    SELECT min("dirtyAt")::timestamptz AS "dirtyAt"
    FROM "DerivedDirtyTarget"
    WHERE compute = ${sweepMarker(target)}
      AND op = ${SWEEP}`);
  const raw = rows[0]?.dirtyAt;
  return raw ? new Date(raw) : undefined;
}

/** Clear the sweep marker if no newer sweep request bumped its `version`. */
export async function settleSweepMarkers(
  db: Database,
  target: string,
  upTo: number,
): Promise<void> {
  if (upTo <= 0) return;
  await getDb(db).execute(sql`
    DELETE FROM "DerivedDirtyTarget"
    WHERE compute = ${sweepMarker(target)}
      AND version <= ${upTo}`);
}

const capturedRow = z.object({
  compute: z.string(),
  entityId: z.string(),
  version: z.coerce.string(),
  table: z.string(),
  op: derivedWriteOpSchema.exclude(["sweep"]),
  ids: z.array(z.string()).nullable(),
  columns: z.array(z.string()).nullable(),
  previous: z.record(z.string(), z.array(z.string())).nullable(),
  dirtyAt: z.coerce.date(),
});
export type CapturedWrite = z.infer<typeof capturedRow>;

/** Identity + monotonic version of one captured source row in `DerivedDirtyTarget`. */
export type CapturedSourceRow = Pick<
  CapturedWrite,
  "compute" | "entityId" | "version"
>;

/**
 * Thrown inside a publish transaction when a source-revision check or
 * non-blocking source-table advisory lock detects a concurrent write, rolling
 * back the publish savepoint cleanly with zero deadlock risk.
 */
export class StaleSourceRevision extends Error {
  constructor() {
    super("Derived source revision advanced before publication committed");
  }
}

/**
 * Advisory lock namespace shared with `derived_capture` SQL triggers:
 * triggers take `pg_advisory_xact_lock_shared(hashtext('cubby:derived-src:' || TG_TABLE_NAME))`
 * and publishers take non-blocking `pg_try_advisory_xact_lock(...)` in sorted
 * table order right before commit.
 */
export const DERIVED_SOURCE_LOCK_PREFIX = "cubby:derived-src:" as const;

/**
 * Acquire non-blocking exclusive transaction-scoped advisory locks for every
 * contributing source table in deterministic sorted order. Returns `false`
 * immediately (never blocking / never deadlocking) if any concurrent writer
 * holds the shared source-table advisory lock.
 */
export async function tryLockContributingSourceTables(
  tx: RepositoryQueryInput,
  fence: SourceRevisionFence,
): Promise<boolean> {
  const tables = fence.tableComputes
    .map((compute) =>
      compute.startsWith(TABLE_PREFIX)
        ? compute.slice(TABLE_PREFIX.length)
        : compute,
    )
    .sort();
  if (!tables.length) return true;
  const { rows } = await getDb(tx).execute<{ allAcquired: boolean }>(sql`
    SELECT bool_and(acquired) AS "allAcquired"
    FROM (
      SELECT pg_try_advisory_xact_lock(
        hashtext(${DERIVED_SOURCE_LOCK_PREFIX} || t.name)
      ) AS acquired
      FROM unnest(${textArrayParam(tables)}) WITH ORDINALITY AS t(name, ord)
      ORDER BY t.ord
    ) locked`);
  return rows[0]?.allAcquired === true;
}

/**
 * Post-write commit fence inside a publish transaction:
 * - `"full"`: acquires non-blocking exclusive xact advisory locks on every
 *   contributing source table (holding off concurrent source commits until this
 *   TX commits, with zero deadlock risk) and re-verifies `isSourceRevisionFresh`
 *   while holding them.
 * - `"drain_xmin"`: skips source-table advisory locks and locks
 *   `"DerivedDrain"` with `FOR SHARE NOWAIT` while re-verifying `xmin`.
 *   An uncommitted drain holding a row lock immediately raises `55P03`
 *   (`StaleSourceRevision`, zero deadlock risk); otherwise the shared lock
 *   holds off any drain acquire/renew until this publish commits (multiple
 *   sweeps share the lock without blocking each other).
 * - `"lease_only"`: no-op because the caller holds and renews the exclusive
 *   drain lease inside the publish transaction.
 * Throws `StaleSourceRevision` to roll back the publish savepoint if any check fails.
 */
export async function assertSourceRevisionCommitFence(
  tx: RepositoryQueryInput,
  fence: SourceRevisionFence,
): Promise<void> {
  if (fence.mode === "lease_only") return;
  if (fence.mode === "drain_xmin") {
    const currentDrainXmin = await readDrainRowXminForShareNowait(tx);
    if (currentDrainXmin !== fence.drainRowXmin) {
      throw new StaleSourceRevision();
    }
    return;
  }
  if (!(await tryLockContributingSourceTables(tx, fence))) {
    throw new StaleSourceRevision();
  }
  if (!(await isSourceRevisionFresh(tx, fence))) {
    throw new StaleSourceRevision();
  }
}

/**
 * Which source-revision checks guard a publish:
 * - `"full"` (default): full table digests, broad sentinels, captured rows, and
 *   non-blocking source-table advisory locks (plus optional `trackDrainXmin`).
 * - `"drain_xmin"`: only tracks `"DerivedDrain".xmin`, allowing uncontended
 *   sweeps to finish while source writes queue for the next drain.
 * - `"lease_only"`: no-op fence for sweeps holding and renewing the drain lease.
 */
export type SourceRevisionFenceMode = "full" | "drain_xmin" | "lease_only";

/**
 * Source-revision snapshot captured before `compute()` / `prepare()` so the
 * publish transaction can refuse stale values whenever a contributing source
 * row, its table's broad sentinel, an out-of-order commit, or (for non-drain
 * sweeps/rebuilds) a concurrent drain advanced while compute ran.
 */
export type SourceRevisionFence = {
  /** Which freshness checks apply to this fence. */
  readonly mode: SourceRevisionFenceMode;
  /** Exact captured source rows `(compute, entityId, version)` read before compute. */
  readonly capturedRows: readonly CapturedSourceRow[];
  /** Contributing `table:<TableName>` compute keys read by the declaration. */
  readonly tableComputes: readonly string[];
  /** Per-table deterministic `(entityId, version)` digest & row count observed before compute. */
  readonly tableDigests: Readonly<
    Record<string, { readonly count: string; readonly digest: string }>
  >;
  /** Per-table broad sentinel (`DERIVED_BROAD_ENTITY_ID`) version observed before compute (`"0"` if absent). */
  readonly broadSentinelVersions: Readonly<Record<string, string>>;
  /**
   * When set (for non-drain sweeps / full rebuilds), the `"DerivedDrain"` row's
   * `xmin` observed before compute (`null` if no row existed yet). Any change
   * proves a drain ran concurrently and may have deleted newer dirty rows.
   */
  readonly trackDrainXmin: boolean;
  readonly drainRowXmin: string | null;
};

/** Current monotonic versions of all active table-wide broad sentinel rows. */
export async function readBroadSentinelVersions(
  db: RepositoryQueryInput,
): Promise<ReadonlyMap<string, string>> {
  const { rows } = await getDb(db).execute<{
    compute: string;
    version: string;
  }>(sql`
    SELECT d.compute, d.version::text AS version
    FROM "DerivedDirtyTarget" d
    WHERE d.compute LIKE ${`${TABLE_PREFIX}%`}
      AND d."entityId" = ${DERIVED_BROAD_ENTITY_ID}::uuid
      AND d.op <> ${SWEEP}`);
  return new Map(rows.map((row) => [row.compute, row.version]));
}

async function readDrainRowXmin(
  db: RepositoryQueryInput,
): Promise<string | null> {
  const { rows } = await getDb(db).execute<{ xmin: string }>(sql`
    SELECT xmin::text AS xmin FROM "DerivedDrain" WHERE id = 1`);
  return rows[0]?.xmin ?? null;
}

async function readDrainRowXminForShareNowait(
  tx: RepositoryQueryInput,
): Promise<string | null> {
  try {
    const { rows } = await getDb(tx).execute<{ xmin: string }>(sql`
      SELECT xmin::text AS xmin FROM "DerivedDrain" WHERE id = 1 FOR SHARE NOWAIT`);
    return rows[0]?.xmin ?? null;
  } catch (error) {
    if (findPgError(error)?.code === "55P03") {
      throw new StaleSourceRevision();
    }
    throw error;
  }
}

/**
 * Capture the source-revision snapshot across all contributing source tables
 * (and any explicitly observed captured rows) before running `compute()` or
 * `prepare()` outside the publish transaction.
 */
export async function captureSourceRevisionFence(
  db: RepositoryQueryInput,
  contributingTables: readonly string[],
  capturedRows: readonly CapturedSourceRow[] = [],
  broadBaseline?: ReadonlyMap<string, string>,
  options: { mode?: SourceRevisionFenceMode; trackDrainXmin?: boolean } = {},
): Promise<SourceRevisionFence> {
  const mode: SourceRevisionFenceMode = options.mode ?? "full";
  if (mode === "lease_only") {
    return {
      mode,
      capturedRows: [],
      tableComputes: [],
      tableDigests: {},
      broadSentinelVersions: {},
      trackDrainXmin: false,
      drainRowXmin: null,
    };
  }
  if (mode === "drain_xmin") {
    return {
      mode,
      capturedRows: [],
      tableComputes: [],
      tableDigests: {},
      broadSentinelVersions: {},
      trackDrainXmin: true,
      drainRowXmin: await readDrainRowXmin(db),
    };
  }
  const trackDrainXmin = options.trackDrainXmin === true;
  const tableComputes = contributingTables.map(tableDirtyCompute);
  const tableComputeSet = new Set(tableComputes);
  const relevantCapturedRows = capturedRows.filter((row) =>
    tableComputeSet.has(row.compute),
  );
  const computes = [
    ...new Set([
      ...tableComputes,
      ...relevantCapturedRows.map((row) => row.compute),
    ]),
  ].sort();
  if (!computes.length) {
    return {
      mode,
      capturedRows: [],
      tableComputes: [],
      tableDigests: {},
      broadSentinelVersions: {},
      trackDrainXmin,
      drainRowXmin: trackDrainXmin ? await readDrainRowXmin(db) : null,
    };
  }
  const [{ rows }, drainRowXmin] = await Promise.all([
    getDb(db).execute<{
      compute: string;
      count: string;
      digest: string;
      broadVersion: string;
    }>(sql`
      SELECT
        d.compute,
        count(*)::text AS count,
        coalesce(
          md5(string_agg(d."entityId"::text || ':' || d.version::text, ',' ORDER BY d."entityId")),
          ''
        ) AS digest,
        coalesce(
          max(d.version) FILTER (WHERE d."entityId" = ${DERIVED_BROAD_ENTITY_ID}::uuid),
          0
        )::text AS "broadVersion"
      FROM "DerivedDirtyTarget" d
      WHERE d.compute = ANY(${textArrayParam(computes)})
        AND d.op <> ${SWEEP}
      GROUP BY d.compute`),
    trackDrainXmin ? readDrainRowXmin(db) : Promise.resolve(null),
  ]);
  const tableDigests: Record<string, { count: string; digest: string }> = {};
  const broadSentinelVersions: Record<string, string> = {};
  for (const compute of computes) {
    tableDigests[compute] = { count: "0", digest: "" };
    broadSentinelVersions[compute] = broadBaseline?.get(compute) ?? "0";
  }
  for (const row of rows) {
    tableDigests[row.compute] = { count: row.count, digest: row.digest };
    if (!broadBaseline) {
      broadSentinelVersions[row.compute] = row.broadVersion;
    } else {
      const baseline = broadBaseline.get(row.compute) ?? "0";
      broadSentinelVersions[row.compute] =
        BigInt(baseline) < BigInt(row.broadVersion)
          ? baseline
          : row.broadVersion;
    }
  }
  return {
    mode,
    capturedRows: relevantCapturedRows,
    tableComputes: computes,
    tableDigests,
    broadSentinelVersions,
    trackDrainXmin,
    drainRowXmin,
  };
}

/**
 * Inside a publish transaction, verify via lock-free MVCC reads (never locking
 * `DerivedDirtyTarget` ahead of domain tables, avoiding lock inversion with
 * `Recipe` and other source tables) that:
 * 1. No explicitly captured source row advanced past its observed `version`,
 * 2. No contributing table's broad sentinel advanced past its baseline,
 * 3. Every contributing table's exact `(entityId, version)` digest is unchanged
 *    (catching newly inserted narrow rows, previously absent broad sentinels,
 *    and out-of-order sequence commits such as v10 committing after v11), and
 * 4. For non-drain sweeps/rebuilds (`trackDrainXmin` or `"drain_xmin"` mode),
 *    no concurrent drain mutated `DerivedDrain` and deleted newer dirty rows
 *    during compute.
 */
export async function isSourceRevisionFresh(
  tx: RepositoryQueryInput,
  fence: SourceRevisionFence,
): Promise<boolean> {
  if (fence.mode === "lease_only") return true;
  if (fence.mode === "drain_xmin") {
    const currentDrainXmin = await readDrainRowXmin(tx);
    return currentDrainXmin === fence.drainRowXmin;
  }
  if (fence.trackDrainXmin) {
    const currentDrainXmin = await readDrainRowXmin(tx);
    if (currentDrainXmin !== fence.drainRowXmin) return false;
  }

  if (!fence.capturedRows.length && !fence.tableComputes.length) return true;

  if (fence.capturedRows.length > 0) {
    const seenRows = fence.capturedRows.map((row) => ({
      compute: row.compute,
      entityId: row.entityId,
      version: row.version,
    }));
    const { rows } = await getDb(tx).execute<{ stale: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1
        FROM "DerivedDirtyTarget" d
        JOIN jsonb_to_recordset(${JSON.stringify(seenRows)}::jsonb) AS seen(
          compute text,
          "entityId" uuid,
          version bigint
        )
          ON d.compute = seen.compute
         AND d."entityId" = seen."entityId"
        WHERE d.op <> ${SWEEP}
          AND d.version > seen.version
      ) AS stale`);
    if (rows[0]?.stale === true) return false;
  }

  if (fence.tableComputes.length > 0) {
    const { rows } = await getDb(tx).execute<{
      compute: string;
      count: string;
      digest: string;
      broadVersion: string;
    }>(sql`
      SELECT
        d.compute,
        count(*)::text AS count,
        coalesce(
          md5(string_agg(d."entityId"::text || ':' || d.version::text, ',' ORDER BY d."entityId")),
          ''
        ) AS digest,
        coalesce(
          max(d.version) FILTER (WHERE d."entityId" = ${DERIVED_BROAD_ENTITY_ID}::uuid),
          0
        )::text AS "broadVersion"
      FROM "DerivedDirtyTarget" d
      WHERE d.compute = ANY(${textArrayParam(fence.tableComputes)})
        AND d.op <> ${SWEEP}
      GROUP BY d.compute`);
    const currentByCompute = new Map(rows.map((row) => [row.compute, row]));
    for (const compute of fence.tableComputes) {
      const expected = fence.tableDigests[compute] ?? {
        count: "0",
        digest: "",
      };
      const expectedBroad = fence.broadSentinelVersions[compute] ?? "0";
      const current = currentByCompute.get(compute);
      const currentCount = current?.count ?? "0";
      const currentDigest = current?.digest ?? "";
      const currentBroad = current?.broadVersion ?? "0";
      if (BigInt(currentBroad) > BigInt(expectedBroad)) return false;
      if (currentCount !== expected.count || currentDigest !== expected.digest)
        return false;
    }
  }

  return true;
}

/** The oldest pending captured table dirty targets, ordered by numeric monotonic version. */
export async function readCapturedWrites(
  db: Database,
  limit: number,
): Promise<CapturedWrite[]> {
  const { rows } = await getDb(db).execute<Record<string, unknown>>(sql`
    SELECT
      d.compute,
      d."entityId"::text AS "entityId",
      d.version::text AS version,
      substr(d.compute, ${TABLE_PREFIX.length + 1}::integer) AS "table",
      d.op,
      CASE
        WHEN d."entityId" = ${DERIVED_BROAD_ENTITY_ID}::uuid THEN NULL
        ELSE ARRAY[d."entityId"::text]
      END AS ids,
      d.columns,
      d.previous,
      d."dirtyAt"::timestamptz AS "dirtyAt"
    FROM "DerivedDirtyTarget" d
    WHERE d.compute LIKE ${`${TABLE_PREFIX}%`}
      AND d.op <> ${SWEEP}
    ORDER BY d.version ASC
    LIMIT ${limit}`);
  return z.array(capturedRow).parse(rows);
}

const queueRow = z.object({
  compute: z.string(),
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
      SELECT compute, op = ${SWEEP} AS sweep, count(*) AS rows,
        floor(extract(epoch FROM now() - min("dirtyAt")) * 1000) AS "oldestAgeMs"
      FROM "DerivedDirtyTarget"
      WHERE compute LIKE ${`${TABLE_PREFIX}%`} OR op = ${SWEEP}
      GROUP BY 1, 2
      ORDER BY 4 DESC`),
    getDb(db).execute<{ draining: boolean }>(sql`
      SELECT holder IS NOT NULL AND "leasedUntil" > now() AS draining FROM "DerivedDrain"`),
  ]);
  const rows = z.array(queueRow).parse(queued);
  return {
    pending: rows
      .filter((row) => !row.sweep)
      .map(({ compute, rows: count, oldestAgeMs }) => ({
        table: compute.startsWith(TABLE_PREFIX)
          ? compute.slice(TABLE_PREFIX.length)
          : compute,
        rows: count,
        oldestAgeMs,
      })),
    sweeps: rows
      .filter((row) => row.sweep)
      .map(({ compute, rows: count, oldestAgeMs }) => ({
        target: compute.startsWith(SWEEP_PREFIX)
          ? compute.slice(SWEEP_PREFIX.length)
          : compute,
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
  const { rows } = await getDb(db).execute<{ compute: string }>(sql`
    SELECT compute FROM "DerivedDirtyTarget" WHERE op = ${SWEEP}
    GROUP BY compute HAVING min("dirtyAt") < now() - make_interval(secs => ${olderThanMs / 1000})`);
  return rows.map((row) =>
    row.compute.startsWith(SWEEP_PREFIX)
      ? row.compute.slice(SWEEP_PREFIX.length)
      : row.compute,
  );
}

/** How long a drain or escalated sweep that dies holding the lease blocks the next one. */
export const DRAIN_LEASE_MS = 5 * 60_000;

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

/**
 * Forget exactly the coalesced dirty rows a drain refreshed (only when their
 * monotonic `version` matches what the drain read), while holding the lease.
 */
export async function deleteCapturedWrites(
  db: Database,
  rows: readonly Pick<CapturedWrite, "compute" | "entityId" | "version">[],
  fence: (tx: Database) => Promise<void>,
): Promise<void> {
  if (!rows.length) return;
  const seen = rows.map((row) => ({
    compute: row.compute,
    entityId: row.entityId,
    version: row.version,
  }));
  await repositoryTransactionDatabase(db, async (tx) => {
    await fence(tx);
    await getDb(tx).execute(sql`
      DELETE FROM "DerivedDirtyTarget" d
      USING jsonb_to_recordset(${JSON.stringify(seen)}::jsonb) AS seen(
        compute text,
        "entityId" uuid,
        version bigint
      )
      WHERE d.compute = seen.compute
        AND d."entityId" = seen."entityId"
        AND d.version = seen.version`);
  });
}

export async function capturedWritesPending(db: Database): Promise<boolean> {
  const { rows } = await getDb(db).execute<{ pending: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM "DerivedDirtyTarget"
      WHERE compute LIKE ${`${TABLE_PREFIX}%`} AND op <> ${SWEEP}
    ) AS pending`);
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
 * Merge captured dirty targets into one refresh write per table: an insert or
 * delete counts as a creation (every input of the table reads it), and a
 * broad sentinel row marks the table broad.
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
