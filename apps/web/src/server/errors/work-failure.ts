import type { UnparsedError } from "~/lib/error-utils";
import {
  findPgError,
  isLockContention,
  isTransactionTimeout,
  isTransientConnectionError,
} from "~/server/errors/db-errors";
import { WorkRetryableError } from "~/server/errors/work-errors";

const causes = (error: UnparsedError) => {
  const chain: unknown[] = [];
  for (
    let cause: unknown = error;
    cause instanceof Error && !chain.includes(cause);
    cause = cause.cause
  )
    chain.push(cause);
  return chain.length ? chain : [error];
};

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
    causes(error).some(
      (cause) =>
        cause instanceof WorkRetryableError ||
        isLockContention(cause) ||
        databaseBudgetExpired(cause),
    ) || isTransientConnectionError(error)
  );
}
