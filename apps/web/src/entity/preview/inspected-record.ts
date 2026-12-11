import { useSyncExternalStore } from "react";

/** Records the open inspectors show, newest last: a drilled level over its root. */
let shown: string[] = [];
let inspected: string | null = null;
const listeners = new Set<() => void>();

const keyOf = (entity: string, id: string) => `${entity}:${id}`;

const publish = (next: string[]) => {
  shown = next;
  inspected = next.at(-1) ?? null;
  for (const listener of listeners) listener();
};

/**
 * Publishes the record the open inspector shows; the returned cleanup clears
 * it, handing back to the level beneath when a drilled level closes. The hover
 * preview reads this rather than the list's state because a link to the record
 * can sit in any table beside the inspector.
 */
export function setInspectedRecord(entity: string, id: string) {
  const key = keyOf(entity, id);
  publish([...shown, key]);
  return () => {
    const index = shown.lastIndexOf(key);
    if (index !== -1) publish(shown.filter((_, at) => at !== index));
  };
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** A hover preview of this record would only repeat the inspector beside it. */
export function useIsInspected(entity: string, id: string) {
  return useSyncExternalStore(
    subscribe,
    () => inspected === keyOf(entity, id),
    () => false,
  );
}
