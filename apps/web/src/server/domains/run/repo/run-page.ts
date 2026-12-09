/**
 * The page a Run's step executor is running: when it started, so work
 * progress samples measure the time a page actually spent.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const page = new AsyncLocalStorage<{ startedAt: number }>();

export const withRunPage = <T>(work: () => Promise<T>): Promise<T> =>
  page.run({ startedAt: Date.now() }, work);

export const runPageStartedAt = (): number | undefined =>
  page.getStore()?.startedAt;
