import { AsyncLocalStorage } from "node:async_hooks";

const active = new AsyncLocalStorage<boolean>();
const routineScopeWork = new AsyncLocalStorage<boolean>();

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
