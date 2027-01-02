/**
 * Every write that can change which parcel a Shipment is: one lock, one
 * tracking-key projection and one identity check before commit.
 */
import { parseEntityId, type ShipmentId } from "@cubby/schemas/identifiers";
import { SHIPMENT_IDENTITY_PERIOD_DAYS } from "@cubby/schemas/shipment-fields";
import { sql, type SQL } from "drizzle-orm";

import {
  shipmentIdentityCandidatesSql,
  shipmentIdentityWindowSql,
  shipmentTrackingKeySql,
  shipmentTrackingRefsSql,
} from "~/domains/shipment/server/repo/shipment-identity-sql";
import { reconcileShipmentTrackingPriorities } from "~/domains/work/server/repo/work-priority";
import { sleep } from "~/lib/retry";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyScope, type MoneyLockOptions } from "~/server/db/money-lock";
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
import type { GuardedRowChange } from "~/server/entity-kernel/repo/guarded-row-write";

type ShipmentRow = typeof shipment.$inferSelect;
type ObservationRow = typeof shipmentObservation.$inferSelect;
type ObservationInsert = typeof shipmentObservation.$inferInsert;

export const SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT =
  "Shipment_tracking_period_check";
export const SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT =
  "Shipment_tracking_period_unique";

/** Shaped like a Postgres constraint failure, which `db-errors.ts` translates. */
const identityError = (
  code: "23505" | "23514",
  constraint: string,
  message: string,
) => {
  const facts = { code, constraint, severity: "ERROR" };
  const cause = Object.assign(new Error(message), facts);
  return Object.assign(new Error(message, { cause }), facts);
};

export const createShipmentTrackingPeriodCheckError = () =>
  identityError(
    "23514",
    SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT,
    `Shipment tracking identity requires source-event dates within ${SHIPMENT_IDENTITY_PERIOD_DAYS} days`,
  );

export const createShipmentTrackingPeriodUniqueError = (rival: string) =>
  identityError(
    "23505",
    SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT,
    `Shipment tracking identity conflicts with ${rival}; resolve or merge its retained evidence`,
  );

const IDENTITY_COLUMNS = {
  Shipment: [
    "carrierId",
    "trackingNumber",
    "extraTrackingNumbers",
    "deletedAt",
  ],
  ShipmentObservation: [
    "event",
    "shipmentId",
    "supersededById",
    "sourceCaptureId",
  ],
} as const;

type ShipmentIdentityTable = keyof typeof IDENTITY_COLUMNS;

/** Whether a patch to this table can change which parcel a Shipment is. */
export const patchTouchesShipmentIdentity = (
  table: ShipmentIdentityTable,
  patch: Readonly<Record<string, unknown>>,
) => IDENTITY_COLUMNS[table].some((column) => patch[column] !== undefined);

function isRepositoryTransaction(
  client: RepositoryQueryClient,
): client is RepositoryQueryTransaction {
  return "rollback" in client;
}

/** Joins the caller's transaction, or opens one so the lock holds to commit. */
function inShipmentTransaction<T>(
  db: RepositoryQueryInput,
  run: (tx: RepositoryQueryTransaction) => Promise<T>,
): Promise<T> {
  if ("rollback" in db) return run(db);
  const client = repositoryQueries(db);
  return isRepositoryTransaction(client)
    ? run(client)
    : repositoryTransaction(db, run);
}

/**
 * The one lock for Shipment identity, held to the end of the transaction. Take
 * it after any `cubby:money` hold and before reading what the write depends
 * on: under READ COMMITTED, each later statement sees what the previous holder
 * committed. A snapshot transaction would not, so it may not write. Returns
 * whether it holds the lock, false only when asked not to `wait` for it.
 */
export async function lockShipmentWrites(
  tx: RepositoryQueryInput,
  { wait = true } = {},
): Promise<boolean> {
  const lock = sql.raw(
    wait ? "pg_advisory_xact_lock" : "pg_try_advisory_xact_lock",
  );
  const { rows } = await repositoryQueries(tx).execute<{
    isolation: string;
    held: unknown;
  }>(
    sql`SELECT current_setting('transaction_isolation') AS isolation,
      ${lock}(hashtextextended('shipment-evidence-intake', 0)) AS held`,
  );
  if (rows[0]?.isolation !== "read committed")
    throw new Error("Shipments are written in READ COMMITTED transactions.");
  return wait || rows[0].held === true;
}

const LOCK_ATTEMPTS = 40;
const LOCK_RETRY_MS = 40;

/**
 * Opens a transaction for a Shipment write that shares `cubby:money`. A busy
 * Shipment lock is retried with nothing held, because a queue of shared money
 * holders would make a member's edit wait for all of them. The last attempt
 * waits in line, so a busy hour cannot starve the write.
 */
export async function withSharedShipmentWrites<T>(
  db: Database,
  write: (tx: Database) => Promise<T>,
  options?: MoneyLockOptions,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const done = await withMoneyScope(
      db,
      [],
      async (tx) =>
        (await lockShipmentWrites(tx, { wait: attempt >= LOCK_ATTEMPTS }))
          ? { value: await write(tx) }
          : null,
      options,
    );
    if (done) return done.value;
    await sleep(LOCK_RETRY_MS * (1 + Math.random()));
  }
}

