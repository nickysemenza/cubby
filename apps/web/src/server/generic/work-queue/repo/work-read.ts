import type { Database } from "~/server/db/database";
import {
  remainingWorkReadMs,
  withWorkReadBudget,
  WorkReadSliceExpired,
} from "~/server/db/work-read-budget";
import { AppError } from "~/server/errors/app-error";
import { findPgError } from "~/server/errors/db-errors";
import { databaseTraceCaller } from "~/server/observability/tracing";

/** Standalone reads lease a connection only for the current statement. */
export function workRead<T>(
  db: Database,
  read: (db: Database) => Promise<T>,
  resume?: () => T | undefined,
) {
  const caller = databaseTraceCaller() ?? "Work read";
  return withWorkReadBudget(async () => {
    try {
      const result = await read(db);
      if (remainingWorkReadMs() === 0) throw new WorkReadSliceExpired();
      return result;
    } catch (error) {
      const postgres = findPgError(error);
      if (
        !(error instanceof WorkReadSliceExpired) &&
        !(
          error instanceof AppError &&
          error.reason === "DATABASE_CONNECTION_TIMEOUT"
        ) &&
        postgres?.code !== "57014"
      )
        throw error;
      const page = resume?.();
      if (page !== undefined) return page;
      // oxlint-disable-next-line eslint/preserve-caught-error -- Expected timeouts carry only the PostgreSQL diagnosis; the driver error includes SQL and binds.
      throw new Error(`${caller} timed out`, {
        cause: postgres?.message ?? "Work read deadline elapsed",
      });
    }
  }, true);
}
