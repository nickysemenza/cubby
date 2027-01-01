import { AsyncLocalStorage } from "node:async_hooks";

type ReadScope =
  | { kind: "excluded" }
  | { kind: "interactive"; deadline: number };

const readScope = new AsyncLocalStorage<ReadScope>();
const INTERACTIVE_STATEMENT_TIMEOUT_MS = 30_000;
const RETURN_DIAGNOSTIC_MS = 1_000;

export function withoutInteractiveReadBudget<T>(run: () => T): T {
  return readScope.run({ kind: "excluded" }, run);
}

export function withOperationReadBudget<T>(
  interactiveRead: boolean,
  transportBudgetMs: number | undefined,
  run: () => T,
  parentReserveMs = 0,
): T {
  const parent = readScope.getStore();
  if (parent?.kind === "excluded") return run();
  if (!interactiveRead) return withoutInteractiveReadBudget(run);
  const deadline =
    transportBudgetMs === undefined
      ? Infinity
      : performance.now() + transportBudgetMs - RETURN_DIAGNOSTIC_MS;
  return readScope.run(
    {
      kind: "interactive",
      deadline: Math.min(
        (parent?.deadline ?? Infinity) - parentReserveMs,
        deadline,
      ),
    },
    run,
  );
}

export function interactiveStatementTimeoutMs(): number | undefined {
  const scope = readScope.getStore();
  if (scope?.kind !== "interactive") return undefined;
  return Math.max(
    1,
    Math.min(
      INTERACTIVE_STATEMENT_TIMEOUT_MS,
      Math.floor(scope.deadline - performance.now()),
    ),
  );
}
