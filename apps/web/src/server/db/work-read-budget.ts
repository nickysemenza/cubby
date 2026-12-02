import { AsyncLocalStorage } from "node:async_hooks";

import { createAppError } from "~/server/errors/app-error";

const deadlines = new AsyncLocalStorage<number>();
const causeStatementBudget = new AsyncLocalStorage<number>();
const boundedStatements = new AsyncLocalStorage<boolean>();
const statementLimit = new AsyncLocalStorage<{ left: number }>();
export const hasWorkStatementBudget = () =>
  boundedStatements.getStore() === true;
export const withWorkReadBudget = <T>(
  work: () => Promise<T>,
  statementLimit = false,
) =>
  deadlines.run(deadlines.getStore() ?? performance.now() + 5500, () =>
    boundedStatements.run(statementLimit || hasWorkStatementBudget(), work),
  );

export const remainingWorkReadMs = () => {
  const deadline = deadlines.getStore();
  return deadline === undefined
    ? undefined
    : Math.max(0, Math.floor(deadline - performance.now()));
};

export class WorkReadSliceExpired extends Error {}

export class WorkStatementLimitReached extends Error {}

export const withWorkStatementLimit = <T>(limit: number, run: () => T) =>
  statementLimit.run({ left: limit }, run);

export const workStatementsLeft = () => statementLimit.getStore()?.left;

export function spendWorkStatement() {
  const budget = statementLimit.getStore();
  if (!budget) return;
  if (budget.left < 1) throw new WorkStatementLimitReached();
  budget.left -= 1;
}

export const withWorkCauseBudget = <T>(ms: number, run: () => T) =>
  causeStatementBudget.run(ms, run);

export const workStatementTimeoutMs = (remaining: number) =>
  Math.min(3000, remaining, causeStatementBudget.getStore() ?? Infinity);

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
