import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage<{
  origin?: string;
}>();

/** No invocation-wide state escapes into queue/cron/DO notifications. */
export const withMemberFreshness = <T>(run: () => Promise<T>): Promise<T> =>
  scope.run({}, run);

/** Queue, cron and Durable Object invocations run outside any HTTP request. */
export const inHttpRequest = (): boolean => scope.getStore() !== undefined;

export const requestMutationOrigin = () => scope.getStore()?.origin;

export function setRequestMutationOrigin(origin?: string): void {
  const current = scope.getStore();
  if (current) {
    current.origin = origin;
  }
}
