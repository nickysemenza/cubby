import type { Database } from "~/server/db/database";
import {
  remainingWorkReadMs,
  withWorkReadBudget,
  WorkReadSliceExpired,
  WorkStatementLimitReached,
} from "~/server/db/work-read-budget";
import { AppError } from "~/server/errors/app-error";
import { findPgError } from "~/server/errors/db-errors";
import { databaseTraceCaller } from "~/server/observability/tracing";

export function workReadFailure(
  error: Error,
  depth = 0,
): "time_budget" | "statement_budget" | null {
  if (depth >= 8) return null;
  if (error instanceof WorkStatementLimitReached) return "statement_budget";
  if (
    error instanceof WorkReadSliceExpired ||
    (error instanceof AppError &&
      error.reason === "DATABASE_CONNECTION_TIMEOUT") ||
    findPgError(error)?.code === "57014"
  )
    return "time_budget";
  return error.cause instanceof Error
    ? workReadFailure(error.cause, depth + 1)
    : null;
}

/** Standalone reads lease a connection only for the current statement. */
export function workRead<T>(
  db: Database,
  read: (db: Database) => Promise<T>,
  resume?: () => T | undefined,
  preserveCompleted?: boolean,
) {
  const caller = databaseTraceCaller() ?? "Work read";
  return withWorkReadBudget(async () => {
    try {
      const result = await read(db);
      if (!preserveCompleted && remainingWorkReadMs() === 0)
        throw new WorkReadSliceExpired();
      return result;
    } catch (error) {
      const postgres = findPgError(error);
      if (!(error instanceof Error) || !workReadFailure(error)) throw error;
      const page = resume?.();
      if (page !== undefined) return page;
      // oxlint-disable-next-line eslint/preserve-caught-error -- Expected timeouts carry only the PostgreSQL diagnosis; the driver error includes SQL and binds.
      throw new Error(`${caller} timed out`, {
        cause: postgres
          ? { code: postgres.code, message: postgres.message }
          : "Work read deadline elapsed",
      });
    }
  }, true);
}
