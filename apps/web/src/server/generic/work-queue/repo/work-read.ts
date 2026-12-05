import type { Database } from "~/server/db/database";
import { AppError } from "~/server/errors/app-error";
import { findPgError } from "~/server/errors/db-errors";
import { databaseTraceCaller } from "~/server/observability/tracing";

export function workReadFailure(error: Error, depth = 0): "time_budget" | null {
  if (depth >= 8) return null;
  if (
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
export async function workRead<T>(
  db: Database,
  read: (db: Database) => Promise<T>,
  resume?: () => T | undefined,
): Promise<T> {
  const caller = databaseTraceCaller() ?? "Work read";
  try {
    return await read(db);
  } catch (error) {
    const postgres = findPgError(error);
    if (!(error instanceof Error) || !workReadFailure(error)) throw error;
    const page = resume?.();
    if (page !== undefined) return page;
    // oxlint-disable-next-line eslint/preserve-caught-error -- Expected timeouts carry only the PostgreSQL diagnosis; the driver error includes SQL and binds.
    throw new Error(`${caller} timed out`, {
      cause: postgres
        ? { code: postgres.code, message: postgres.message }
        : "Work read timed out",
    });
  }
}
