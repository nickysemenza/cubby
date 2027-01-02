import { AsyncLocalStorage } from "node:async_hooks";

import { observeResponseBody } from "~/lib/response-body-observer";
import { createLogger } from "~/server/observability/log";

import {
  afterExecutionTasks,
  getBackgroundDatabaseConnectionString,
} from "../cf-env";
import type { DatabaseRuntime } from "./database-runtime";
import type { DbSession, RequestDbConnections } from "./db-runtime-resolver";
import { withoutInteractiveReadBudget } from "./interactive-read-budget";

const requestDbStore = new AsyncLocalStorage<DbSession>();
const log = createLogger("db");

export const getRequestDbScope = (): DbSession | undefined =>
  requestDbStore.getStore();

async function closeRuntime(runtime: DatabaseRuntime | undefined) {
  if (!runtime?.close) return;
  try {
    await runtime.close();
  } catch (error) {
    log.error("Failed closing database pool", { error });
  }
}

async function closeScope(holder: DbSession) {
  holder.closed = true;
  const runtime = holder.runtime;
  holder.runtime = undefined;
  await closeRuntime(runtime);
}

/**
 * Close any open background-scope pool while `fn` runs (e.g. across a long
 * Durable Object RPC or LLM HTTP request) so Hyperdrive does not drop idle
 * sockets. The next query after `fn` lazily opens a fresh pool. Outside a
 * background scope, `fn` simply runs.
 *
 * Callers must not invoke this inside an active transaction or `withConnection`
 * on the same scope (`pool.end()` waits for checked-out clients and would
 * deadlock, and reopening while one stays checked out would exceed the 2-socket
 * background pool budget), and must not reuse a `repositoryQueries(db)` handle
 * captured before the release.
 */
export const withInvocationDbReleased = async <T>(
  fn: () => Promise<T>,
): Promise<T> => {
  const active = requestDbStore.getStore();
  if (!active || active.closed || active.kind !== "background") return fn();
  const released = active.runtime;
  active.runtime = undefined;
  const closing = closeRuntime(released);
  try {
    return await fn();
  } finally {
    await closing;
  }
};

/**
 * Run a request with a unified per-request database session (`HYPERDRIVE`).
 * Pool construction remains lazy: requests that never resolve a Database
 * handle never create a local pg pool or wake the origin database. The pool
 * closes once the response body finishes (or the handler throws) and every
 * `waitUntil` task the request registered has settled; HTTP 101 upgrades close
 * the pool without wrapping the Response so Cloudflare's `webSocket` slot stays
 * intact.
 */
export const withRequestDb = async (
  connections: RequestDbConnections,
  fn: () => Promise<Response>,
): Promise<Response> => {
  const holder: DbSession = {
    kind: "http",
    connections,
  };
  let response: Response;
  try {
    response = await requestDbStore.run(holder, fn);
  } catch (error) {
    // A handler that failed may still have registered waitUntil tasks using
    // this pool: close after they settle, and surface the original error.
    if (!afterExecutionTasks(undefined, () => closeScope(holder)))
      await closeScope(holder);
    throw error;
  }
  if (response.status === 101) {
    if (!afterExecutionTasks(undefined, () => closeScope(holder)))
      await closeScope(holder);
    return response;
  }
  const finished = Promise.withResolvers<void>();
  if (!afterExecutionTasks(finished.promise, () => closeScope(holder))) {
    await closeScope(holder);
    return response;
  }
  return observeResponseBody(response, () => finished.resolve());
};

/**
 * Background work leases clients through HYPERDRIVE_BACKGROUND inside a
 * Worker; non-Worker tests/scripts use the supplied connection string. A
 * standalone client cannot isolate concurrent transactions by serializing
 * individual statements. One invocation holds one pool, closed when it
 * finishes and every `waitUntil` task it registered (a Durable Object's
 * `afterResponse` work) has settled; a nested call (a Durable Object service
 * invoked inline from a queue permit) reuses the open scope instead of opening
 * a second pool.
 */
export const withInvocationDb = async <T>(
  connectionString: string,
  fn: () => Promise<T>,
): Promise<T> => {
  const active = requestDbStore.getStore();
  const run = () => withoutInteractiveReadBudget(fn);
  if (active && !active.closed) return run();
  const invocationConnection =
    getBackgroundDatabaseConnectionString() ?? connectionString;
  const holder: DbSession = {
    kind: "background",
    connections: {
      connectionString: invocationConnection,
    },
  };
  try {
    return await requestDbStore.run(holder, run);
  } finally {
    if (!afterExecutionTasks(undefined, () => closeScope(holder)))
      await closeScope(holder);
  }
};
