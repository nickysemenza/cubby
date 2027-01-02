import { sql } from "drizzle-orm";

import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";

type AdvisoryLockNamespace =
  | "account-alias"
  | "ai-evaluation-page"
  | "mail-classification-funding"
  | "import-review"
  | "source"
  | "reviewed-booking"
  | "transaction-ref"
  | "purchase-settlement"
  | "transfer-pair"
  | "transfer-pair-leg"
  | "run-vendor-account"
  | "suggestion-review"
  | "vendor-name"
  | "inventory-receive"
  | "meal-slot"
  | "health-type"
  | "health-member"
  | "health-archive-object"
  | "email-reconcile"
  | "vendor-sender-question"
  | "purchase-gap"
  | "source-reminder"
  | "product-rating"
  | "wardrobe"
  | "shop-history-allowance"
  | "targeted-repair";

/**
 * The text a transaction lock hashes. Suggestion slots that guard the same
 * record pass this as their `lock`, so slot publication and direct locks
 * exclude each other.
 */
const advisoryLockKey = (namespace: AdvisoryLockNamespace, key: string) =>
  JSON.stringify([namespace, key]);

/**
 * Take every key's transaction lock in one statement, deduplicated and sorted
 * by JavaScript code-unit order of the hashed identity. The volatile lock call
 * runs above the ordinality sort, keeping that lock order in Postgres.
 */
export async function advisoryXactLocks(
  tx: Pick<RepositoryQueryClient, "execute">,
  namespace: AdvisoryLockNamespace,
  keys: readonly string[],
): Promise<void> {
  const identities = [
    ...new Set(keys.map((key) => advisoryLockKey(namespace, key))),
  ].sort();
  if (!identities.length) return;
  await tx.execute(sql`
    SELECT pg_advisory_xact_lock(hashtextextended(locks.key, 0))
    FROM (SELECT key, ord FROM unnest(ARRAY[${sql.join(
      identities.map((identity) => sql`${identity}`),
      sql`, `,
    )}]::text[]) WITH ORDINALITY AS keys(key, ord) ORDER BY ord) locks
  `);
}

/**
 * Transaction locks use JSON keys to keep namespaces and values unambiguous.
 * A `shared` lock admits other shared holders and excludes the exclusive one.
 */
export async function advisoryXactLock(
  tx: Pick<RepositoryQueryClient, "execute">,
  namespace: AdvisoryLockNamespace,
  key: string,
  mode: "exclusive" | "shared" = "exclusive",
): Promise<void> {
  const identity = advisoryLockKey(namespace, key);
  await tx.execute(
    mode === "shared"
      ? sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${identity}, 0))`
      : sql`SELECT pg_advisory_xact_lock(hashtextextended(${identity}, 0))`,
  );
}

/**
 * Non-blocking exclusive transaction lock. Returns `true` when acquired (and
 * held until the enclosing transaction commits or rolls back), or `false` when
 * another transaction currently holds it.
 */
export async function tryAdvisoryXactLock(
  tx: Pick<RepositoryQueryClient, "execute">,
  namespace: AdvisoryLockNamespace,
  key: string,
): Promise<boolean> {
  const identity = advisoryLockKey(namespace, key);
  const res = await tx.execute<{ acquired: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${identity}, 0)) AS acquired`,
  );
  return res.rows[0]?.acquired === true;
}
