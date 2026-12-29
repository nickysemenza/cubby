import type {
  RankingConsensusEntryOut,
  RankingLeaderboardEntryOut,
  RankingScope,
  RankingTargetSummaryOut,
} from "@cubby/schemas/ranking";

import { roundStars } from "~/domains/ranking/lib/scale";
import { formatCount, formatDecimal } from "~/lib/number-format";
import type { SortState } from "~/ui/primitives/sortable-head";

/** Column heading for what a scope ranks. */
export const RANKING_ITEM_LABEL = {
  "outing_sets:shows": "Show",
  recipes: "Recipe",
  products: "Product",
} as const satisfies Record<RankingScope, string>;

/** Where an empty ranking sends the member. */
export const RANKING_BROWSE = {
  "outing_sets:shows": { to: "/outings", label: "Browse outings" },
  recipes: { to: "/recipes", label: "Browse recipes" },
  products: { to: "/products", label: "Browse products" },
} as const satisfies Record<RankingScope, { to: string; label: string }>;

/** Strength on the fitted logit scale, with its standard error. */
export function formatTheta(theta: number, se: number): string {
  return `${theta >= 0 ? "+" : "−"}${formatDecimal(Math.abs(theta), 2)} ± ${formatDecimal(se, 2)}`;
}

export function formatRecord(entry: {
  wins: number;
  losses: number;
  draws: number;
}): string {
  return `${formatCount(entry.wins)}–${formatCount(entry.losses)}–${formatCount(entry.draws)}`;
}

export function formatStars(stars: number): string {
  return formatDecimal(roundStars(stars), 1);
}

/** Recency moves a show's displayed stars only when it shifts the tenth. */
export function recencyShifted(entry: {
  stars: number | null;
  displayStars: number | null;
}): boolean {
  return (
    entry.stars != null &&
    entry.displayStars != null &&
    formatStars(entry.stars) !== formatStars(entry.displayStars)
  );
}

type SortDirection = "asc" | "desc";
export type LeaderboardSortKey =
  | "rank"
  | "theta"
  | "comparisons"
  | "wins"
  | "date"
  | "stars";

export type ConsensusSortKey = "rank" | "theta" | "comparisons";

/** Rank reads best-first ascending; every measure reads best-first descending. */
function defaultDirection(key: string): SortDirection {
  return key === "rank" ? "asc" : "desc";
}

export function nextSort<Key extends string>(
  current: SortState<Key>,
  key: Key,
): SortState<Key> {
  if (current.key !== key) return { key, direction: defaultDirection(key) };
  return { key, direction: current.direction === "asc" ? "desc" : "asc" };
}

/** Nulls (an undated set, an uncalibrated star) sort last in either direction. */
function compareNullable(
  a: number | string | null,
  b: number | string | null,
  direction: SortDirection,
): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const order = a < b ? -1 : 1;
  return direction === "asc" ? order : -order;
}

function leaderboardValue(
  entry: RankingLeaderboardEntryOut,
  key: LeaderboardSortKey,
): number | string | null {
  switch (key) {
    case "rank":
      return entry.rank;
    case "theta":
      return entry.theta;
    case "comparisons":
      return entry.comparisons;
    case "wins":
      return entry.wins;
    case "date":
      return entry.target.date;
    case "stars":
      return entry.displayStars ?? entry.stars;
  }
}

export function sortLeaderboard(
  entries: readonly RankingLeaderboardEntryOut[],
  sort: SortState<LeaderboardSortKey>,
): RankingLeaderboardEntryOut[] {
  return entries.toSorted(
    (a, b) =>
      compareNullable(
        leaderboardValue(a, sort.key),
        leaderboardValue(b, sort.key),
        sort.direction,
      ) || a.rank - b.rank,
  );
}

function consensusComparisons(entry: RankingConsensusEntryOut): number {
  return entry.perMemberComparisons.reduce(
    (total, member) => total + member.comparisons,
    0,
  );
}

export function sortConsensus(
  entries: readonly RankingConsensusEntryOut[],
  sort: SortState<ConsensusSortKey>,
): RankingConsensusEntryOut[] {
  const value = (entry: RankingConsensusEntryOut) =>
    sort.key === "rank"
      ? entry.rank
      : sort.key === "theta"
        ? entry.theta
        : consensusComparisons(entry);
  return entries.toSorted(
    (a, b) =>
      compareNullable(value(a), value(b), sort.direction) || a.rank - b.rank,
  );
}

/** Mean judgements per ranked item; each entry counts its own comparisons. */
export function averageComparisons(
  entries: readonly { comparisons: number }[],
): number {
  if (entries.length === 0) return 0;
  return (
    entries.reduce((total, entry) => total + entry.comparisons, 0) /
    entries.length
  );
}

/** The optional cover a `products` target carries, as shared media reads it. */
export const targetImage = ({
  photoUrl,
}: Pick<RankingTargetSummaryOut, "photoUrl">) =>
  photoUrl ? { url: photoUrl } : undefined;
