import { AsyncLocalStorage } from "node:async_hooks";

import { quietHoursEnd } from "~/lib/household-date";

const active = new AsyncLocalStorage<boolean>();
const routineScopeWork = new AsyncLocalStorage<boolean>();
type DrainWork = { kind: "scope" | "ask" | "pass"; name: string; key: string };
const explicitDrain = new AsyncLocalStorage<Map<string, DrainWork>>();
export const kernelSliceDeadline = new AsyncLocalStorage<number>();
export const kernelSliceExpired = () =>
  Date.now() >= (kernelSliceDeadline.getStore() ?? Infinity);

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

const roundActivity = new AsyncLocalStorage<{
  asks: boolean;
  passes: boolean;
  drifts: boolean;
}>();
export const withKernelRoundActivity = <T>(
  activity: { asks: boolean; passes: boolean; drifts: boolean },
  work: () => Promise<T>,
): Promise<T> => roundActivity.run(activity, work);
export const noteKernelRoundActivity = (kind: "asks" | "passes" | "drifts") => {
  const current = roundActivity.getStore();
  if (current) current[kind] = true;
};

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
export type PassSizing = { canShrink: boolean; writeBudget: "atomic" | "page" };
const passPage = new AsyncLocalStorage<{
  startedAt: number;
  routine: boolean;
  failures: number;
  sizing?: PassSizing;
}>();
export const withPassPage = <T>(
  routine: boolean,
  failures: number,
  work: () => Promise<T>,
  sizing?: PassSizing,
) =>
  passPage.run({ startedAt: Date.now(), routine, failures, sizing }, () =>
    withScopeWorkClass(routine && inExplicitDrain() && !!quietHoursEnd(), work),
  );
export const routineGate = () =>
  isRoutineScopeWork() || passPage.getStore()?.routine === true;
export const inPassPage = () => passPage.getStore() !== undefined;
export const passPageStartedAt = () => passPage.getStore()?.startedAt;
export const passWriteBudget = () => passPage.getStore()?.sizing?.writeBudget;
export const passPageLimit = (limit: number) => {
  const page = passPage.getStore();
  const size = Math.max(1, Math.floor(limit / 2 ** (page?.failures ?? 0)));
  if (page?.sizing && size > 1) page.sizing.canShrink = true;
  return size;
};