/** Match `ShipmentTrackingKey` to these Shipments; a retired one holds no key. */
export async function syncShipmentTrackingKeys(
  tx: RepositoryQueryInput,
  shipmentIds: readonly string[],
): Promise<void> {
  if (!shipmentIds.length) return;
  const ids = [...new Set(shipmentIds)];
  await repositoryQueries(tx).execute(sql`
    WITH desired AS MATERIALIZED (
      SELECT DISTINCT s.id, ${shipmentTrackingKeySql(sql`raw.number`)} AS key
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
      WHERE s.id = ANY(${uuidArrayParam(ids)}) AND ${notDeleted("s")}
        AND nullif(regexp_replace(raw.number, '[[:space:]]', '', 'g'), '') IS NOT NULL
    ), dropped AS (
      DELETE FROM "ShipmentTrackingKey" k
      WHERE k."shipmentId" = ANY(${uuidArrayParam(ids)}) AND NOT EXISTS (
        SELECT 1 FROM desired d WHERE d.id = k."shipmentId" AND d.key = k."trackingKey"
      )
    )
    INSERT INTO "ShipmentTrackingKey" ("shipmentId", "trackingKey")
    SELECT id, key FROM desired
    ON CONFLICT ("shipmentId", "trackingKey") DO NOTHING`);
}

/**
 * A live tracked Shipment covers one shipping period, and no other Shipment
 * whose carrier may be the same holds its number near that period.
 */
async function assertShipmentIdentities(
  tx: RepositoryQueryInput,
  shipmentIds: readonly string[],
): Promise<void> {
  const { rows } = await repositoryQueries(tx).execute<{
    rival: string | null;
  }>(sql`
    WITH tracked AS MATERIALIZED (
      SELECT s.id, own.refs, w.first_day, w.last_day,
        (w.first_day IS NULL OR w.last_day - w.first_day > ${sql.raw(String(SHIPMENT_IDENTITY_PERIOD_DAYS))}) AS period_invalid
      FROM "Shipment" s
      CROSS JOIN LATERAL (SELECT ${shipmentTrackingRefsSql(sql`s.id`)} AS refs) own
      CROSS JOIN LATERAL ${shipmentIdentityWindowSql(sql`s.id`)} w
      WHERE s.id = ANY(${uuidArrayParam([...new Set(shipmentIds)])})
        AND ${notDeleted("s")} AND jsonb_array_length(own.refs) > 0
    )
    SELECT rival.shortcode AS rival
    FROM tracked t
    LEFT JOIN LATERAL (
      SELECT c.shortcode
      FROM ${shipmentIdentityCandidatesSql(sql`t.refs`, sql`t.first_day`, sql`t.last_day`)} c
      WHERE NOT t.period_invalid AND c.id <> t.id AND NOT c.carrier_conflict
      LIMIT 1
    ) rival ON true
    WHERE t.period_invalid OR rival.shortcode IS NOT NULL
    LIMIT 1`);
  const [failure] = rows;
  if (!failure) return;
  throw failure.rival
    ? createShipmentTrackingPeriodUniqueError(failure.rival)
    : createShipmentTrackingPeriodCheckError();
}

/** Check these Shipments before commit, once the whole write is in place. */
async function deferShipmentIdentityCheck(
  tx: RepositoryQueryInput,
  shipmentIds: readonly string[],
): Promise<void> {
  if (!shipmentIds.length) return;
  const enrolled = repositoryTryEnrollBeforeCommitValidation(tx, {
    key: "shipment-tracking-period-identity",
    items: shipmentIds,
    flush: assertShipmentIdentities,
  });
  if (!enrolled) await assertShipmentIdentities(tx, shipmentIds);
}

/** After writing Shipment rows: refresh their tracking keys and check identity. */
export async function settleShipmentRows(
  tx: RepositoryQueryInput,
  shipmentIds: readonly string[],
): Promise<void> {
  await syncShipmentTrackingKeys(tx, shipmentIds);
  await deferShipmentIdentityCheck(tx, shipmentIds);
}

const observedShipments = async (
  tx: RepositoryQueryInput,
  where: SQL | undefined,
) =>
  (
    await repositoryQueries(tx)
      .selectDistinct({ id: shipmentObservation.shipmentId })
      .from(shipmentObservation)
      .where(where)
  ).map((row) => row.id);

/**
 * Run one UPDATE or DELETE of Shipments or their observations. A patch that
 * leaves identity alone runs as it is; any other takes the lock first and
 * checks every Shipment it touched, including one an observation left.
 */
