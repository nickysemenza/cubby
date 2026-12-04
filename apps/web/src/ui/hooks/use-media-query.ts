import { useSyncExternalStore } from "react";

type MediaQueryStore = {
  snapshot: () => boolean;
  subscribe: (listener: () => void) => () => void;
};

function createStore(queryList: MediaQueryList): MediaQueryStore {
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    snapshot: () => queryList.matches,
    subscribe(listener) {
      if (!listeners.size) queryList.addEventListener("change", notify);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) queryList.removeEventListener("change", notify);
      };
    },
  };
}

const storesByMatcher = new WeakMap<
  typeof globalThis.matchMedia,
  Map<string, MediaQueryStore>
>();
const noop = () => {};

function storeFor(query: string): MediaQueryStore | null {
  const matchMedia =
    typeof globalThis === "undefined" ? undefined : globalThis.matchMedia;
  if (typeof matchMedia !== "function") return null;
  let byQuery = storesByMatcher.get(matchMedia);
  if (!byQuery) {
    byQuery = new Map();
    storesByMatcher.set(matchMedia, byQuery);
  }
  let store = byQuery.get(query);
  if (!store) {
    const queryList = matchMedia.call(globalThis, query);
    if (!queryList) return null;
    store = createStore(queryList);
    byQuery.set(query, store);
  }
  return store;
}

/** Read a CSS media query through the shared store. */
export function matchesMediaQuery(query: string, fallback = false): boolean {
  return storeFor(query)?.snapshot() ?? fallback;
}

/** Subscribe to a CSS media query, sharing one native listener per query across the app. */
export function subscribeMediaQuery(
  query: string,
  listener: () => void,
): () => void {
  return storeFor(query)?.subscribe(listener) ?? noop;
}

/** Subscribe to a CSS media query without allocating a native listener per component. */
export function useMediaQuery(query: string, serverFallback = false): boolean {
  const store = storeFor(query);
  return useSyncExternalStore(
    store ? store.subscribe : () => noop,
    store ? store.snapshot : () => serverFallback,
    () => serverFallback,
  );
}
