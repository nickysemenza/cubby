/** One day of activity: an ISO `yyyy-MM-dd` date and its count (spend,
 * meals logged, runs). A missing day is zero. */
export interface ActivityDay {
  date: string;
  count: number;
}

export interface LeveledActivity {
  date: string;
  count: number;
  level: number;
}

/**
 * Sort, de-duplicate (summing counts per date), pad the range ends with empty
 * days, and assign intensity levels 0..maxLevel by rank among positive days
 * (quantiles, so one outsized day cannot flatten the rest). Zero or negative
 * counts sit at level 0.
 */
export function activityLevels(
  days: readonly ActivityDay[],
  {
    from,
    to,
    maxLevel = 5,
    fixedLevels = false,
  }: {
    from?: string;
    to?: string;
    maxLevel?: number;
    fixedLevels?: boolean;
  } = {},
): LeveledActivity[] {
  const byDate = new Map<string, number>();
  for (const day of days) {
    if (!Number.isFinite(day.count)) continue;
    if ((from && day.date < from) || (to && day.date > to)) continue;
    byDate.set(day.date, (byDate.get(day.date) ?? 0) + day.count);
  }
  if (from && !byDate.has(from)) byDate.set(from, 0);
  if (to && !byDate.has(to)) byDate.set(to, 0);
  const positives = fixedLevels
    ? []
    : [...byDate.values()].filter((count) => count > 0).sort((a, b) => a - b);
  const levelOf = (count: number) => {
    if (count <= 0) return 0;
    if (fixedLevels) return Math.min(maxLevel, Math.round(count));
    // Lower bound: equal counts share a level.
    let lo = 0;
    let hi = positives.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((positives[mid] ?? 0) < count) lo = mid + 1;
      else hi = mid;
    }
    return Math.min(
      maxLevel,
      1 + Math.floor((lo / positives.length) * maxLevel),
    );
  };
  return [...byDate.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, count]) => ({ date, count, level: levelOf(count) }));
}
