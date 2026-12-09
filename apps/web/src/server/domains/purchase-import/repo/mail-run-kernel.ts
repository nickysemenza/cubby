import type { Database, DrizzleTransaction } from "~/server/db";

/** Retired under ADR 0036: `emailState` reconciler dirtying is replaced by direct `reconcileEmail`. */
export async function emitEmailRunAssignment(
  _db: Database | DrizzleTransaction,
  _ids: readonly string[],
): Promise<void> {
  return;
}
