/**
 * Choosing which pair to put in front of a ranker next, and measuring how well
 * covered the field is. Domain-neutral: concert sets and recipes both use it.
 */

export interface RankableItem {
  id: string;
  /** Fitted strength, used to pair near-equals where a judgement is most informative. */
  theta: number;
  comparisons: number;
}

export interface MatchOptions {
  /** Pairs already judged or skipped, as `pairKey` values. Never offered again. */
  excludedPairs?: ReadonlySet<string>;
  /** When present, one side of the match is drawn from these ids. */
  focusIds?: ReadonlySet<string>;
  /** Injectable for deterministic tests. */
  random?: () => number;
}

/** Stable key for an unordered pair. */
export function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * How strongly to favour an under-compared opponent over a well-matched one.
 *
 * In strength units: a gap of 3 is already lopsided (roughly 95/5), so this
 * prefers filling coverage gaps without ever pairing the very top with the
 * very bottom.
 */
const UNDER_COMPARED_BONUS = 3;
const UNDER_COMPARED_THRESHOLD = 5;
/** How many of the best-scored opponents the final pick is drawn from. */
const OPPONENT_POOL = 5;

function shuffle<T>(arr: readonly T[], random: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const left = a[i];
    const right = a[j];
    if (left === undefined || right === undefined) continue;
    a[i] = right;
    a[j] = left;
  }
  return a;
}

/** All entries tied at the fewest comparisons, in random order, then the rest by count. */
function leastCompared<T extends RankableItem>(
  items: readonly T[],
  random: () => number,
): T[] {
  if (items.length === 0) return [];
  const fewest = Math.min(...items.map((item) => item.comparisons));
  const tied = items.filter((item) => item.comparisons === fewest);
  const rest = items.filter((item) => item.comparisons !== fewest);
  // Shuffling the tie is the point: `sort` is stable, so taking [0] would
  // return the same item on every run and hammer it session after session.
  return [
    ...shuffle(tied, random),
    ...shuffle(rest, random).toSorted((a, b) => a.comparisons - b.comparisons),
  ];
}

export function selectNextMatch<T extends RankableItem>(
  items: readonly T[],
  options: MatchOptions = {},
): [T, T] | null {
  const {
    excludedPairs = new Set<string>(),
    focusIds,
    random = Math.random,
  } = options;
  if (items.length < 2) return null;

  const candidatesForA = focusIds
    ? items.filter((item) => focusIds.has(item.id))
    : items;
  if (candidatesForA.length === 0) return null;

  // Try each candidate in priority order until one still has a fresh opponent,
  // rather than giving up after one pick while others still have partners.
  for (const itemA of leastCompared(candidatesForA, random)) {
    const opponents = items.filter(
      (item) =>
        item.id !== itemA.id && !excludedPairs.has(pairKey(itemA.id, item.id)),
    );
    if (opponents.length === 0) continue;

    const scored = opponents
      .map((item) => ({
        item,
        score:
          -Math.abs(item.theta - itemA.theta) +
          (item.comparisons < UNDER_COMPARED_THRESHOLD
            ? UNDER_COMPARED_BONUS
            : 0),
      }))
      .toSorted((a, b) => b.score - a.score);

    const top = scored.slice(0, OPPONENT_POOL);
    const pick = top[Math.floor(random() * top.length)];
    if (pick === undefined) continue;
    return [itemA, pick.item];
  }

  return null;
}

export interface ComparisonStats {
  totalComparisons: number;
  itemsWithComparisons: number;
  coveragePercent: number;
  averageComparisons: number;
  stabilityPercent: number;
}

/** Comparisons per item considered enough for the ordering to settle. */
const TARGET_COMPARISONS = 10;

export function getComparisonStats(
  items: readonly RankableItem[],
): ComparisonStats {
  if (items.length === 0) {
    return {
      totalComparisons: 0,
      itemsWithComparisons: 0,
      coveragePercent: 0,
      averageComparisons: 0,
      stabilityPercent: 0,
    };
  }

  const participations = items.reduce((sum, item) => sum + item.comparisons, 0);
  // Each comparison is counted on both sides, so the distinct total is halved,
  // but the average is per item, so it is not.
  const totalComparisons = participations / 2;
  const itemsWithComparisons = items.filter(
    (item) => item.comparisons > 0,
  ).length;
  const averageComparisons = participations / items.length;

  return {
    totalComparisons: Math.round(totalComparisons),
    itemsWithComparisons,
    coveragePercent: Math.round((itemsWithComparisons / items.length) * 100),
    averageComparisons: Math.round(averageComparisons * 10) / 10,
    stabilityPercent: Math.min(
      100,
      Math.round((averageComparisons / TARGET_COMPARISONS) * 100),
    ),
  };
}
