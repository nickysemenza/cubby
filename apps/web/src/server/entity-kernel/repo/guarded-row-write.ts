import { getTableName, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import type { loadShipmentIdentityGuard } from "~/server/entity-kernel/plugins";

type RowIdentityGuards = Pick<
  Awaited<ReturnType<typeof loadShipmentIdentityGuard>>,
  "writeShipmentIdentityRows"
>;

export type GuardedRowChange =
  | {
      op: "update";
      where: SQL | undefined;
      patch: Readonly<Record<string, unknown>>;
    }
  | { op: "delete"; where: SQL | undefined };

/**
 * Run one UPDATE or DELETE under its table's row identity guard. `Shipment` and
 * `ShipmentObservation` are the guarded tables; any other table runs `write`
 * with the caller's own `where`.
 *
 * The caller owns the transaction. `write` must constrain its statement to the
 * `where` it receives, write the same patch it declares in `change`, and return
 * each written row's `id`. Inserts have their own guard.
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
  const { change, write } = args;
  if (!change.where) throw new Error("Refusing unfiltered write");
  const table = getTableName(args.table);
  if (table !== "Shipment" && table !== "ShipmentObservation")
    return write(change.where);
  const { writeShipmentIdentityRows } = await args.loadGuards();
  return writeShipmentIdentityRows(tx, table, change, write);
}
