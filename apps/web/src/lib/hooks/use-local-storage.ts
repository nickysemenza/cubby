import { useCallback, useRef, useSyncExternalStore } from "react";
import { z } from "zod";

type StorageValue<Schema extends z.ZodType> = z.output<Schema>;
type StorageUpdater<Value> = Value | ((previous: Value) => Value);

function isStorageUpdater<Value>(
  value: StorageUpdater<Value>,
): value is (previous: Value) => Value {
  return typeof value === "function";
}

export function useLocalStorage<Schema extends z.ZodType>(
  key: string,
  schema: Schema,
  initialValue: StorageValue<Schema>,
): [
  StorageValue<Schema>,
  (value: StorageUpdater<StorageValue<Schema>>) => void,
] {
  // Cache the parsed value to avoid infinite loops from JSON.parse returning new objects
  const cache = useRef<{
    raw: string | null;
    parsed: StorageValue<Schema>;
  }>({
    raw: null,
    parsed: initialValue,
  });

  const subscribe = useCallback(
    (callback: () => void) => {
      const handleStorageChange = (e: StorageEvent) => {
        if (e.key === key || e.key === null) {
          callback();
        }
      };

      window.addEventListener("storage", handleStorageChange);
      return () => window.removeEventListener("storage", handleStorageChange);
    },
    [key],
  );

  const getSnapshot = useCallback(() => {
    try {
      const item = window.localStorage.getItem(key);
      if (item !== cache.current.raw) {
        let value = initialValue;
        if (item !== null) {
          try {
            const parsed = schema.safeParse(JSON.parse(item));
            if (parsed.success) value = parsed.data;
          } catch (error) {
            // SILENT: corrupt localStorage JSON falls back to initialValue so the UI stays usable.
            console.error(`Error parsing localStorage key "${key}":`, error);
          }
        }
        cache.current = { raw: item, parsed: value };
      }
      return cache.current.parsed;
    } catch (error) {
      console.error(`Error loading localStorage key "${key}":`, error);
      return initialValue;
    }
  }, [key, schema, initialValue]);

  const getServerSnapshot = useCallback(() => initialValue, [initialValue]);

  const storedValue = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerSnapshot,
  );

  const setValue = useCallback(
    (value: StorageUpdater<StorageValue<Schema>>) => {
      try {
        const currentValue = getSnapshot();
        const valueToStore = isStorageUpdater(value)
          ? value(currentValue)
          : value;

        const serializedNext = JSON.stringify(valueToStore);
        const serializedPrev = JSON.stringify(currentValue);
        if (serializedNext === undefined) {
          window.localStorage.removeItem(key);
        } else {
          window.localStorage.setItem(key, serializedNext);
        }
        window.dispatchEvent(
          new StorageEvent("storage", {
            key,
            newValue: serializedNext ?? null,
            oldValue: serializedPrev ?? null,
            storageArea: window.localStorage,
          }),
        );
      } catch (error) {
        // SILENT: a failed storage write (quota/privacy mode) leaves the previous value in place.
        console.error(`Error setting localStorage key "${key}":`, error);
      }
    },
    [key, getSnapshot],
  );

  return [storedValue, setValue];
}
