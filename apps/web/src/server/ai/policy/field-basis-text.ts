export const MAX_BASIS_VALUE_LENGTH = 500;

export function normalizeBasisValue(
  raw: string | null | undefined,
  limit = MAX_BASIS_VALUE_LENGTH,
): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim().slice(0, limit);
  return trimmed === "" ? null : trimmed;
}

/** Every basis value as one text for name matching against a roster. */
export const basisText = (basis: Readonly<Record<string, string | null>>) =>
  Object.values(basis).filter(Boolean).join("\n");
