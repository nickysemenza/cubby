import type { ColumnVisibilityState } from "@tanstack/react-table";

/** Presentation-only geometry, independent of the list's read projection. */
interface AdaptiveColumn {
  id: string;
  width: number;
  required: boolean;
}

export interface AdaptiveMeasurement {
  width: number;
  columns: readonly AdaptiveColumn[];
}

export function adaptiveVisibility(
  measurement: AdaptiveMeasurement | null,
  base: ColumnVisibilityState,
  overrides: ColumnVisibilityState,
  priority: readonly string[] = [],
): ColumnVisibilityState {
  if (!measurement || measurement.width <= 0) return { ...base, ...overrides };
  const result = { ...base, ...overrides };
  const eligible = measurement.columns.filter(
    ({ id }) => (overrides[id] ?? base[id]) !== false,
  );
  // The table keeps column groups contiguous. Budget their important fields
  // first so an unrelated sibling cannot displace a date or amount.
  const rank = new Map(priority.map((id, index) => [id, index]));
  eligible.sort(
    (a, b) =>
      (rank.get(a.id) ?? priority.length) - (rank.get(b.id) ?? priority.length),
  );
  let remaining = measurement.width;
  for (const column of eligible) {
    if (column.required || overrides[column.id] === true) {
      result[column.id] = true;
      remaining -= column.width;
    }
  }
  for (const column of eligible) {
    if (column.required || overrides[column.id] === true) continue;
    const fits = column.width <= remaining;
    result[column.id] = fits;
    if (fits) remaining -= column.width;
  }
  return result;
}

interface AdaptiveBinding {
  report: (measurement: AdaptiveMeasurement) => void;
  applyLayout: (isDefault: boolean) => void;
  customization: () => {
    visibility: ColumnVisibilityState;
    customized: boolean;
  };
}
const bindings = new WeakMap<object, AdaptiveBinding>();
export const hasAdaptiveLayout = (table: object) => bindings.has(table);

export function bindAdaptiveLayout(table: object, binding: AdaptiveBinding) {
  bindings.set(table, binding);
}
export function reportAdaptiveLayout(
  table: object,
  measurement: AdaptiveMeasurement,
) {
  bindings.get(table)?.report(measurement);
}
export function applyAdaptiveLayout(table: object, isDefault: boolean) {
  bindings.get(table)?.applyLayout(isDefault);
}

export function adaptiveCustomization(table: object) {
  return bindings.get(table)?.customization();
}
