export const OTHER_BUCKET = "__other__";
export const ROLLUP_BUCKET = "__rollup__";

export interface CountedGroup {
  key: string;
  label: string;
  count: number;
  resolution?: "unresolved";
}

export interface FoldedGroup {
  key: string;
  label: string;
  resolution?: "unresolved";
}

/**
 * Fix group membership from the current window (top-N by positive count desc,
 * then key asc), keeping current/prior unresolved groups and emitting Other
 * (or "Other (prior only)") when folded current or prior-only groups exist.
 */
export function selectFoldedGroups(
  current: readonly CountedGroup[],
  previous: readonly CountedGroup[] | null,
  topN: number,
): FoldedGroup[] {
  const named = current
    .filter((g) => g.resolution !== "unresolved" && g.count > 0)
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  const currentByKey = new Map(current.map((g) => [g.key, g]));
  const previousByKey = new Map(previous?.map((g) => [g.key, g]) ?? []);
  const reservedKeys = new Set(
    [...current, ...(previous ?? [])]
      .filter((g) => g.resolution === "unresolved")
      .map((g) => g.key),
  );
  const unresolved: FoldedGroup[] = [...reservedKeys].map((key) => {
    const group = currentByKey.get(key) ?? previousByKey.get(key)!;
    return { key: group.key, label: group.label, resolution: "unresolved" };
  });

  const kept: FoldedGroup[] = named
    .slice(0, topN)
    .map(({ key, label }) => ({ key, label }));
  const keptKeys = new Set([...kept, ...unresolved].map((g) => g.key));
  const foldedCount = Math.max(0, named.length - topN);
  const hasPriorOther = Boolean(
    previous?.some((g) => !keptKeys.has(g.key) && g.count > 0),
  );
  const hasOther = foldedCount > 0 || hasPriorOther;
  const otherGroup: FoldedGroup = {
    key: OTHER_BUCKET,
    label: foldedCount > 0 ? `Other (${foldedCount})` : "Other (prior only)",
  };
  return [...kept, ...(hasOther ? [otherGroup] : []), ...unresolved];
}
