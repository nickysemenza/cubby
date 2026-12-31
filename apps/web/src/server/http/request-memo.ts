import { AsyncLocalStorage } from "node:async_hooks";

interface RequestMemoStore {
  promises: Map<string, Promise<unknown>>;
  values: Map<string, unknown>;
}

const memos = new AsyncLocalStorage<RequestMemoStore>();

/** One memo per inbound HTTP request; queue, cron and Durable Object work has none. */
export const withRequestMemo = <T>(run: () => Promise<T>): Promise<T> =>
  memos.run({ promises: new Map(), values: new Map() }, run);

/**
 * Share one in-flight or settled read among the callers of a single inbound
 * request, such as the SSR route guard and the in-process operations it renders.
 * A rejection is forgotten so the next caller retries. Outside a request scope
 * every call reads.
 */
export function memoizeInRequest<T>(
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  const store = memos.getStore();
  if (!store) return read();
  // SAFETY: a key names one read, so every caller supplies the same T.
  const existing = store.promises.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const pending = read();
  store.promises.set(key, pending);
  pending.catch(() => store.promises.delete(key));
  return pending;
}

/**
 * Share one synchronous value among callers of a single inbound HTTP request
 * without leaking unsettled promises or request-bound state across requests.
 * Outside a request scope every call constructs a fresh value.
 */
export function memoizeValueInRequest<T>(key: string, create: () => T): T {
  const store = memos.getStore();
  if (!store) return create();
  if (store.values.has(key)) {
    // SAFETY: a key names one value factory, so every caller supplies the same T.
    return store.values.get(key) as T;
  }
  const value = create();
  store.values.set(key, value);
  return value;
}
