import type { Database } from "~/server/db/database";
import { interactiveStatementTimeoutMs } from "~/server/db/interactive-read-budget";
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
): Promise<T> {
  const caller = databaseTraceCaller() ?? "Work read";
  try {
    return await read(db);
  } catch (error) {
    const postgres = findPgError(error);
    if (!(error instanceof Error) || !workReadFailure(error)) throw error;
    // oxlint-disable-next-line eslint/preserve-caught-error -- Expected timeouts carry only the PostgreSQL diagnosis; the driver error includes SQL and binds.
    throw new Error(`${caller} timed out`, {
      cause: postgres
        ? { code: postgres.code, message: postgres.message }
        : "Work read timed out",
    });
  }
}

export async function readEnrichment<T>(
  partial: string[],
  warning: string,
  read: () => Promise<T>,
): Promise<T | undefined> {
  // An exhausted interactive budget is clamped to 1 ms.
  if (interactiveStatementTimeoutMs() !== 1) {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof Error) || !workReadFailure(error)) throw error;
    }
  }
  partial.push(warning);
}
