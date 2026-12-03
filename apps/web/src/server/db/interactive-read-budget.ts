import { AsyncLocalStorage } from "node:async_hooks";

// An unbudgeted browser read still caps each statement. A null scope belongs
// to a mutation, system operation or background invocation.
const readDeadline = new AsyncLocalStorage<number | null>();
const INTERACTIVE_STATEMENT_TIMEOUT_MS = 30_000;
const RETURN_DIAGNOSTIC_MS = 1_000;

export function withOperationReadBudget<T>(
  interactiveRead: boolean,
  transportBudgetMs: number | undefined,
  run: () => T,
): T {
  const parent = readDeadline.getStore();
  if (!interactiveRead || parent === null) return readDeadline.run(null, run);
  const deadline =
    transportBudgetMs === undefined
      ? Infinity
      : performance.now() + transportBudgetMs - RETURN_DIAGNOSTIC_MS;
  return readDeadline.run(Math.min(parent ?? Infinity, deadline), run);
}

/** Recompute after checkout so MCP can return PostgreSQL's original error. */
export function interactiveStatementTimeoutMs(): number | undefined {
  const deadline = readDeadline.getStore();
  if (deadline == null) return undefined;
  return Math.max(
    1,
    Math.min(
      INTERACTIVE_STATEMENT_TIMEOUT_MS,
      Math.floor(deadline - performance.now()),
    ),
  );
}
