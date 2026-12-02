import { AsyncLocalStorage } from "node:async_hooks";

import type { DrizzleClient, DrizzleTransaction } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";

const workOperations = new Set([
  "machinery.gaps",
  "machinery.needsYou",
  "machinery.backgroundWork",
  "machinery.runWork",
  "run.history",
  "run.transcript",
  "run.workSnapshot",
  "suggestions.list",
  "suggestions.counts",
  "suggestions.automaticDecisions",
  "entity.list",
  "today.needsYou",
  "workQueue.diagnostics",
  "workQueue.status",
  "workQueue.queue",
  "workQueue.forRecord",
]);

/** The operation URL carries only operation names. Mixed batches keep their owning write policy. */
export function isWorkReadPath(path: string) {
  const prefix = "/api/operations/";
  if (!path.startsWith(prefix)) return false;
  const names = path
    .slice(prefix.length)
    .replace(/^batch~/u, "")
    .split(",");
  return names.every((name) => workOperations.has(name));
}

/** The request clock includes authentication, checkout and SQL. Reserve the final 500 ms for the response. */
const requestStart = new AsyncLocalStorage<number>();
export const withWorkReadClock = <T>(work: () => Promise<T>) =>
  requestStart.run(performance.now(), work);

const deadlines = new AsyncLocalStorage<number>();
export const withWorkReadBudget = <T>(work: () => Promise<T>) =>
  deadlines.run(
    deadlines.getStore() ??
      (requestStart.getStore() ?? performance.now()) + 5500,
    work,
  );

export const withinWorkReadSlice = <T>(
  deadline: number,
  work: () => Promise<T>,
) => deadlines.run(Math.min(deadlines.getStore() ?? Infinity, deadline), work);

export const remainingWorkReadMs = () => {
  const deadline = deadlines.getStore();
  return deadline === undefined
    ? undefined
    : Math.max(0, Math.floor(deadline - performance.now()));
};

export class WorkReadSliceExpired extends Error {}

/** Stop a multi-query slice before opening another statement inside the reply reserve. */
export function checkWorkReadSlice() {
  if ((remainingWorkReadMs() ?? Infinity) < 750)
    throw new WorkReadSliceExpired("Work read slice exhausted");
}

/** Reserve time for hydration and serialization. The keyset advances only over rows actually delivered. */
export function workReadPageSize(requested: number) {
  return (remainingWorkReadMs() ?? Infinity) < 1500
    ? Math.min(5, requested)
    : requested;
}

/** A timed-out checkout relinquishes any client pg subsequently hands it. */
export async function acquireWithinReadBudget<T extends { release(): void }>(
  connect: () => Promise<T>,
): Promise<T> {
  const remaining = remainingWorkReadMs();
  if (remaining === undefined) return connect();
  if (remaining < 1)
    throw createAppError(
      "DATABASE_CONNECTION_TIMEOUT",
      "Work read deadline reached before database checkout",
    );
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      connect().then((client) => {
        if (expired) {
          client.release();
          throw new Error("Work read checkout expired");
        }
        return client;
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(
            createAppError(
              "DATABASE_CONNECTION_TIMEOUT",
              "Database unavailable within the work read budget",
            ),
          );
        }, remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Quality hydration can reuse a transaction whose entire lifetime is already bounded.
const workReadTransactions = new WeakSet<DrizzleClient | DrizzleTransaction>();
export const markWorkReadTransaction = (
  client: DrizzleClient | DrizzleTransaction,
) => workReadTransactions.add(client);
export const isWorkReadTransaction = (
  client: DrizzleClient | DrizzleTransaction,
) => workReadTransactions.has(client);
