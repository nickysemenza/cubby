import { getTableColumns, getTableName, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { uuidArrayParam } from "~/server/db/helpers/query";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import type { loadShipmentIdentityGuard } from "~/server/entity-kernel/plugins";

export type RowIdentityGuards = Pick<
  Awaited<ReturnType<typeof loadShipmentIdentityGuard>>,
  | "assertMutatedIdsWithinCaptured"
  | "finalizeShipmentObservationRowsWriteGuard"
  | "finalizeShipmentRowsWriteGuard"
  | "prepareShipmentObservationRowsWriteGuard"
  | "prepareShipmentRowsWriteGuard"
>;

export type GuardedRowChange =
  | {
      op: "update";
      where: SQL | undefined;
      patch: Readonly<Record<string, unknown>>;
    }
  | { op: "delete"; where: SQL | undefined };

/**
 * Run one UPDATE or DELETE under its table's row identity guard: prepare
 * (statement lock, captured rows, lock keys), write only the captured rows,
 * check that no other row changed, then sync keys and schedule validation.
 *
 * `Shipment` and `ShipmentObservation` are the guarded tables. Any other table,
 * and a patch that touches no identity column, runs `write` with the caller's
 * own `where`. When the guard captures no row, `write` never runs.
 *
 * The caller owns the transaction and any lock taken before the row locks.
 * `write` must constrain its statement to the `where` it receives, write the
 * same patch it declares in `change`, and return each written row's `id`.
 * Inserts and per-row carrier assignment have their own guards.
 */
export async function writeRowsWithIdentityGuard<Row extends { id?: unknown }>(
  tx: RepositoryQueryInput,
  args: {
    table: PgTable;
    change: GuardedRowChange;
    /** Injected so this module never loads a domain repository. */
    loadGuards: () => RowIdentityGuards | Promise<RowIdentityGuards>;
    write: (where: SQL | undefined) => Promise<Row[]>;
  },
): Promise<Row[]> {
  const { table, change, write } = args;
  const tableName = getTableName(table);
  if (tableName !== "Shipment" && tableName !== "ShipmentObservation")
    return write(change.where);

  const guards = await args.loadGuards();
  const prepared =
    tableName === "Shipment"
      ? await guards.prepareShipmentRowsWriteGuard(tx, change)
      : await guards.prepareShipmentObservationRowsWriteGuard(tx, change);
  if (!prepared.guarded) return write(change.where);
  if (prepared.capturedIds.length === 0) return [];

  const written = await write(
    sql`${getTableColumns(table).id} = ANY(${uuidArrayParam(prepared.capturedIds)})`,
  );
  guards.assertMutatedIdsWithinCaptured(
    prepared.capturedIds,
    written.map((row) => String(row.id)),
    tableName,
  );
  if ("affectedShipmentIds" in prepared) {
    await guards.finalizeShipmentObservationRowsWriteGuard(
      tx,
      prepared.affectedShipmentIds,
    );
  } else {
    await guards.finalizeShipmentRowsWriteGuard(tx, {
      changedIds: prepared.changedIds,
      syncIds: prepared.syncIds,
      validateIds: prepared.validateIds,
      syncTrackingKeys: prepared.trackingKeysChanged,
      validate: change.op === "update",
    });
  }
  return written;
}
