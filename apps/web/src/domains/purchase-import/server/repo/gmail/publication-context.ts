import { AsyncLocalStorage } from "node:async_hooks";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  boundTransaction,
  parentTransactionDatabase,
} from "~/server/db/helpers/core";

/**
 * The Gmail publication running in this async context: its transaction.
 * Email state writes inside a publication leave `emailState` dirty in
 * `ScopeDirty` so the kernel runner reconciles them asynchronously in batches
 * of 32 instead of running synchronous per-message reconciles under any gate.
 */
const publications = new AsyncLocalStorage<{
  tx: DrizzleTransaction;
  lockedRunIds: ReadonlySet<string>;
}>();

export function runInGmailPublication<T>(
  context: {
    tx: DrizzleTransaction;
    lockedRunIds: ReadonlySet<string>;
  },
  work: () => Promise<T>,
): Promise<T> {
  return publications.run(context, work);
}

/**
 * The transaction of the Gmail publication `db` runs inside, if any. A gated
 * writer nested in a publication joins it instead of opening a savepoint:
 * nothing in a publication catches a writer's error, so the whole publication
 * rolls back and a writer savepoint is never rolled back to alone.
 */
export function gmailPublicationTransaction(
  db: Database,
): DrizzleTransaction | undefined {
  const publication = publications.getStore()?.tx;
  const tx = boundTransaction(db);
  let candidate: Database | undefined = publication && tx ? db : undefined;
  while (candidate && boundTransaction(candidate) !== publication)
    candidate = parentTransactionDatabase(candidate);
  return candidate ? tx : undefined;
}

/** Whether `runId` was already locked and ownership-checked by the enclosing Gmail publication. */
export function isRunLockedInGmailPublication(
  db: Database,
  runId: string,
): boolean {
  if (!gmailPublicationTransaction(db)) return false;
  return (
    publications.getStore()?.lockedRunIds.has(runId.toLowerCase()) ?? false
  );
}

/**
 * Inside a Gmail publication, Email state writes leave `emailState` scopes
 * dirty for batched asynchronous reconciliation instead of reconciling inline.
 * Returns false outside a publication so direct member edits still reconcile.
 */
export function deferEmailStateReconcile(
  db: Database,
  _emailIds: readonly string[],
): boolean {
  return Boolean(gmailPublicationTransaction(db));
}

/**
 * Run a gated writer's `work` joined to its enclosing Gmail publication, or
 * in its own `open` boundary elsewhere.
 */
export async function joinGmailPublication<T>(
  db: Database,
  work: (tx: DrizzleTransaction) => Promise<T>,
  open: (
    db: Database,
    work: (tx: DrizzleTransaction) => Promise<T>,
  ) => Promise<T>,
): Promise<T> {
  const tx = gmailPublicationTransaction(db);
  if (!tx) return open(db, work);
  return work(tx);
}