export async function writeShipmentIdentityRows<Row extends { id?: unknown }>(
  tx: RepositoryQueryInput,
  table: ShipmentIdentityTable,
  change: GuardedRowChange,
  write: (where: SQL | undefined) => Promise<Row[]>,
): Promise<Row[]> {
  if (
    change.op === "update" &&
    !patchTouchesShipmentIdentity(table, change.patch)
  )
    return write(change.where);
  await lockShipmentWrites(tx);
  const before =
    table === "ShipmentObservation"
      ? await observedShipments(tx, change.where)
      : [];
  const written = await write(change.where);
  const ids = written.map((row) => String(row.id));
  if (table === "Shipment") await settleShipmentRows(tx, ids);
  else if (ids.length)
    await deferShipmentIdentityCheck(tx, [
      ...before,
      ...(await observedShipments(
        tx,
        sql`${shipmentObservation.id} = ANY(${uuidArrayParam(ids)})`,
      )),
    ]);
  return written;
}

/** Insert one Shipment with its `Entity` identity. */
export function insertShipmentWithIdentity(
  db: RepositoryQueryInput,
  values: EntityPayloadValues<typeof shipment>,
): Promise<ShipmentRow> {
  return inShipmentTransaction(db, async (tx) => {
    await lockShipmentWrites(tx);
    const created = await insertPayloadWithIdentity(
      tx,
      shipment,
      "shipment",
      values,
    );
    await settleShipmentRows(tx, [created.id]);
    return created;
  });
}

/** Insert Shipments whose `Entity` identities already exist. */
export function insertShipmentRowsWithIdentity(
  db: RepositoryQueryInput,
  rows: readonly (typeof shipment.$inferInsert)[],
): Promise<void> {
  if (!rows.length) return Promise.resolve();
  return inShipmentTransaction(db, async (tx) => {
    await lockShipmentWrites(tx);
    const created = await tx
      .insert(shipment)
      .values([...rows])
      .returning({ id: shipment.id });
    await settleShipmentRows(
      tx,
      created.map((row) => row.id),
    );
  });
}

export function updateShipmentRowsWithIdentity(
  db: RepositoryQueryInput,
  ids: readonly ShipmentId[],
  values: Partial<typeof shipment.$inferInsert>,
): Promise<ShipmentRow[]> {
  if (!ids.length) return Promise.resolve([]);
  return inShipmentTransaction(db, (tx) =>
    writeShipmentIdentityRows(
      tx,
      "Shipment",
      {
        op: "update",
        where: sql`${shipment.id} = ANY(${uuidArrayParam([...ids])})`,
        patch: values,
      },
      (where) => tx.update(shipment).set(values).where(where).returning(),
    ),
  );
}

export async function updateShipmentRowWithIdentity(
  db: RepositoryQueryInput,
  id: string,
  values: Partial<typeof shipment.$inferInsert>,
): Promise<ShipmentRow | undefined> {
  const [row] = await updateShipmentRowsWithIdentity(
    db,
    [parseEntityId("shipment", id)],
    values,
  );
  return row;
}

export function insertShipmentObservationsWithIdentity(
  db: RepositoryQueryInput,
  rows: readonly ObservationInsert[],
): Promise<ObservationRow[]> {
  if (!rows.length) return Promise.resolve([]);
  return inShipmentTransaction(db, async (tx) => {
    await lockShipmentWrites(tx);
    const created = await tx
      .insert(shipmentObservation)
      .values([...rows])
      .returning();
    await deferShipmentIdentityCheck(
      tx,
      created.map((row) => row.shipmentId),
    );
    await reconcileShipmentTrackingPriorities(
      tx,
      created.map(({ shipmentId }) => shipmentId),
    );
    return created;
  });
}

export async function insertShipmentObservationWithIdentity(
  db: RepositoryQueryInput,
  values: ObservationInsert,
): Promise<ObservationRow> {
  const [created] = await insertShipmentObservationsWithIdentity(db, [values]);
  if (!created) throw new Error("Shipment observation was not retained.");
  return created;
}

/** Supersede, move or correct the observations `where` selects. */
export async function updateShipmentObservationsWithIdentity(
  db: RepositoryQueryInput,
  where: SQL | undefined,
  values: Partial<ObservationInsert>,
): Promise<ObservationRow[]> {
  if (!where) {
    throw new Error("Refusing unfiltered UPDATE");
  }
  return inShipmentTransaction(db, async (tx) => {
    const updated = await writeShipmentIdentityRows(
      tx,
      "ShipmentObservation",
      { op: "update", where, patch: values },
      (target) =>
        tx.update(shipmentObservation).set(values).where(target).returning(),
    );
    await reconcileShipmentTrackingPriorities(
      tx,
      updated.map(({ shipmentId }) => shipmentId),
    );
    return updated;
  });
}

/** Widen when these observations were seen to include `at`. */
export async function touchShipmentObservationsSeenAt(
  db: RepositoryQueryInput,
  ids: readonly string[],
  at: Date,
): Promise<void> {
  if (!ids.length) return;
  await repositoryQueries(db)
    .update(shipmentObservation)
    .set({
      firstSeenAt: sql`least(${shipmentObservation.firstSeenAt}, ${sql.param(at, shipmentObservation.firstSeenAt)})`,
      lastSeenAt: sql`greatest(${shipmentObservation.lastSeenAt}, ${sql.param(at, shipmentObservation.lastSeenAt)})`,
    })
    .where(sql`${shipmentObservation.id} = ANY(${uuidArrayParam(ids)})`);
}
