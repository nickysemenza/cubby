import { parseEntityId, type ShipmentId } from "@cubby/schemas/identifiers";
import { SHIPMENT_IDENTITY_PERIOD_DAYS } from "@cubby/schemas/shipment-fields";
import { and, eq, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";

import {
  shipmentIdentityCandidatesSql,
  shipmentIdentityWindowSql,
  shipmentTrackingKeySql,
  shipmentTrackingRefsSql,
} from "~/domains/shipment/server/repo/shipment-identity-sql";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  repositoryTransaction,
  repositoryTryEnrollBeforeCommitValidation,
  type RepositoryQueryClient,
  type RepositoryQueryInput,
  type RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";
import { shipment, shipmentObservation } from "~/server/db/schema";
import {
  insertPayloadWithIdentity,
  type EntityPayloadValues,
} from "~/server/entity-kernel/repo/entity-identity-writer";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

export type ShipmentIdentityTx =
  | RepositoryQueryInput
  | Pick<RepositoryQueryClient, "execute">;

export const SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT =
  "Shipment_lock_set_incomplete" as const;
export const SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT =
  "Shipment_tracking_period_check" as const;
export const SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT =
  "Shipment_tracking_period_unique" as const;

const SHIPMENT_IDENTITY_VALIDATION_KEY = "shipment-tracking-period-identity";

function executableOf(
  tx: ShipmentIdentityTx,
): Pick<RepositoryQueryClient, "execute"> {
  return "execute" in tx ? tx : repositoryQueries(tx);
}

function isRepositoryTransaction(
  client: RepositoryQueryClient,
): client is RepositoryQueryTransaction {
  return "rollback" in client;
}

/**
 * Ensure `"Shipment"` / `"ShipmentObservation"` DML, identity locking,
 * tracking-key sync, and deferred identity validation execute inside one
 * transaction so advisory locks hold through commit and validation failures
 * roll back atomically. Existing transactions (including transaction-bound
 * `Database` handles) join directly; pooled handles open `repositoryTransaction`.
 */
function inShipmentWriteTransaction<T>(
  db: RepositoryQueryInput,
  run: (tx: RepositoryQueryTransaction) => Promise<T>,
): Promise<T> {
  if ("rollback" in db) return run(db);
  const client = repositoryQueries(db);
  if (isRepositoryTransaction(client)) return run(client);
  return repositoryTransaction(db, run);
}

/* -------------------------------------------------------------------------- */
/* PostgreSQL-compatible error constructors                                   */
/* -------------------------------------------------------------------------- */

/**
 * Matches `RAISE EXCEPTION 'Shipment per-key lock set is incomplete'
 * USING ERRCODE = 'P0001', CONSTRAINT = 'Shipment_lock_set_incomplete', DETAIL = ...`
 * from `shipment_identity_lock()`, so `missingShipmentLockKeys()` in
 * `evidence.ts` retries cleanly.
 */
export function createShipmentLockSetIncompleteError(
  missingKeys: readonly string[],
): Error & {
  code: "P0001";
  constraint: typeof SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT;
  detail: string;
  severity: "ERROR";
  cause: Error & {
    code: "P0001";
    constraint: typeof SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT;
    detail: string;
    severity: "ERROR";
  };
} {
  const detail = missingKeys.join("\n");
  const message = "Shipment per-key lock set is incomplete";
  const pgProps = {
    code: "P0001" as const,
    constraint: SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT,
    detail,
    severity: "ERROR" as const,
  };
  const cause = Object.assign(new Error(message), pgProps);
  return Object.assign(new Error(message, { cause }), {
    name: "ShipmentLockSetIncompleteError",
    ...pgProps,
    cause,
  });
}

/**
 * Matches `ERRCODE = '23514', CONSTRAINT = 'Shipment_tracking_period_check'`
 * from `shipment_identity_check()`, translated by `db-errors.ts`.
 */
export function createShipmentTrackingPeriodCheckError(): Error & {
  code: "23514";
  constraint: typeof SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT;
  severity: "ERROR";
  cause: Error & {
    code: "23514";
    constraint: typeof SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT;
    severity: "ERROR";
  };
} {
  const message = `Shipment tracking identity requires source-event dates within ${SHIPMENT_IDENTITY_PERIOD_DAYS} days`;
  const pgProps = {
    code: "23514" as const,
    constraint: SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT,
    severity: "ERROR" as const,
  };
  const cause = Object.assign(new Error(message), pgProps);
  return Object.assign(new Error(message, { cause }), {
    name: "ShipmentTrackingPeriodCheckError",
    ...pgProps,
    cause,
  });
}

/**
 * Matches `ERRCODE = '23505', CONSTRAINT = 'Shipment_tracking_period_unique'`
 * from `shipment_identity_check()`, translated by `db-errors.ts`.
 */
export function createShipmentTrackingPeriodUniqueError(
  conflictingShortcode: string,
): Error & {
  code: "23505";
  constraint: typeof SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT;
  severity: "ERROR";
  cause: Error & {
    code: "23505";
    constraint: typeof SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT;
    severity: "ERROR";
  };
} {
  const message = `Shipment tracking identity conflicts with ${conflictingShortcode}; resolve or merge its retained evidence`;
  const pgProps = {
    code: "23505" as const,
    constraint: SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT,
    severity: "ERROR" as const,
  };
  const cause = Object.assign(new Error(message), pgProps);
  return Object.assign(new Error(message, { cause }), {
    name: "ShipmentTrackingPeriodUniqueError",
    ...pgProps,
    cause,
  });
}

/* -------------------------------------------------------------------------- */
/* Identity column predicates & key normalization                             */
/* -------------------------------------------------------------------------- */

const SHIPMENT_IDENTITY_COLUMNS = [
  "carrierId",
  "trackingNumber",
  "extraTrackingNumbers",
  "deletedAt",
] as const;

const SHIPMENT_TRACKING_KEY_COLUMNS = [
  "trackingNumber",
  "extraTrackingNumbers",
  "deletedAt",
] as const;

const SHIPMENT_OBSERVATION_IDENTITY_COLUMNS = [
  "event",
  "shipmentId",
  "supersededById",
  "sourceCaptureId",
] as const;

/** True when a `"Shipment"` patch touches any identity column. */
export function shipmentPatchTouchesIdentity(
  values: Readonly<Record<string, unknown>>,
): boolean {
  return SHIPMENT_IDENTITY_COLUMNS.some(
    (col) => col in values && values[col] !== undefined,
  );
}

/** True when a `"Shipment"` patch touches columns mirrored into `"ShipmentTrackingKey"`. */
export function shipmentPatchTouchesTrackingKeys(
  values: Readonly<Record<string, unknown>>,
): boolean {
  return SHIPMENT_TRACKING_KEY_COLUMNS.some(
    (col) => col in values && values[col] !== undefined,
  );
}

/** True when a `"ShipmentObservation"` patch touches any identity column. */
export function shipmentObservationPatchTouchesIdentity(
  values: Readonly<Record<string, unknown>>,
): boolean {
  return SHIPMENT_OBSERVATION_IDENTITY_COLUMNS.some(
    (col) => col in values && values[col] !== undefined,
  );
}

/** Byte-wise UTF-8 ordering matching PostgreSQL `ORDER BY tk COLLATE "C"`. */
function compareCollateC(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function dedupeSortedCollateC(keys: Iterable<string>): string[] {
  const unique = new Set<string>();
  for (const key of keys) {
    if (key.length > 0) unique.add(key);
  }
  return [...unique].sort(compareCollateC);
}

/**
 * Compute authoritative PostgreSQL-normalized tracking keys using the shared
 * {@link shipmentTrackingKeySql} builder (matching `shipment_tracking_key()`
 * and POSIX `[[:space:]]` semantics exactly, never JS `\s` regexes).
 */
function normalizedTrackingKeysArraySql(
  trackingNumberExpr: SQL,
  extraTrackingNumbersExpr: SQL,
): SQL {
  return sql`coalesce((
    SELECT array_agg(tk ORDER BY tk COLLATE "C")
    FROM (
      SELECT DISTINCT ${shipmentTrackingKeySql(sql`raw.number`)} AS tk
      FROM (
        SELECT (${trackingNumberExpr})::text AS number
        UNION ALL
        SELECT ref->>'trackingNumber'
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof((${extraTrackingNumbersExpr})::jsonb) = 'array'
            THEN (${extraTrackingNumbersExpr})::jsonb ELSE '[]'::jsonb END
        ) ref
      ) raw
      WHERE nullif(regexp_replace(raw.number, '[[:space:]]', '', 'g'), '') IS NOT NULL
    ) norm
    WHERE tk IS NOT NULL AND tk <> ''
  ), ARRAY[]::text[])`;
}

/** Verify every mutated row ID belongs to the locked guard capture set. */
export function assertMutatedIdsWithinCaptured(
  capturedIds: readonly string[],
  mutatedIds: readonly string[],
  tableLabel: "Shipment" | "ShipmentObservation",
): void {
  const allowed = new Set(capturedIds);
  for (const id of mutatedIds) {
    if (!allowed.has(id)) {
      throw new Error(
        `${tableLabel} write mutated row ${id} outside the locked guard capture set`,
      );
    }
  }
}

function canonicalJsonValue(value: unknown): string {
  return canonicalJson(jsonSnapshot.parse(value ?? null));
}

function sameNullableDate(
  left: Date | string | null | undefined,
  right: Date | string | null | undefined,
): boolean {
  const leftMs =
    left instanceof Date
      ? left.getTime()
      : typeof left === "string"
        ? Date.parse(left)
        : null;
  const rightMs =
    right instanceof Date
      ? right.getTime()
      : typeof right === "string"
        ? Date.parse(right)
        : null;
  return leftMs === rightMs;
}

type ShipmentLockSnapshot = {
  id: ShipmentId;
  carrierId: string | null;
  trackingNumber: string | null;
  extraTrackingNumbers: unknown;
  deletedAt: Date | null;
  oldKeys: string[];
  newKeys: string[];
};

type ShipmentObservationLockSnapshot = {
  id: string;
  shipmentId: string;
  sourceCaptureId: string;
  supersededById: string | null;
  event: unknown;
};

function computeShipmentRowLockKeys(
  entries: readonly {
    id: string;
    op: "insert" | "update" | "delete";
    oldKeys: readonly string[];
    newKeys: readonly string[];
  }[],
): string[] {
  const combined = new Set<string>();
  for (const entry of entries) {
    for (const tk of entry.oldKeys) {
      if (tk.length > 0) combined.add(tk);
    }
    for (const tk of entry.newKeys) {
      if (tk.length > 0) combined.add(tk);
    }
    const rowKey = `shipment:${entry.id || "none"}`;
    // Include the shipment-level key whenever a row has no tracking keys or
    // transitions between trackingless and tracked, matching concurrent
    // ShipmentObservation writes on the trackingless state.
    if (
      (entry.newKeys.length === 0 && entry.oldKeys.length === 0) ||
      (entry.op === "update" &&
        (entry.oldKeys.length === 0 || entry.newKeys.length === 0))
    ) {
      combined.add(rowKey);
    }
  }
  return dedupeSortedCollateC(combined);
}

/* -------------------------------------------------------------------------- */
/* 2-tier advisory lock protocol & ShipmentIdentityLock revision-upsert       */
/* -------------------------------------------------------------------------- */

type ShipmentLockState = {
  lockMode: string;
  heldKeys: string;
};

function sameSortedKeys(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

const STATEMENT_LOCK_CTES_SQL = sql`
  _cur AS MATERIALIZED (
    SELECT
      coalesce(current_setting('cubby.ship_lock_mode', true), '') AS lock_mode,
      coalesce(current_setting('cubby.ship_locked_keys', true), '') AS held_keys,
      EXISTS (
        SELECT 1 FROM pg_locks
        WHERE pid = pg_backend_pid()
          AND locktype = 'advisory'
          AND objsubid = 1
          AND granted
          AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('shipment-evidence-intake', 0)
      ) AS holds_coarse
  ),
  _stmt_lock AS MATERIALIZED (
    SELECT
      pg_advisory_xact_lock(hashtextextended('shipment-evidence-intake', 0)) AS _l,
      set_config('cubby.ship_lock_mode', 'exclusive', true) AS _m
    FROM _cur
    WHERE _cur.lock_mode NOT IN ('per_key', 'exclusive')
      AND NOT _cur.holds_coarse
  ),
  _lock_state AS MATERIALIZED (
    SELECT
      CASE WHEN EXISTS (SELECT 1 FROM _stmt_lock) THEN 'exclusive' ELSE _cur.lock_mode END AS lock_mode,
      _cur.held_keys
    FROM _cur
  )
`;

/**
 * Single-statement lock guard mirroring `Shipment_identity_lock_stmt` and
 * `ShipmentObservation_identity_lock_stmt`. Acquires exclusive
 * `'shipment-evidence-intake'` BEFORE target rows are read or row-locked when
 * `cubby.ship_lock_mode` is not `'per_key'` or `'exclusive'` — skipping if
 * this backend already holds `'shipment-evidence-intake'` in `pg_locks` to
 * avoid shared-to-exclusive upgrades (`40P01`) during mixed-version deploys.
 */
async function ensureShipmentWriteStatementLock(
  tx: ShipmentIdentityTx,
): Promise<ShipmentLockState> {
  const client = executableOf(tx);
  const stateRes = await client.execute<{
    lockMode: string;
    heldKeys: string;
  }>(sql`
    WITH ${STATEMENT_LOCK_CTES_SQL}
    SELECT lock_mode AS "lockMode", held_keys AS "heldKeys"
    FROM _lock_state
  `);
  const row = stateRes.rows[0] ?? { lockMode: "", heldKeys: "" };
  return { lockMode: row.lockMode, heldKeys: row.heldKeys };
}

/**
 * Acquire the coarse statement-level advisory lock in a PRECEDING statement,
 * then capture authoritative PostgreSQL `OLD` `"Shipment"` rows under
 * `ORDER BY id FOR NO KEY UPDATE` alongside PostgreSQL-computed `oldKeys` and
 * `newKeys` (via {@link shipmentTrackingKeySql}).
 *
 * Separating the coarse advisory lock into its own preceding statement is
 * load-bearing under `READ COMMITTED`: PostgreSQL takes a statement's snapshot
 * before evaluating CTEs, so acquiring the lock first guarantees the capture
 * snapshot sees every row committed by a prior lock holder.
 */
async function lockStatementAndCaptureShipments(
  tx: ShipmentIdentityTx,
  where: SQL | undefined,
  nextValues:
    | {
        mode: "delete";
      }
    | {
        mode: "update";
        hasTrackingNumber: boolean;
        trackingNumber: string | null;
        hasExtraTrackingNumbers: boolean;
        extraTrackingNumbers: unknown;
      },
): Promise<{ lockState: ShipmentLockState; rows: ShipmentLockSnapshot[] }> {
  const lockState = await ensureShipmentWriteStatementLock(tx);
  const client = executableOf(tx);
  const oldKeysSql = normalizedTrackingKeysArraySql(
    sql`s."trackingNumber"`,
    sql`s."extraTrackingNumbers"`,
  );
  const computeNewKeysInSql =
    nextValues.mode === "update" &&
    (nextValues.hasTrackingNumber || nextValues.hasExtraTrackingNumbers);
  const newKeysSql =
    nextValues.mode === "delete"
      ? sql`ARRAY[]::text[]`
      : computeNewKeysInSql
        ? normalizedTrackingKeysArraySql(
            nextValues.hasTrackingNumber
              ? sql`${nextValues.trackingNumber}::text`
              : sql`s."trackingNumber"`,
            nextValues.hasExtraTrackingNumbers
              ? sql`${JSON.stringify(nextValues.extraTrackingNumbers ?? null)}::jsonb`
              : sql`s."extraTrackingNumbers"`,
          )
        : sql`NULL::text[]`;

  const res = await client.execute<{
    id: string;
    carrierId: string | null;
    trackingNumber: string | null;
    extraTrackingNumbers: unknown;
    deletedAt: Date | string | null;
    oldKeys: string[] | null;
    newKeys: string[] | null;
  }>(sql`
    WITH locked AS MATERIALIZED (
      SELECT id, "carrierId", "trackingNumber", "extraTrackingNumbers", "deletedAt"
      FROM "Shipment"
      WHERE ${where ?? sql`true`}
      ORDER BY id
      FOR NO KEY UPDATE
    )
    SELECT
      s.id::text AS id,
      s."carrierId"::text AS "carrierId",
      s."trackingNumber" AS "trackingNumber",
      s."extraTrackingNumbers" AS "extraTrackingNumbers",
      s."deletedAt" AS "deletedAt",
      ${oldKeysSql} AS "oldKeys",
      ${newKeysSql} AS "newKeys"
    FROM locked s
    ORDER BY s.id
  `);

  const rows: ShipmentLockSnapshot[] = [];
  for (const row of res.rows) {
    const oldKeys = Array.isArray(row.oldKeys) ? row.oldKeys : [];
    const newKeys =
      nextValues.mode === "delete"
        ? []
        : computeNewKeysInSql
          ? Array.isArray(row.newKeys)
            ? row.newKeys
            : []
          : oldKeys;
    rows.push({
      id: parseEntityId("shipment", row.id),
      carrierId: row.carrierId,
      trackingNumber: row.trackingNumber,
      extraTrackingNumbers: row.extraTrackingNumbers,
      deletedAt:
        row.deletedAt instanceof Date
          ? row.deletedAt
          : typeof row.deletedAt === "string"
            ? new Date(row.deletedAt)
            : null,
      oldKeys,
      newKeys,
    });
  }
  return { lockState, rows };
}

/**
 * Acquire the coarse statement-level advisory lock in a PRECEDING statement,
 * then capture authoritative PostgreSQL `OLD` `"ShipmentObservation"` rows
 * under `ORDER BY id FOR NO KEY UPDATE` on a fresh `READ COMMITTED` snapshot.
 */
async function lockStatementAndCaptureObservations(
  tx: ShipmentIdentityTx,
  where: SQL | undefined,
): Promise<{
  lockState: ShipmentLockState;
  rows: ShipmentObservationLockSnapshot[];
}> {
  const lockState = await ensureShipmentWriteStatementLock(tx);
  const client = executableOf(tx);
  const res = await client.execute<{
    id: string;
    shipmentId: string;
    sourceCaptureId: string;
    supersededById: string | null;
    event: unknown;
  }>(sql`
    SELECT
      id::text AS id,
      "shipmentId"::text AS "shipmentId",
      "sourceCaptureId"::text AS "sourceCaptureId",
      "supersededById"::text AS "supersededById",
      event AS event
    FROM "ShipmentObservation"
    WHERE ${where ?? sql`true`}
    ORDER BY id
    FOR NO KEY UPDATE
  `);
  const rows: ShipmentObservationLockSnapshot[] = res.rows.map((row) => ({
    id: row.id,
    shipmentId: row.shipmentId,
    sourceCaptureId: row.sourceCaptureId,
    supersededById: row.supersededById,
    event: row.event,
  }));
  return { lockState, rows };
}

/**
 * Single-statement row-level lock verification + `"ShipmentIdentityLock"`
 * revision bump mirroring `shipment_identity_lock()`.
 *
 * Sets `cubby.ship_key_<md5(k)> = txid_current()::text` transaction-locally
 * after upserting each key so repeated writes in the same transaction (and
 * the active C2g-1 trigger while still installed) skip redundant upserts.
 */
async function acquireAndBumpShipmentIdentityLocks(
  tx: ShipmentIdentityTx,
  lockState: ShipmentLockState,
  lockKeys: readonly string[],
): Promise<void> {
  const sortedKeys = dedupeSortedCollateC(lockKeys);
  if (sortedKeys.length === 0) return;

  if (lockState.lockMode === "per_key") {
    const heldSet = new Set(
      lockState.heldKeys
        .split("\n")
        .map((key) => key.trim())
        .filter((key) => key.length > 0),
    );
    const missing = sortedKeys.filter((key) => !heldSet.has(key));
    if (missing.length > 0) {
      throw createShipmentLockSetIncompleteError(missing);
    }
  }

  const client = executableOf(tx);
  const advisoryCte =
    lockState.lockMode === "exclusive"
      ? sql`_adv AS MATERIALIZED (
          SELECT pg_advisory_xact_lock(hashtextextended('shipment-evidence-intake', 0)) AS _l
        ),`
      : lockState.lockMode === "per_key"
        ? sql`_adv AS MATERIALIZED (SELECT 1 AS _l),`
        : sql`_adv_coarse AS MATERIALIZED (
            SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0)) AS _l
          ),
          _adv AS MATERIALIZED (
            SELECT count(pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:' || o.k, 0)))::int AS _l
            FROM (
              SELECT u.k, u.ord
              FROM unnest(${textArrayParam(sortedKeys)}) WITH ORDINALITY AS u(k, ord)
              ORDER BY u.ord
            ) o
            CROSS JOIN _adv_coarse
          ),`;

  // Advisory locks alone cannot refresh REPEATABLE READ snapshots. Updating a
  // per-key row in deterministic COLLATE "C" order forces stale snapshots on
  // the same tracking key to abort with 40001 without serializing unrelated packages.
  await client.execute(sql`
    WITH ${advisoryCte}
    tx AS (
      SELECT txid_current()::text AS xid
    ),
    todo AS MATERIALIZED (
      SELECT u.k, u.ord
      FROM unnest(${textArrayParam(sortedKeys)}) WITH ORDINALITY AS u(k, ord)
      CROSS JOIN tx
      CROSS JOIN _adv
      WHERE current_setting('cubby.ship_key_' || md5(u.k), true) IS DISTINCT FROM tx.xid
      ORDER BY u.ord
    ),
    upserted AS (
      INSERT INTO "ShipmentIdentityLock" (key, revision)
      SELECT 'tracking:' || todo.k, 1
      FROM todo
      ORDER BY todo.ord
      ON CONFLICT (key) DO UPDATE
        SET revision = "ShipmentIdentityLock".revision + 1
      RETURNING key
    )
    SELECT count(set_config('cubby.ship_key_' || md5(t.k), tx.xid, true))::int AS bumped
    FROM todo t
    JOIN upserted u ON u.key = 'tracking:' || t.k
    CROSS JOIN tx
  `);
}

/**
 * Resolve lock keys for one or more `shipmentId` targets on a
 * `"ShipmentObservation"` write. Reads BOTH `"ShipmentTrackingKey"` and
 * `"Shipment"` (including soft-deleted rows) so observation writes share the
 * exact revision key with a concurrent `"Shipment"` restore.
 */
async function resolveObservationTargetLockKeys(
  tx: ShipmentIdentityTx,
  targetShipmentIds: readonly (string | null | undefined)[],
): Promise<string[]> {
  const uniqueIds = [
    ...new Set(targetShipmentIds.filter((id): id is string => Boolean(id))),
  ];
  if (uniqueIds.length === 0) return ["shipment:none"];

  const client = executableOf(tx);
  const res = await client.execute<{ tk: string }>(sql`
    WITH targets(sid) AS (
      SELECT DISTINCT sid
      FROM unnest(${uuidArrayParam(uniqueIds)}) AS sid
      WHERE sid IS NOT NULL
    ),
    resolved AS (
      SELECT DISTINCT res.tk
      FROM targets
      CROSS JOIN LATERAL (
        WITH per_shipment AS (
          SELECT k2."trackingKey" AS tk
          FROM "ShipmentTrackingKey" k2
          WHERE k2."shipmentId" = targets.sid
          UNION
          SELECT ${shipmentTrackingKeySql(sql`raw.number`)} AS tk
          FROM "Shipment" s
          CROSS JOIN LATERAL (
            SELECT s."trackingNumber" AS number
            UNION ALL
            SELECT ref->>'trackingNumber'
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(s."extraTrackingNumbers") = 'array'
                THEN s."extraTrackingNumbers" ELSE '[]'::jsonb END
            ) ref
          ) raw
          WHERE s.id = targets.sid
            AND nullif(regexp_replace(raw.number, '[[:space:]]', '', 'g'), '') IS NOT NULL
        )
        SELECT tk FROM per_shipment WHERE tk IS NOT NULL AND tk <> ''
        UNION ALL
        SELECT 'shipment:' || targets.sid::text
        WHERE NOT EXISTS (SELECT 1 FROM per_shipment WHERE tk IS NOT NULL AND tk <> '')
      ) res
    )
    SELECT tk FROM resolved ORDER BY tk COLLATE "C"
  `);
  const keys = res.rows.map((row) => row.tk).filter((tk) => tk.length > 0);
  return keys.length > 0 ? keys : ["shipment:none"];
}

/* -------------------------------------------------------------------------- */
/* ShipmentTrackingKey synchronous reconciliation                             */
/* -------------------------------------------------------------------------- */

/**
 * Reconcile `"ShipmentTrackingKey"` rows for the given Shipment IDs to match
 * live `"Shipment"` rows (`deletedAt IS NULL`). Soft-deleted or hard-deleted
 * shipments have all `"ShipmentTrackingKey"` entries removed. 100% idempotent
 * with `shipment_tracking_key_sync_trigger()` during C2g-1.
 */
export async function syncShipmentTrackingKeys(
  tx: ShipmentIdentityTx,
  shipmentIds: readonly (string | null | undefined)[],
): Promise<void> {
  const uniqueIds = [
    ...new Set(shipmentIds.filter((id): id is string => Boolean(id))),
  ];
  if (uniqueIds.length === 0) return;

  const client = executableOf(tx);
  await client.execute(sql`
    WITH target_ids(id) AS (
      SELECT DISTINCT id
      FROM unnest(${uuidArrayParam(uniqueIds)}) AS id
      WHERE id IS NOT NULL
    ),
    desired AS MATERIALIZED (
      SELECT DISTINCT
        s.id AS shipment_id,
        ${shipmentTrackingKeySql(sql`raw.number`)} AS tk
      FROM target_ids t
      JOIN "Shipment" s ON s.id = t.id AND ${notDeleted("s")}
      CROSS JOIN LATERAL (
        SELECT s."trackingNumber" AS number
        UNION ALL
        SELECT ref->>'trackingNumber'
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(s."extraTrackingNumbers") = 'array'
            THEN s."extraTrackingNumbers" ELSE '[]'::jsonb END
        ) ref
      ) raw
      WHERE nullif(regexp_replace(raw.number, '[[:space:]]', '', 'g'), '') IS NOT NULL
    ),
    desired_clean AS MATERIALIZED (
      SELECT shipment_id, tk
      FROM desired
      WHERE tk IS NOT NULL AND tk <> ''
    ),
    deleted AS (
      DELETE FROM "ShipmentTrackingKey" k
      WHERE k."shipmentId" = ANY(${uuidArrayParam(uniqueIds)})
        AND NOT EXISTS (
          SELECT 1
          FROM desired_clean d
          WHERE d.shipment_id = k."shipmentId"
            AND d.tk = k."trackingKey"
        )
      RETURNING k."shipmentId"
    ),
    inserted AS (
      INSERT INTO "ShipmentTrackingKey" ("shipmentId", "trackingKey", "carrierKey", "firstDay", "lastDay")
      SELECT d.shipment_id, d.tk, NULL, NULL, NULL
      FROM desired_clean d
      ORDER BY d.shipment_id, d.tk COLLATE "C"
      ON CONFLICT ("shipmentId", "trackingKey") DO NOTHING
      RETURNING "shipmentId"
    )
    SELECT
      (SELECT count(*)::int FROM deleted) AS deleted,
      (SELECT count(*)::int FROM inserted) AS inserted
  `);
}

/* -------------------------------------------------------------------------- */
/* Deferred beforeCommit identity validation                                  */
/* -------------------------------------------------------------------------- */

/**
 * Immediate app-owned enforcement of the Shipment 60-day source-event window
 * (`23514` `Shipment_tracking_period_check`) and ±60-day non-conflicting-carrier
 * uniqueness invariant (`23505` `Shipment_tracking_period_unique`).
 *
 * Uses only inline SQL helpers from `shipment-identity-sql.ts` (zero calls to
 * database-stored `shipment_*` functions).
 */
export async function assertShipmentIdentities(
  tx: ShipmentIdentityTx,
  shipmentIds: readonly (string | null | undefined)[],
): Promise<void> {
  const uniqueIds = [
    ...new Set(shipmentIds.filter((id): id is string => Boolean(id))),
  ];
  if (uniqueIds.length === 0) return;

  const client = executableOf(tx);
  const res = await client.execute<{
    id: string;
    periodInvalid: boolean;
    conflictShortcode: string | null;
  }>(sql`
    WITH targets AS (
      SELECT id, min(ord) AS ord
      FROM unnest(${uuidArrayParam(uniqueIds)}) WITH ORDINALITY AS u(id, ord)
      WHERE id IS NOT NULL
      GROUP BY id
    ),
    live_refs AS MATERIALIZED (
      SELECT
        t.ord,
        s.id,
        ${shipmentTrackingRefsSql(sql`s.id`)} AS refs
      FROM targets t
      JOIN "Shipment" s ON s.id = t.id AND ${notDeleted("s")}
    ),
    keyed AS MATERIALIZED (
      SELECT
        lr.ord,
        lr.id,
        lr.refs,
        w.first_day,
        w.last_day,
        (w.first_day IS NULL OR w.last_day - w.first_day > ${sql.raw(String(SHIPMENT_IDENTITY_PERIOD_DAYS))}) AS period_invalid
      FROM live_refs lr
      CROSS JOIN LATERAL ${shipmentIdentityWindowSql(sql`lr.id`)} w
      WHERE jsonb_array_length(lr.refs) > 0
    )
    SELECT
      k.id::text AS id,
      k.period_invalid AS "periodInvalid",
      rival.shortcode AS "conflictShortcode"
    FROM keyed k
    LEFT JOIN LATERAL (
      SELECT c.shortcode
      FROM ${shipmentIdentityCandidatesSql(sql`k.refs`, sql`k.first_day`, sql`k.last_day`)} c
      WHERE NOT k.period_invalid
        AND c.id <> k.id
        AND NOT c.carrier_conflict
      LIMIT 1
    ) rival ON true
    WHERE k.period_invalid OR rival.shortcode IS NOT NULL
    ORDER BY k.ord
    LIMIT 1
  `);

  const failure = res.rows[0];
  if (!failure) return;
  if (failure.periodInvalid) {
    throw createShipmentTrackingPeriodCheckError();
  }
  if (failure.conflictShortcode) {
    throw createShipmentTrackingPeriodUniqueError(failure.conflictShortcode);
  }
}

/**
 * Schedule Shipment tracking-period validation to run once in the `"validation"`
 * phase before the outermost enclosing `withTransaction` commits (preserving
 * `DEFERRABLE INITIALLY DEFERRED` semantics across multi-statement Shipment +
 * ShipmentObservation sequences and `repositorySavepoint` promote/rollback).
 * Falls back to immediate validation when invoked on a bare transaction outside
 * `withTransaction`.
 */
export async function deferShipmentIdentityCheck(
  tx: ShipmentIdentityTx,
  shipmentIds: readonly (string | null | undefined)[],
): Promise<void> {
  const uniqueIds = [
    ...new Set(shipmentIds.filter((id): id is string => Boolean(id))),
  ];
  if (uniqueIds.length === 0) return;

  const enrolled = repositoryTryEnrollBeforeCommitValidation(tx, {
    key: SHIPMENT_IDENTITY_VALIDATION_KEY,
    items: uniqueIds,
    flush: (commitTx, allItems) => assertShipmentIdentities(commitTx, allItems),
  });
  if (!enrolled) {
    await assertShipmentIdentities(tx, uniqueIds);
  }
}

/* -------------------------------------------------------------------------- */
/* Composable guard hooks for generic entity-kernel / removal / merge callers */
/* -------------------------------------------------------------------------- */

export type PreparedShipmentInsert = {
  /** Inserted Shipment IDs that have at least one PostgreSQL-normalized tracking key. */
  keyedIds: string[];
};

export type PreparedShipmentWrite = {
  /** True when the guard acquired the coarse lock and captured target rows via `FOR NO KEY UPDATE`. */
  guarded: boolean;
  /** Exact locked Shipment IDs; callers MUST constrain DML to these IDs when `guarded` is true. */
  capturedIds: ShipmentId[];
  changedIds: string[];
  syncIds: string[];
  validateIds: string[];
  trackingKeysChanged: boolean;
};

/**
 * Lock + revision-fence a batch of `"Shipment"` rows about to be inserted,
 * computing authoritative normalized tracking keys in PostgreSQL via
 * {@link shipmentTrackingKeySql}. Call BEFORE executing `INSERT INTO "Shipment"`;
 * follow with {@link finalizeShipmentRowsWriteGuard} after the insert.
 */
export async function prepareShipmentInsertGuard(
  tx: RepositoryQueryInput,
  rows: readonly {
    id: string;
    trackingNumber?: string | null;
    extraTrackingNumbers?: unknown;
  }[],
): Promise<PreparedShipmentInsert> {
  if (rows.length === 0) return { keyedIds: [] };
  const payload = rows.map((row) => ({
    id: row.id,
    trackingNumber:
      typeof row.trackingNumber === "string" ? row.trackingNumber : null,
    extraTrackingNumbers: row.extraTrackingNumbers ?? [],
  }));
  const client = executableOf(tx);
  const res = await client.execute<{
    lockMode: string;
    heldKeys: string;
    id: string;
    keys: string[] | null;
  }>(sql`
    WITH ${STATEMENT_LOCK_CTES_SQL}
    SELECT
      ls.lock_mode AS "lockMode",
      ls.held_keys AS "heldKeys",
      r.id AS id,
      ${normalizedTrackingKeysArraySql(
        sql`r."trackingNumber"`,
        sql`r."extraTrackingNumbers"`,
      )} AS keys
    FROM _lock_state ls
    CROSS JOIN LATERAL jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
      AS r(id text, "trackingNumber" text, "extraTrackingNumbers" jsonb)
  `);
  const first = res.rows[0];
  const lockState: ShipmentLockState = {
    lockMode: first?.lockMode ?? "",
    heldKeys: first?.heldKeys ?? "",
  };
  const keysById = new Map<string, string[]>();
  const keyedIds: string[] = [];
  for (const row of res.rows) {
    const keys = Array.isArray(row.keys) ? row.keys : [];
    keysById.set(row.id, keys);
    if (keys.length > 0) keyedIds.push(row.id);
  }
  const lockKeys = computeShipmentRowLockKeys(
    rows.map((row) => ({
      id: row.id,
      op: "insert" as const,
      oldKeys: [],
      newKeys: keysById.get(row.id) ?? [],
    })),
  );
  await acquireAndBumpShipmentIdentityLocks(tx, lockState, lockKeys);
  return { keyedIds };
}

/**
 * Statement-lock (in a preceding statement), capture authoritative PostgreSQL
 * `OLD` rows (`ORDER BY id FOR NO KEY UPDATE`) + PostgreSQL-normalized `oldKeys`
 * and `newKeys`, enforce `per_key` lock-set completeness, and bump
 * `"ShipmentIdentityLock"`.
 *
 * Call BEFORE updating or deleting `"Shipment"` rows, constrain the DML to
 * `prepared.capturedIds`, and follow with {@link finalizeShipmentRowsWriteGuard}.
 */
export async function prepareShipmentRowsWriteGuard(
  tx: RepositoryQueryInput,
  args:
    | {
        op: "update";
        where: SQL | undefined;
        patch: Readonly<Record<string, unknown>>;
      }
    | {
        op: "delete";
        where: SQL | undefined;
      },
): Promise<PreparedShipmentWrite> {
  if (args.op === "update" && !shipmentPatchTouchesIdentity(args.patch)) {
    return {
      guarded: false,
      capturedIds: [],
      changedIds: [],
      syncIds: [],
      validateIds: [],
      trackingKeysChanged: false,
    };
  }

  const nextValues =
    args.op === "delete"
      ? ({ mode: "delete" } as const)
      : {
          mode: "update" as const,
          hasTrackingNumber:
            "trackingNumber" in args.patch &&
            args.patch.trackingNumber !== undefined,
          trackingNumber:
            "trackingNumber" in args.patch &&
            typeof args.patch.trackingNumber === "string"
              ? args.patch.trackingNumber
              : null,
          hasExtraTrackingNumbers:
            "extraTrackingNumbers" in args.patch &&
            args.patch.extraTrackingNumbers !== undefined,
          extraTrackingNumbers: args.patch.extraTrackingNumbers,
        };

  const { lockState, rows: lockedRows } =
    await lockStatementAndCaptureShipments(tx, args.where, nextValues);

  const capturedIds = lockedRows.map((row) => row.id);
  if (lockedRows.length === 0) {
    return {
      guarded: true,
      capturedIds: [],
      changedIds: [],
      syncIds: [],
      validateIds: [],
      trackingKeysChanged: false,
    };
  }

  if (args.op === "delete") {
    const lockKeys = computeShipmentRowLockKeys(
      lockedRows.map((row) => ({
        id: row.id,
        op: "delete" as const,
        oldKeys: row.oldKeys,
        newKeys: [],
      })),
    );
    await acquireAndBumpShipmentIdentityLocks(tx, lockState, lockKeys);
    return {
      guarded: true,
      capturedIds,
      changedIds: capturedIds,
      syncIds: capturedIds,
      validateIds: [],
      trackingKeysChanged: true,
    };
  }

  const changedIds: string[] = [];
  const syncIds: string[] = [];
  const validateIds: string[] = [];
  const lockEntries: {
    id: string;
    op: "update";
    oldKeys: string[];
    newKeys: string[];
  }[] = [];

  for (const row of lockedRows) {
    const nextCarrierId =
      "carrierId" in args.patch && args.patch.carrierId !== undefined
        ? (args.patch.carrierId as string | null)
        : row.carrierId;
    const nextTrackingNumber =
      "trackingNumber" in args.patch && args.patch.trackingNumber !== undefined
        ? (args.patch.trackingNumber as string | null)
        : row.trackingNumber;
    const nextExtra =
      "extraTrackingNumbers" in args.patch &&
      args.patch.extraTrackingNumbers !== undefined
        ? args.patch.extraTrackingNumbers
        : row.extraTrackingNumbers;
    const nextDeletedAt =
      "deletedAt" in args.patch && args.patch.deletedAt !== undefined
        ? (args.patch.deletedAt as Date | null)
        : row.deletedAt;

    const deletedChanged = !sameNullableDate(row.deletedAt, nextDeletedAt);
    const trackingChanged =
      row.trackingNumber !== nextTrackingNumber ||
      canonicalJsonValue(row.extraTrackingNumbers) !==
        canonicalJsonValue(nextExtra) ||
      deletedChanged;
    const identityChanged = trackingChanged || row.carrierId !== nextCarrierId;

    if (!identityChanged) continue;
    changedIds.push(row.id);
    if (deletedChanged || !sameSortedKeys(row.oldKeys, row.newKeys)) {
      syncIds.push(row.id);
    }
    if (nextDeletedAt === null && row.newKeys.length > 0) {
      validateIds.push(row.id);
    }

    lockEntries.push({
      id: row.id,
      op: "update",
      oldKeys: row.oldKeys,
      newKeys: row.newKeys,
    });
  }

  if (lockEntries.length === 0) {
    return {
      guarded: true,
      capturedIds,
      changedIds: [],
      syncIds: [],
      validateIds: [],
      trackingKeysChanged: false,
    };
  }

  const lockKeys = computeShipmentRowLockKeys(lockEntries);
  await acquireAndBumpShipmentIdentityLocks(tx, lockState, lockKeys);
  return {
    guarded: true,
    capturedIds,
    changedIds,
    syncIds,
    validateIds,
    trackingKeysChanged: syncIds.length > 0,
  };
}

/**
 * Post-DML companion to {@link prepareShipmentInsertGuard} and
 * {@link prepareShipmentRowsWriteGuard}: reconciles `"ShipmentTrackingKey"`
 * and enrolls deferred `beforeCommit` identity validation.
 */
export async function finalizeShipmentRowsWriteGuard(
  tx: RepositoryQueryInput,
  args: {
    changedIds: readonly string[];
    syncIds?: readonly string[];
    validateIds?: readonly string[];
    syncTrackingKeys: boolean;
    validate: boolean;
  },
): Promise<void> {
  if (args.changedIds.length === 0) return;
  if (args.syncTrackingKeys) {
    const toSync = args.syncIds ?? args.changedIds;
    if (toSync.length > 0) {
      await syncShipmentTrackingKeys(tx, toSync);
    }
  }
  if (args.validate) {
    const toValidate = args.validateIds ?? args.changedIds;
    if (toValidate.length > 0) {
      await deferShipmentIdentityCheck(tx, toValidate);
    }
  }
}

export type PreparedShipmentObservationWrite = {
  /** True when the guard acquired the coarse lock and captured target observation rows via `FOR NO KEY UPDATE`. */
  guarded: boolean;
  /** Exact locked ShipmentObservation IDs; callers MUST constrain DML to these IDs when `guarded` is true. */
  capturedIds: string[];
  affectedShipmentIds: string[];
};

/**
 * Statement-lock (in a preceding statement), capture authoritative PostgreSQL
 * `OLD` rows (`ORDER BY id FOR NO KEY UPDATE`) on `"ShipmentObservation"`,
 * resolve lock keys across BOTH `OLD.shipmentId` and `NEW.shipmentId`
 * (including soft-deleted `"Shipment"` rows), enforce `per_key` lock-set
 * completeness, and bump `"ShipmentIdentityLock"`.
 */
export async function prepareShipmentObservationRowsWriteGuard(
  tx: RepositoryQueryInput,
  args:
    | {
        op: "insert";
        shipmentIds: readonly string[];
      }
    | {
        op: "update";
        where: SQL | undefined;
        patch: Readonly<Record<string, unknown>>;
      }
    | {
        op: "delete";
        where: SQL | undefined;
      },
): Promise<PreparedShipmentObservationWrite> {
  if (
    args.op === "update" &&
    !shipmentObservationPatchTouchesIdentity(args.patch)
  ) {
    return { guarded: false, capturedIds: [], affectedShipmentIds: [] };
  }

  if (args.op === "insert") {
    const lockState = await ensureShipmentWriteStatementLock(tx);
    const affectedShipmentIds = [...new Set(args.shipmentIds)];
    if (affectedShipmentIds.length === 0) {
      return { guarded: false, capturedIds: [], affectedShipmentIds: [] };
    }
    const lockKeys = await resolveObservationTargetLockKeys(
      tx,
      affectedShipmentIds,
    );
    await acquireAndBumpShipmentIdentityLocks(tx, lockState, lockKeys);
    return { guarded: false, capturedIds: [], affectedShipmentIds };
  }

  const { lockState, rows: lockedRows } =
    await lockStatementAndCaptureObservations(tx, args.where);

  const capturedIds = lockedRows.map((row) => row.id);
  if (lockedRows.length === 0) {
    return { guarded: true, capturedIds: [], affectedShipmentIds: [] };
  }

  const targetIds = new Set<string>();
  if (args.op === "delete") {
    for (const row of lockedRows) targetIds.add(row.shipmentId);
  } else {
    for (const row of lockedRows) {
      const nextShipmentId =
        "shipmentId" in args.patch && args.patch.shipmentId !== undefined
          ? String(args.patch.shipmentId)
          : row.shipmentId;
      const nextSourceCaptureId =
        "sourceCaptureId" in args.patch &&
        args.patch.sourceCaptureId !== undefined
          ? String(args.patch.sourceCaptureId)
          : row.sourceCaptureId;
      const nextSupersededById =
        "supersededById" in args.patch &&
        args.patch.supersededById !== undefined
          ? (args.patch.supersededById as string | null)
          : row.supersededById;
      const nextEvent =
        "event" in args.patch && args.patch.event !== undefined
          ? args.patch.event
          : row.event;

      const changed =
        row.shipmentId !== nextShipmentId ||
        row.sourceCaptureId !== nextSourceCaptureId ||
        row.supersededById !== nextSupersededById ||
        canonicalJsonValue(row.event) !== canonicalJsonValue(nextEvent);

      if (!changed) continue;
      targetIds.add(row.shipmentId);
      targetIds.add(nextShipmentId);
    }
  }

  const affectedShipmentIds = [...targetIds];
  if (affectedShipmentIds.length === 0) {
    return { guarded: true, capturedIds, affectedShipmentIds: [] };
  }

  const lockKeys = await resolveObservationTargetLockKeys(
    tx,
    affectedShipmentIds,
  );
  await acquireAndBumpShipmentIdentityLocks(tx, lockState, lockKeys);
  return { guarded: true, capturedIds, affectedShipmentIds };
}

/**
 * Post-DML companion to {@link prepareShipmentObservationRowsWriteGuard}:
 * enrolls deferred `beforeCommit` identity validation for all touched Shipments.
 */
export async function finalizeShipmentObservationRowsWriteGuard(
  tx: RepositoryQueryInput,
  affectedShipmentIds: readonly string[],
): Promise<void> {
  if (affectedShipmentIds.length === 0) return;
  await deferShipmentIdentityCheck(tx, affectedShipmentIds);
}

/* -------------------------------------------------------------------------- */
/* Owning guarded `"Shipment"` write helpers                                  */
/* -------------------------------------------------------------------------- */

/** Insert a `"Shipment"` row with its `"Entity"` identity, lock/fence, sync keys, and defer validation. */
export async function insertShipmentWithIdentity(
  db: RepositoryQueryInput,
  values: EntityPayloadValues<typeof shipment>,
): Promise<typeof shipment.$inferSelect> {
  return inShipmentWriteTransaction(db, async (tx) => {
    const id = parseEntityId("shipment", values.id ?? crypto.randomUUID());
    const withId = { ...values, id };
    const prepared = await prepareShipmentInsertGuard(tx, [
      {
        id,
        trackingNumber: withId.trackingNumber ?? null,
        extraTrackingNumbers: withId.extraTrackingNumbers ?? [],
      },
    ]);
    const created = await insertPayloadWithIdentity(
      tx,
      shipment,
      "shipment",
      withId,
    );
    const isLive = (withId.deletedAt ?? null) === null;
    if (isLive && prepared.keyedIds.length > 0) {
      await finalizeShipmentRowsWriteGuard(tx, {
        changedIds: [created.id],
        syncTrackingKeys: true,
        validate: true,
      });
    }
    return created;
  });
}

/**
 * Bulk-insert `"Shipment"` rows whose `"Entity"` identities already exist
 * (used by scenario seeders). Locks/fences keys, syncs `"ShipmentTrackingKey"`,
 * and enrolls deferred validation.
 */
export async function insertShipmentRowsWithIdentity(
  db: RepositoryQueryInput,
  rows: readonly (typeof shipment.$inferInsert)[],
): Promise<void> {
  if (rows.length === 0) return;
  return inShipmentWriteTransaction(db, async (tx) => {
    const normalized = rows.map((row) => ({
      ...row,
      id: parseEntityId("shipment", row.id ?? crypto.randomUUID()),
    }));
    await prepareShipmentInsertGuard(
      tx,
      normalized.map((row) => ({
        id: row.id,
        trackingNumber: row.trackingNumber ?? null,
        extraTrackingNumbers: row.extraTrackingNumbers ?? [],
      })),
    );
    await tx.insert(shipment).values(normalized);
    await finalizeShipmentRowsWriteGuard(tx, {
      changedIds: normalized.map((row) => row.id),
      syncTrackingKeys: true,
      validate: true,
    });
  });
}

/** Update a single `"Shipment"` row with authoritative `OLD` lock, key sync, and deferred validation. */
export async function updateShipmentRowWithIdentity(
  db: RepositoryQueryInput,
  id: string,
  values: Partial<typeof shipment.$inferInsert>,
): Promise<typeof shipment.$inferSelect | undefined> {
  return inShipmentWriteTransaction(db, async (tx) => {
    const shipmentId = parseEntityId("shipment", id);
    const where = eq(shipment.id, shipmentId);
    const prepared = await prepareShipmentRowsWriteGuard(tx, {
      op: "update",
      where,
      patch: values,
    });
    if (prepared.guarded && prepared.capturedIds.length === 0) {
      return undefined;
    }
    const targetWhere = prepared.guarded
      ? inArray(shipment.id, prepared.capturedIds)
      : where;
    const written = await tx
      .update(shipment)
      .set(values)
      .where(targetWhere)
      .returning();
    if (prepared.guarded) {
      assertMutatedIdsWithinCaptured(
        prepared.capturedIds,
        written.map((row) => row.id),
        "Shipment",
      );
    }
    const row = written[0];
    if (row && prepared.changedIds.length > 0) {
      await finalizeShipmentRowsWriteGuard(tx, {
        changedIds: prepared.changedIds,
        syncIds: prepared.syncIds,
        validateIds: prepared.validateIds,
        syncTrackingKeys: prepared.trackingKeysChanged,
        validate: true,
      });
    }
    return row;
  });
}

/** Update multiple `"Shipment"` rows by ID with one patch, preserving exact identity locking and sync. */
export async function updateShipmentRowsWithIdentity(
  db: RepositoryQueryInput,
  ids: readonly ShipmentId[],
  values: Partial<typeof shipment.$inferInsert>,
): Promise<void> {
  if (ids.length === 0) return;
  return inShipmentWriteTransaction(db, async (tx) => {
    const where = sql`${shipment.id} = ANY(${columnArrayParam([...ids])})`;
    const prepared = await prepareShipmentRowsWriteGuard(tx, {
      op: "update",
      where,
      patch: values,
    });
    if (prepared.guarded && prepared.capturedIds.length === 0) return;
    const targetWhere = prepared.guarded
      ? sql`${shipment.id} = ANY(${columnArrayParam(prepared.capturedIds)})`
      : where;
    const written = await tx
      .update(shipment)
      .set(values)
      .where(targetWhere)
      .returning({ id: shipment.id });
    if (prepared.guarded) {
      assertMutatedIdsWithinCaptured(
        prepared.capturedIds,
        written.map((row) => row.id),
        "Shipment",
      );
    }
    if (prepared.changedIds.length > 0) {
      await finalizeShipmentRowsWriteGuard(tx, {
        changedIds: prepared.changedIds,
        syncIds: prepared.syncIds,
        validateIds: prepared.validateIds,
        syncTrackingKeys: prepared.trackingKeysChanged,
        validate: true,
      });
    }
  });
}

/**
 * Batch-assign `carrierId` onto `"Shipment"` rows where `"carrierId" IS NULL`
 * (used by `applyRecognizedCarriers`). Captures authoritative `OLD` rows under
 * `ORDER BY id FOR NO KEY UPDATE` after the coarse lock statement, acquires /
 * bumps `"ShipmentIdentityLock"`, constrains the set-based update to the
 * captured IDs, and schedules deferred identity validation.
 */
export async function assignShipmentCarriersWhereNullWithIdentity(
  db: RepositoryQueryInput,
  assignments: readonly { id: string; carrierId: string }[],
): Promise<{ id: string; carrierId: string }[]> {
  if (assignments.length === 0) return [];
  return inShipmentWriteTransaction(db, async (tx) => {
    const byId = new Map<string, string>();
    for (const entry of assignments) {
      byId.set(entry.id, entry.carrierId);
    }
    const targetIds = [...byId.keys()].sort();
    const { lockState, rows: lockedRows } =
      await lockStatementAndCaptureShipments(
        tx,
        and(
          sql`${shipment.id} = ANY(${uuidArrayParam(targetIds)})`,
          isNull(shipment.carrierId),
        ),
        {
          mode: "update",
          hasTrackingNumber: false,
          trackingNumber: null,
          hasExtraTrackingNumbers: false,
          extraTrackingNumbers: undefined,
        },
      );

    if (lockedRows.length === 0) return [];

    const capturedIds = lockedRows.map((row) => row.id);
    const keyedIds = new Set<string>();
    const lockKeys = computeShipmentRowLockKeys(
      lockedRows.map((row) => {
        if (row.deletedAt === null && row.oldKeys.length > 0) {
          keyedIds.add(row.id);
        }
        return {
          id: row.id,
          op: "update" as const,
          oldKeys: row.oldKeys,
          newKeys: row.oldKeys,
        };
      }),
    );
    await acquireAndBumpShipmentIdentityLocks(tx, lockState, lockKeys);

    const writtenRes = await tx.execute<{ id: string; carrierId: string }>(sql`
      UPDATE "Shipment" s
      SET "carrierId" = v."carrierId", "updatedAt" = now()
      FROM jsonb_to_recordset(${JSON.stringify(assignments)}::jsonb)
        AS v(id uuid, "carrierId" uuid)
      WHERE s.id = v.id
        AND s.id = ANY(${uuidArrayParam(capturedIds)})
        AND s."carrierId" IS NULL
      RETURNING s.id::text AS id, s."carrierId"::text AS "carrierId"
    `);
    const written = writtenRes.rows;
    assertMutatedIdsWithinCaptured(
      capturedIds,
      written.map((row) => row.id),
      "Shipment",
    );
    const validateIds = written
      .map((row) => row.id)
      .filter((id) => keyedIds.has(id));
    if (validateIds.length > 0) {
      await deferShipmentIdentityCheck(tx, validateIds);
    }
    return written;
  });
}

/** Soft-delete `"Shipment"` rows (`deletedAt = at`), clearing `"ShipmentTrackingKey"` and bumping locks. */
export async function softDeleteShipmentsWithIdentity(
  db: RepositoryQueryInput,
  ids: readonly ShipmentId[],
  deletedAt: Date,
): Promise<void> {
  if (ids.length === 0) return;
  return inShipmentWriteTransaction(db, async (tx) => {
    const where = inArray(shipment.id, [...ids]);
    const prepared = await prepareShipmentRowsWriteGuard(tx, {
      op: "update",
      where,
      patch: { deletedAt, updatedAt: deletedAt },
    });
    if (prepared.capturedIds.length === 0) return;
    const written = await tx
      .update(shipment)
      .set({ deletedAt, updatedAt: deletedAt })
      .where(inArray(shipment.id, prepared.capturedIds))
      .returning({ id: shipment.id });
    assertMutatedIdsWithinCaptured(
      prepared.capturedIds,
      written.map((row) => row.id),
      "Shipment",
    );
    if (prepared.changedIds.length > 0) {
      await finalizeShipmentRowsWriteGuard(tx, {
        changedIds: prepared.changedIds,
        syncIds: prepared.syncIds,
        validateIds: prepared.validateIds,
        syncTrackingKeys: prepared.trackingKeysChanged,
        validate: true,
      });
    }
  });
}

/** Restore soft-deleted `"Shipment"` rows (`deletedAt = NULL`), re-syncing `"ShipmentTrackingKey"` and validating. */
export async function restoreShipmentsWithIdentity(
  db: RepositoryQueryInput,
  ids: readonly ShipmentId[],
  updatedAt: Date = new Date(),
): Promise<void> {
  if (ids.length === 0) return;
  return inShipmentWriteTransaction(db, async (tx) => {
    const where = inArray(shipment.id, [...ids]);
    const prepared = await prepareShipmentRowsWriteGuard(tx, {
      op: "update",
      where,
      patch: { deletedAt: null, updatedAt },
    });
    if (prepared.capturedIds.length === 0) return;
    const written = await tx
      .update(shipment)
      .set({ deletedAt: null, updatedAt })
      .where(inArray(shipment.id, prepared.capturedIds))
      .returning({ id: shipment.id });
    assertMutatedIdsWithinCaptured(
      prepared.capturedIds,
      written.map((row) => row.id),
      "Shipment",
    );
    if (prepared.changedIds.length > 0) {
      await finalizeShipmentRowsWriteGuard(tx, {
        changedIds: prepared.changedIds,
        syncIds: prepared.syncIds,
        validateIds: prepared.validateIds,
        syncTrackingKeys: prepared.trackingKeysChanged,
        validate: true,
      });
    }
  });
}

/* -------------------------------------------------------------------------- */
/* Owning guarded `"ShipmentObservation"` write helpers                       */
/* -------------------------------------------------------------------------- */

/** Insert one `"ShipmentObservation"` row with identity lock fencing and deferred validation. */
export async function insertShipmentObservationWithIdentity(
  db: RepositoryQueryInput,
  values: typeof shipmentObservation.$inferInsert,
): Promise<typeof shipmentObservation.$inferSelect> {
  return inShipmentWriteTransaction(db, async (tx) => {
    const prepared = await prepareShipmentObservationRowsWriteGuard(tx, {
      op: "insert",
      shipmentIds: [values.shipmentId],
    });
    const [created] = await tx
      .insert(shipmentObservation)
      .values(values)
      .returning();
    if (!created) throw new Error("Shipment observation was not retained.");
    await finalizeShipmentObservationRowsWriteGuard(
      tx,
      prepared.affectedShipmentIds,
    );
    return created;
  });
}

/** Bulk-insert `"ShipmentObservation"` rows with identity lock fencing and deferred validation. */
export async function insertShipmentObservationsWithIdentity(
  db: RepositoryQueryInput,
  rows: readonly (typeof shipmentObservation.$inferInsert)[],
): Promise<void> {
  if (rows.length === 0) return;
  return inShipmentWriteTransaction(db, async (tx) => {
    const prepared = await prepareShipmentObservationRowsWriteGuard(tx, {
      op: "insert",
      shipmentIds: rows.map((row) => row.shipmentId),
    });
    await tx.insert(shipmentObservation).values([...rows]);
    await finalizeShipmentObservationRowsWriteGuard(
      tx,
      prepared.affectedShipmentIds,
    );
  });
}

/**
 * Update non-identity repeat-seen timestamps (`firstSeenAt`, `lastSeenAt`) on
 * a `"ShipmentObservation"` row. Deliberately skips identity locking and
 * deferred validation, matching `shipment_identity_lock()` / `shipment_identity_check()`.
 */
export async function touchShipmentObservationSeenAt(
  db: RepositoryQueryInput,
  id: string,
  timestamps: { firstSeenAt: Date; lastSeenAt: Date },
): Promise<void> {
  await repositoryQueries(db)
    .update(shipmentObservation)
    .set({
      firstSeenAt: timestamps.firstSeenAt,
      lastSeenAt: timestamps.lastSeenAt,
    })
    .where(eq(shipmentObservation.id, id));
}

/** Mark one `"ShipmentObservation"` row superseded by a newer revision. */
export async function supersedeShipmentObservationByIdWithIdentity(
  db: RepositoryQueryInput,
  id: string,
  supersededById: string,
): Promise<void> {
  return inShipmentWriteTransaction(db, async (tx) => {
    const where = eq(shipmentObservation.id, id);
    const prepared = await prepareShipmentObservationRowsWriteGuard(tx, {
      op: "update",
      where,
      patch: { supersededById },
    });
    if (prepared.capturedIds.length === 0) return;
    const written = await tx
      .update(shipmentObservation)
      .set({ supersededById })
      .where(inArray(shipmentObservation.id, prepared.capturedIds))
      .returning({ id: shipmentObservation.id });
    assertMutatedIdsWithinCaptured(
      prepared.capturedIds,
      written.map((row) => row.id),
      "ShipmentObservation",
    );
    await finalizeShipmentObservationRowsWriteGuard(
      tx,
      prepared.affectedShipmentIds,
    );
  });
}

/** Supersede all active `"ShipmentObservation"` rows for `(sourcePackageId, occurrenceKey)` except `excludeId`. */
export async function supersedeShipmentObservationsWithIdentity(
  db: RepositoryQueryInput,
  args: {
    sourcePackageId: string;
    occurrenceKey: string;
    excludeId: string;
    supersededById: string;
  },
): Promise<void> {
  return inShipmentWriteTransaction(db, async (tx) => {
    const where = and(
      eq(shipmentObservation.sourcePackageId, args.sourcePackageId),
      eq(shipmentObservation.occurrenceKey, args.occurrenceKey),
      isNull(shipmentObservation.supersededById),
      ne(shipmentObservation.id, args.excludeId),
    );
    const prepared = await prepareShipmentObservationRowsWriteGuard(tx, {
      op: "update",
      where,
      patch: { supersededById: args.supersededById },
    });
    if (prepared.capturedIds.length === 0) return;
    const written = await tx
      .update(shipmentObservation)
      .set({ supersededById: args.supersededById })
      .where(inArray(shipmentObservation.id, prepared.capturedIds))
      .returning({ id: shipmentObservation.id });
    assertMutatedIdsWithinCaptured(
      prepared.capturedIds,
      written.map((row) => row.id),
      "ShipmentObservation",
    );
    await finalizeShipmentObservationRowsWriteGuard(
      tx,
      prepared.affectedShipmentIds,
    );
  });
}

/** Move all `"ShipmentObservation"` rows from `fromShipmentId` to `toShipmentId`. */
export async function reassignShipmentObservationsByShipmentWithIdentity(
  db: RepositoryQueryInput,
  fromShipmentId: ShipmentId,
  toShipmentId: ShipmentId,
): Promise<void> {
  return inShipmentWriteTransaction(db, async (tx) => {
    const where = eq(shipmentObservation.shipmentId, fromShipmentId);
    const prepared = await prepareShipmentObservationRowsWriteGuard(tx, {
      op: "update",
      where,
      patch: { shipmentId: toShipmentId },
    });
    if (prepared.capturedIds.length === 0) return;
    const written = await tx
      .update(shipmentObservation)
      .set({ shipmentId: toShipmentId })
      .where(inArray(shipmentObservation.id, prepared.capturedIds))
      .returning({ id: shipmentObservation.id });
    assertMutatedIdsWithinCaptured(
      prepared.capturedIds,
      written.map((row) => row.id),
      "ShipmentObservation",
    );
    await finalizeShipmentObservationRowsWriteGuard(
      tx,
      prepared.affectedShipmentIds,
    );
  });
}

/** Move all `"ShipmentObservation"` rows belonging to `sourcePackageId` onto `toShipmentId`. */
export async function reassignShipmentObservationsBySourcePackageWithIdentity(
  db: RepositoryQueryInput,
  sourcePackageId: string,
  toShipmentId: ShipmentId,
): Promise<void> {
  return inShipmentWriteTransaction(db, async (tx) => {
    const where = eq(shipmentObservation.sourcePackageId, sourcePackageId);
    const prepared = await prepareShipmentObservationRowsWriteGuard(tx, {
      op: "update",
      where,
      patch: { shipmentId: toShipmentId },
    });
    if (prepared.capturedIds.length === 0) return;
    const written = await tx
      .update(shipmentObservation)
      .set({ shipmentId: toShipmentId })
      .where(inArray(shipmentObservation.id, prepared.capturedIds))
      .returning({ id: shipmentObservation.id });
    assertMutatedIdsWithinCaptured(
      prepared.capturedIds,
      written.map((row) => row.id),
      "ShipmentObservation",
    );
    await finalizeShipmentObservationRowsWriteGuard(
      tx,
      prepared.affectedShipmentIds,
    );
  });
}

/** Update a single `"ShipmentObservation"` row with identity lock fencing and deferred validation. */
export async function updateShipmentObservationRowWithIdentity(
  db: RepositoryQueryInput,
  id: string,
  values: Partial<typeof shipmentObservation.$inferInsert>,
): Promise<typeof shipmentObservation.$inferSelect | undefined> {
  return inShipmentWriteTransaction(db, async (tx) => {
    const where = eq(shipmentObservation.id, id);
    const prepared = await prepareShipmentObservationRowsWriteGuard(tx, {
      op: "update",
      where,
      patch: values,
    });
    if (prepared.guarded && prepared.capturedIds.length === 0) {
      return undefined;
    }
    const targetWhere = prepared.guarded
      ? inArray(shipmentObservation.id, prepared.capturedIds)
      : where;
    const written = await tx
      .update(shipmentObservation)
      .set(values)
      .where(targetWhere)
      .returning();
    if (prepared.guarded) {
      assertMutatedIdsWithinCaptured(
        prepared.capturedIds,
        written.map((row) => row.id),
        "ShipmentObservation",
      );
    }
    await finalizeShipmentObservationRowsWriteGuard(
      tx,
      prepared.affectedShipmentIds,
    );
    return written[0];
  });
}
