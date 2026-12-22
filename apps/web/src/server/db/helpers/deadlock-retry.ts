import { retryWithBackoff } from "~/lib/retry";
import type { Database } from "~/server/db";
import {
  repositoryQueries,
  type RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";
import { isPgDeadlock } from "~/server/errors/db-errors";

/**
 * Re-run a transaction Postgres rolled back for a deadlock or serialization
 * failure. Inside a caller's transaction it runs once: only the outermost
 * transaction can be replayed.
 */
export async function retryTopLevelDeadlock<T>(
  db: Database | RepositoryQueryTransaction,
  run: () => Promise<T>,
): Promise<T> {
  if ("rollback" in repositoryQueries(db)) return run();
  return retryWithBackoff(run, {
    delayFor: (result, attempt) =>
      !result.ok && isPgDeadlock(result.error) && attempt < 3
        ? 25 + attempt * 50
        : null,
  });
}
