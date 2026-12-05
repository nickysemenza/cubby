import { useSyncExternalStore } from "react";

const LENS_KEY = "cubby.machineryLens";
const listeners = new Set<() => void>();

function read(): boolean {
  try {
    return window.localStorage.getItem(LENS_KEY) === "true";
  } catch {
    // SILENT: storage blocked (private mode, previews) reads as off.
    return false;
  }
}

let current: boolean | undefined;

function write(next: boolean) {
  current = next;
  try {
    window.localStorage.setItem(LENS_KEY, String(next));
  } catch {
    // SILENT: storage blocked keeps the lens for this page only.
  }
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== LENS_KEY) return;
  current = event.newValue === "true";
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.removeEventListener("storage", onStorage);
      current = undefined;
    }
  };
}

const getSnapshot = () => (current ??= read());
const getServerSnapshot = () => false;
const setOn = (next: boolean) => write(next);
const toggle = () => write(!getSnapshot());

/**
 * The Machinery lens: one browser-local switch that reveals codes,
 * provenance and quality marks across pages plus the dev bar. Every caller
 * shares one store, so the palette, the hotkey and the bar agree, and other
 * tabs follow through the storage event.
 */
export function useMachineryLens() {
  const on = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return { on, setOn, toggle };
}
