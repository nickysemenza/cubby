/**
 * Deterministic one-to-one mutual-claim pairing between two indexed collections.
 * An item on the left pairs with an item on the right only when it matches
 * exactly one right item and no other left item claims that same right item.
 */
export function pairMutuallyUnique<L, R>(
  left: readonly L[],
  right: readonly R[],
  matches: (leftItem: L, rightItem: R) => boolean,
): {
  pairs: Map<number, number>;
  ambiguous: number;
  unmatched: number;
  unmatchedIndices: ReadonlySet<number>;
} {
  const candidates = left.map((leftItem) =>
    right.flatMap((rightItem, rightIndex) =>
      matches(leftItem, rightItem) ? [rightIndex] : [],
    ),
  );
  const claims = new Map<number, number>();
  for (const found of candidates) {
    for (const rightIndex of found) {
      claims.set(rightIndex, (claims.get(rightIndex) ?? 0) + 1);
    }
  }
  const pairs = new Map<number, number>();
  let ambiguous = 0;
  const unmatchedIndices = new Set<number>();
  candidates.forEach((found, leftIndex) => {
    if (found.length === 0) unmatchedIndices.add(leftIndex);
    else if (found.length > 1 || claims.get(found[0]!) !== 1) ambiguous++;
    else pairs.set(leftIndex, found[0]!);
  });
  return {
    pairs,
    ambiguous,
    unmatched: unmatchedIndices.size,
    unmatchedIndices,
  };
}
