import { retryWithBackoff } from "@cubby/shared/retry";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";

import { isPgDeadlock, openHouseholdWriteTransaction } from "./gate";

/**
 * `householdWrite` for a callback that takes the native transaction: read
 * committed, with bounded `SET LOCAL` timeouts as its first statement and
 * automatic top-level retry on Postgres deadlocks (`40P01`) and serialization
 * retries (`40001`).
 */
export const withHouseholdWrite = async <T>(
  db: Database,
  fn: (tx: DrizzleTransaction) => Promise<T>,
  mode: "member" | "background" | "queued" = "member",
  lane: "money" | "mail" | "catalog" = "money",
): Promise<T> => {
  const run = () =>
    withTransaction(db, async (tx) => {
      await openHouseholdWriteTransaction(tx, mode, lane);
      return fn(tx);
    });
  if ("rollback" in getDb(db)) return run();
  return retryWithBackoff(run, {
    delayFor: (result, attempt) =>
      !result.ok && isPgDeadlock(result.error) && attempt < 3
        ? 25 + attempt * 50
        : null,
  });
};

/** {@link withHouseholdWrite} whose callback receives a transaction-backed `Database`. */
export const withHouseholdWriteDatabase = <T>(
  db: Database,
  fn: (tx: Database) => Promise<T>,
  mode: "member" | "background" | "queued" = "member",
  lane: "money" | "mail" | "catalog" = "money",
): Promise<T> =>
  withHouseholdWrite(db, (tx) => fn(databaseForTransaction(tx)), mode, lane);
