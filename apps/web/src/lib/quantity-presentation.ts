import { useCallback, useEffect, useState } from "react";

import type { UnitSystemPreference } from "./quantity-presentation-core";

export {
  buildWeightPresentation,
  computeDualCost,
  formatDisplayQuantity,
  groupEquivalentsByFamily,
  resolvePackageBuy,
  resolveQuantityDisplay,
  resolveRangedShort,
  UNIT_SYSTEM_PREFERENCE_OPTIONS,
  type DualCostItemInput,
  type DualCostSummary,
  type UnitSystemPreference,
} from "./quantity-presentation-core";

const STORAGE_KEY = "cubby:unit-system-preference";
const SYNC_EVENT = "cubby:unit-system-preference-change";

const isValidPreference = (value: unknown): value is UnitSystemPreference =>
  value === "auto" || value === "us" || value === "metric" || value === "all";

function readStoredPreference(): UnitSystemPreference {
  if (typeof window === "undefined") return "auto";
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return isValidPreference(raw) ? raw : "auto";
  } catch {
    // SILENT: localStorage can throw in restricted/private browser contexts.
    return "auto";
  }
}

/**
 * Shared unit-system display preference across Shopping List, Meal detail,
 * and Recipe detail. Persisted to `localStorage` and kept in sync across
 * mounted views in the same window.
 */
export function useUnitSystemPreference(): readonly [
  UnitSystemPreference,
  (next: UnitSystemPreference) => void,
] {
  const [preference, setPreferenceState] =
    useState<UnitSystemPreference>(readStoredPreference);

  useEffect(() => {
    const onSync = (event: Event) => {
      if (event instanceof CustomEvent && isValidPreference(event.detail)) {
        setPreferenceState(event.detail);
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY && isValidPreference(event.newValue)) {
        setPreferenceState(event.newValue);
      }
    };
    window.addEventListener(SYNC_EVENT, onSync);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(SYNC_EVENT, onSync);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const setPreference = useCallback((next: UnitSystemPreference) => {
    setPreferenceState(next);
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // SILENT: localStorage quota or private-mode failures shouldn't block preference updates.
    }
    window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: next }));
  }, []);

  return [preference, setPreference] as const;
}
