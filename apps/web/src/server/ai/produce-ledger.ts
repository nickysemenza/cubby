import { AsyncLocalStorage } from "node:async_hooks";

import type { UnparsedError } from "~/lib/error-utils";

/**
 * What one AI producer call reported while it ran: the last refusal a
 * transport declared, and the charged costs usage accounting recorded.
 */
type Ledger = {
  refusal?: UnparsedError;
  costs: Promise<number | null>[];
};

const ledgers = new AsyncLocalStorage<Ledger>();

/** A producer's transport calls share its active ledger without nested tracking. */
export const insideProduce = (): boolean => ledgers.getStore() !== undefined;

/**
 * Declare that a request was refused before the provider did paid work: a
 * pre-request admission hook refused it, or the provider answered with a
 * classified funding or configuration stop.
 */
export function refusedBeforeSending<E extends UnparsedError>(
  error: E,
  wait: UnparsedError = error,
): E {
  const ledger = ledgers.getStore();
  if (ledger) ledger.refusal = wait;
  return error;
}

/** The refusal last declared in the active produce ledger, if any. */
export const declaredRefusal = (): UnparsedError => ledgers.getStore()?.refusal;

/** The charged cost in dollars of one usage row the call wrote; null when unknown. */
export function recordProducedCost(cost: Promise<number | null>): void {
  ledgers.getStore()?.costs.push(cost.catch(() => null));
}

export type ProduceOutcome<T> =
  | { status: "produced"; value: T; costMicros: number | null }
  | { status: "failed"; error: UnparsedError };

/**
 * Run one producer call under its ledger. Its cost is the sum of the charged
 * costs it recorded, unknown when it recorded none or any is unknown.
 */
export async function runProduce<T>(
  work: () => Promise<T>,
): Promise<ProduceOutcome<T>> {
  const ledger: Ledger = { refusal: undefined, costs: [] };
  try {
    const value = await ledgers.run(ledger, work);
    const costs = await Promise.all(ledger.costs);
    const known = costs.length > 0 && costs.every((cost) => cost !== null);
    return {
      status: "produced",
      value,
      costMicros: known
        ? Math.round(costs.reduce((sum, cost) => sum + cost, 0) * 1_000_000)
        : null,
    };
  } catch (error) {
    return { status: "failed", error };
  }
}
