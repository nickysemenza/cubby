import { useSyncExternalStore } from "react";

const MOBILE_QUERY = "(max-width: 767px)";

function mobileStore(query: MediaQueryList) {
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    snapshot: () => query.matches,
    subscribe(listener: () => void) {
      if (!listeners.size) query.addEventListener("change", notify);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) query.removeEventListener("change", notify);
      };
    },
  };
}

const stores = new WeakMap<
  typeof window.matchMedia,
  ReturnType<typeof mobileStore>
>();
const desktop = () => false;
const noop = () => {};
const fallback = { snapshot: desktop, subscribe: () => noop };

/** Read and subscribe to the same CSS breakpoint, sharing one native listener across cells. */
export function useIsMobile(): boolean {
  const matchMedia =
    typeof window === "undefined" ? undefined : window.matchMedia;
  let store = matchMedia && stores.get(matchMedia);
  if (matchMedia && !store) {
    store = mobileStore(window.matchMedia(MOBILE_QUERY));
    stores.set(matchMedia, store);
  }
  const { subscribe, snapshot } = store ?? fallback;
  return useSyncExternalStore(subscribe, snapshot, desktop);
}
