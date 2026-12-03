import { AsyncLocalStorage } from "node:async_hooks";

import { quietHoursEnd } from "~/lib/household-date";

const active = new AsyncLocalStorage<boolean>();
const routineScopeWork = new AsyncLocalStorage<boolean>();
type DrainWork = { kind: "scope" | "ask" | "pass"; name: string; key: string };
const explicitDrain = new AsyncLocalStorage<Map<string, DrainWork>>();

export const inExplicitDrain = () => explicitDrain.getStore() !== undefined;
export const withExplicitDrain = <T>(work: () => Promise<T>) =>
  explicitDrain.run(new Map(), work);

export function touchDrainWork(
  kind: DrainWork["kind"],
  name: string,
  key: string,
) {
  explicitDrain
    .getStore()
    ?.set(JSON.stringify([kind, name, key]), { kind, name, key });
}

export const touchedDrainWork = () => [
  ...(explicitDrain.getStore()?.values() ?? []),
];

/** Background providers yield durable work rather than polling a sibling invocation. */
export const inWorkContext = (): boolean => active.getStore() === true;
export const withWorkContext = <T>(work: () => Promise<T>): Promise<T> =>
  active.run(true, work);

/** A dirtied scope inherits the current Pass or scope claim's admission class. */
export const isRoutineScopeWork = (): boolean =>
  routineScopeWork.getStore() === true;

export const withScopeWorkClass = <T>(
  routine: boolean,
  work: () => Promise<T>,
): Promise<T> => routineScopeWork.run(routine, work);

// A nested reconcile can change the class of the scopes it dirties. Its gate
// and batch size still belong to the Pass which started the transaction.
const passPage = new AsyncLocalStorage<{
  routine: boolean;
  failures: number;
}>();
export const withPassPage = <T>(
  routine: boolean,
  failures: number,
  work: () => Promise<T>,
) =>
  passPage.run({ routine, failures }, () =>
    withScopeWorkClass(routine && inExplicitDrain() && !!quietHoursEnd(), work),
  );
export const routineGate = () =>
  isRoutineScopeWork() || passPage.getStore()?.routine === true;
export const inPassPage = () => passPage.getStore() !== undefined;
export const passPageLimit = (limit: number) =>
  Math.max(1, Math.floor(limit / 2 ** (passPage.getStore()?.failures ?? 0)));
