import { findErrorCause } from "~/lib/error-diagnostics";
import type { UnparsedError } from "~/lib/error-utils";
import {
  findPgError,
  isLockContention,
  isTransactionTimeout,
  isTransientConnectionError,
} from "~/server/errors/db-errors";
import { WorkRetryableError } from "~/server/errors/work-errors";

/** PostgreSQL terminated a statement or transaction at its configured budget. */
export function databaseBudgetExpired(error: UnparsedError): boolean {
  const pg = findPgError(error);
  return (
    isTransactionTimeout(error) ||
    (pg?.code === "57014" && !!pg.message?.includes("statement timeout"))
  );
}

/**
 * A retryable failure: a `WorkRetryableError`, lock contention (a lock wait
 * `55P03` or a broken lock cycle `40P01`), an
 * expired statement or transaction budget, or a dropped connection.
 */
export function isTransientWorkFailure(error: UnparsedError): boolean {
  return (
    Boolean(
      findErrorCause(
        error,
        (cause): cause is WorkRetryableError =>
          cause instanceof WorkRetryableError,
      ),
    ) ||
    isLockContention(error) ||
    databaseBudgetExpired(error) ||
    isTransientConnectionError(error)
  );
}
