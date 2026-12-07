import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";

import { openHouseholdWriteTransaction } from "./gate";

/**
 * `householdWrite` for a callback that takes the native transaction: read
 * committed, with the household write gate as its first statement, so every
 * read after it sees the writers the gate serialized before it.
 */
export const withHouseholdWrite = async <T>(
  db: Database,
  fn: (tx: DrizzleTransaction) => Promise<T>,
  mode: "member" | "background" | "queued" = "member",
  lane: "money" | "mail" | "catalog" = "money",
): Promise<T> =>
  withTransaction(db, async (tx) => {
    await openHouseholdWriteTransaction(tx, mode, lane);
    return fn(tx);
  });

/** {@link withHouseholdWrite} whose callback receives a transaction-backed `Database`. */
export const withHouseholdWriteDatabase = <T>(
  db: Database,
  fn: (tx: Database) => Promise<T>,
  mode: "member" | "background" | "queued" = "member",
  lane: "money" | "mail" | "catalog" = "money",
): Promise<T> =>
  withHouseholdWrite(db, (tx) => fn(databaseForTransaction(tx)), mode, lane);
