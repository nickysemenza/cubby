/** Ledger-only discards need a shelf choice only to resolve differing units. */
export function discardNeedsShelfChoice(
  units: readonly (string | null)[],
  adjustInventory: boolean,
): boolean {
  return units.length > 1 && (adjustInventory || new Set(units).size > 1);
}
