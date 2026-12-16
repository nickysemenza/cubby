import { AsyncLocalStorage } from "node:async_hooks";

import { observeResponseBody } from "~/lib/response-body-observer";
import { createLogger } from "~/server/observability/log";

import {
  afterExecutionTasks,
  getBackgroundDatabaseConnectionString,
} from "../cf-env";
import type {
  RequestDatabaseRuntimeScope,
  RequestDbConnections,
} from "./db-runtime-resolver";
import { withoutInteractiveReadBudget } from "./interactive-read-budget";

export type { RequestDbConnections };

const requestDbStore = new AsyncLocalStorage<RequestDatabaseRuntimeScope>();
const log = createLogger("db");

export const getRequestDbScope = (): RequestDatabaseRuntimeScope | undefined =>
  requestDbStore.getStore();

async function closeRuntimes(
  runtimes: RequestDatabaseRuntimeScope["runtimes"],
) {
  const closed = await Promise.allSettled(
    Object.values(runtimes).flatMap((runtime) =>
      runtime.close ? [runtime.close()] : [],
    ),
  );
  for (const result of closed) {
    if (result.status === "rejected")
      log.error("Failed closing database pool", { error: result.reason });
  }
}

async function closeScope(holder: RequestDatabaseRuntimeScope) {
  holder.closed = true;
  await closeRuntimes(holder.runtimes);
}

/**
 * Close any open background-scope pools while `fn` runs (e.g. across a long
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
  const released = active.runtimes;
  active.runtimes = {};
  const closing = closeRuntimes(released);
  try {
    return await fn();
  } finally {
    await closing;
  }
};

/**
 * Run a request with per-request strong and bounded-stale database bindings.
 * Pool construction remains lazy: requests that never resolve a Database
 * handle never create a local pg pool or wake the origin database. The pools
 * close once the response body finishes (or the handler throws) and every
 * `waitUntil` task the request registered has settled; an upgraded socket
 * keeps pg's idle timeout instead.
 */
export const withRequestDb = async (
  connections: RequestDbConnections,
  fn: () => Promise<Response>,
): Promise<Response> => {
  const holder: RequestDatabaseRuntimeScope = {
    kind: "http",
    connections,
    runtimes: {},
  };
  let response: Response;
  try {
    response = await requestDbStore.run(holder, fn);
  } catch (error) {
    // A handler that failed may still have registered waitUntil tasks using
    // these pools: close after they settle, and surface the original error.
    if (!afterExecutionTasks(undefined, () => closeScope(holder)))
      await closeScope(holder);
    throw error;
  }
  if (response.status === 101) return response;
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
  const holder: RequestDatabaseRuntimeScope = {
    kind: "background",
    connections: {
      strong: invocationConnection,
      boundedStale: invocationConnection,
    },
    runtimes: {},
  };
  try {
    return await requestDbStore.run(holder, run);
  } finally {
    if (!afterExecutionTasks(undefined, () => closeScope(holder)))
      await closeScope(holder);
  }
};
