/**
 * What a comparison log says beyond the fitted numbers: each item's
 * head-to-head record and how the order moved in the latest ranking session.
 */
import {
  fitBradleyTerry,
  outcomesFromComparisons,
  type BradleyTerryFit,
  type BradleyTerryItem,
  type RankingComparison,
} from "./bradley-terry";
import { pairKey } from "./matchmaking";
import { applyRecencyToStars, starsFromTheta } from "./scale";

/** A comparison with the timestamp insights need to order and session it. */
export type TimedComparison = RankingComparison & { timestamp: number };

export interface HeadToHeadRecord {
  wins: number;
  losses: number;
  draws: number;
}

/**
 * Win/loss/draw record per item, counting each opponent once.
 *
 * A pair can be judged more than once (rechecks deliberately re-ask old
 * judgements), and the latest verdict is the current opinion. Counting every
 * record would show a re-asked pair as 2-0, which reads as two opponents
 * beaten. On equal timestamps the later entry in input order wins.
 */
export function headToHead(
  comparisons: readonly TimedComparison[],
): Map<string, HeadToHeadRecord> {
  const latest = new Map<string, TimedComparison>();
  for (const comparison of comparisons) {
    const key = pairKey(comparison.a, comparison.b);
    const previous = latest.get(key);
    if (!previous || comparison.timestamp >= previous.timestamp) {
      latest.set(key, comparison);
    }
  }

  const records = new Map<string, HeadToHeadRecord>();
  const recordFor = (id: string): HeadToHeadRecord => {
    let record = records.get(id);
    if (!record) {
      record = { wins: 0, losses: 0, draws: 0 };
      records.set(id, record);
    }
    return record;
  };

  for (const { a, b, winner } of latest.values()) {
    if (winner === null) {
      recordFor(a).draws++;
      recordFor(b).draws++;
    } else {
      recordFor(winner).wins++;
      recordFor(winner === a ? b : a).losses++;
    }
  }
  return records;
}

/**
 * A new session starts after strictly more than this much quiet. Ranking
 * happens in sittings of judgements minutes apart, with days between sittings.
 */
export const SESSION_GAP_MS = 6 * 60 * 60 * 1000;

/** Comparisons grouped into sittings, oldest first. */
export function splitSessions<T extends TimedComparison>(
  comparisons: readonly T[],
): T[][] {
  const sorted = comparisons.toSorted((a, b) => a.timestamp - b.timestamp);
  const sessions: T[][] = [];
  let current: T[] = [];
  let previous: number | undefined;
  for (const comparison of sorted) {
    if (
      previous !== undefined &&
      comparison.timestamp - previous > SESSION_GAP_MS
    ) {
      sessions.push(current);
      current = [];
    }
    current.push(comparison);
    previous = comparison.timestamp;
  }
  if (current.length > 0) sessions.push(current);
  return sessions;
}

/**
 * Leaderboard sort key for an item, higher first. Called with the fitted theta
 * (0 when the item is missing from the fit). The same function is applied to
 * both fits `rankMovement` compares, so any clock it closes over is shared.
 */
export type RankSortKey = (id: string, theta: number) => number;

/** Rank by raw fitted strength. The default, and what non-concert rankings use. */
export const thetaSortKey: RankSortKey = (_id, theta) => theta;

/**
 * The concert leaderboard sort key: stars from theta plus the recency boost
 * against one explicit clock.
 */
export function concertSortKey(
  datesById: ReadonlyMap<string, Date>,
  currentInstant: Date,
): RankSortKey {
  return (id, theta) => {
    const date = datesById.get(id);
    if (date === undefined) throw new Error(`missing concert date for ${id}`);
    return applyRecencyToStars(starsFromTheta(theta), date, currentInstant);
  };
}

/**
 * Leaderboard position (1-based) of every ranked id under one fit. Ties break
 * by `id.localeCompare`, matching the legacy concert leaderboard.
 */
export function ranksFromFit(
  fit: BradleyTerryFit,
  rankedIds: readonly string[],
  sortKey: RankSortKey = thetaSortKey,
): Map<string, number> {
  const order = rankedIds
    .map((id) => ({ id, key: sortKey(id, fit.items.get(id)?.theta ?? 0) }))
    .toSorted((a, b) => b.key - a.key || a.id.localeCompare(b.id));
  return new Map(order.map((entry, index) => [entry.id, index + 1]));
}

export interface RankMovementOptions {
  comparisons: readonly TimedComparison[];
  /** Every item in the fit, including those that never appear on the leaderboard. */
  fitItems: readonly BradleyTerryItem[];
  /** The items ranked against each other on the page. */
  rankedIds: readonly string[];
  /** Default prior strength; per-item `alpha` overrides still apply. */
  alpha?: number;
  sortKey?: RankSortKey;
  /** Already-computed fit of the full log, to avoid refitting it. Must use the same items and alpha. */
  afterFit?: BradleyTerryFit;
}

/**
 * Places each item gained (+) or lost (−) in the latest ranking session.
 *
 * Refits without that session's judgements and compares positions. Both fits
 * use the same items, priors, sort key (and so the same clock) and tie-break,
 * so the difference is only what the latest judgements did. An item absent
 * from the map didn't move, or there is no earlier session to compare against.
 * Comparisons that reference ids outside `fitItems` are dropped from both fits.
 */
export function rankMovement(
  options: RankMovementOptions,
): Map<string, number> {
  const sessions = splitSessions(options.comparisons);
  const movement = new Map<string, number>();
  if (sessions.length < 2) return movement;

  const known = new Set(options.fitItems.map((item) => item.id));
  const sortKey = options.sortKey ?? thetaSortKey;
  const fitUnder = (
    comparisons: readonly TimedComparison[],
  ): BradleyTerryFit => {
    const { outcomes } = outcomesFromComparisons(comparisons, known);
    return fitBradleyTerry(options.fitItems, outcomes, {
      alpha: options.alpha,
    });
  };

  const before = ranksFromFit(
    fitUnder(sessions.slice(0, -1).flat()),
    options.rankedIds,
    sortKey,
  );
  const after = ranksFromFit(
    options.afterFit ?? fitUnder(sessions.flat()),
    options.rankedIds,
    sortKey,
  );
  for (const [id, rank] of after) {
    const previous = before.get(id);
    if (previous !== undefined && previous !== rank) {
      movement.set(id, previous - rank);
    }
  }
  return movement;
}
