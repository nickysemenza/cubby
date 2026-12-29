import type {
  OutingShortcode,
  ProductShortcode,
  RankingComparisonId,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { OutingSetType } from "@cubby/schemas/outing-fields";
import type {
  RankingCoverageStatsOut,
  RankingOutcome,
  RankingScope,
  RankingTargetSummaryOut,
} from "@cubby/schemas/ranking";

import {
  fitBradleyTerry,
  outcomesFromComparisons,
  type BradleyTerryFit,
} from "./bradley-terry";
import {
  concertSortKey,
  headToHead,
  ranksFromFit,
  splitSessions,
  type HeadToHeadRecord,
  type RankSortKey,
  type TimedComparison,
} from "./insights";
import { pairKey, selectNextMatch } from "./matchmaking";
import { starsFromTheta } from "./scale";

/** Comparisons per item considered enough for the ordering to settle (matches matchmaking). */
const TARGET_COMPARISONS_PER_ITEM = 10;

interface RankingTargetRefs {
  outing: OutingShortcode;
  recipe: RecipeShortcode;
  product: ProductShortcode;
}

export interface RankingTarget<
  Kind extends keyof RankingTargetRefs = keyof RankingTargetRefs,
> {
  /** Boundary id: OutingSet UUID (`outing_sets:shows`), or the Recipe or Product shortcode. */
  id: string;
  /** Stored comparison endpoint: OutingSetId, RecipeId or ProductId. */
  internalId: string;
  /**
   * Fit and tie-break key. Concerts freeze it to `publicSlug ?? id` so the fit
   * accumulates in the legacy ranker's order and ties break identically.
   */
  fitId: string;
  label: string;
  subtitle: string | null;
  date: string | null;
  entityRef: RankingTargetRefs[Kind] | null;
  entityKind: Kind;
  entityName?: string | null;
  placeName?: string | null;
  photoUrl?: string | null;
  setType: OutingSetType | null;
  seedRating: number | null;
  seedTheta: number;
  alpha: number;
}

export interface StoredComparison {
  id: RankingComparisonId;
  /** Internal endpoint ids (OutingSetId, RecipeId or ProductId). */
  aId: string;
  bId: string;
  outcome: RankingOutcome;
  isRecheck: boolean;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
  voidedAt: Date | null;
}

export interface RankingRevisionInput {
  scope: RankingScope;
  /** The category whose Products are ranked, for `products`. */
  categoryId?: string;
  ledgerPartyId: string;
  targets: readonly Pick<
    RankingTarget,
    "fitId" | "internalId" | "seedRating" | "alpha" | "setType"
  >[];
  /** Every stored row for the member and scope, voided ones included. */
  comparisons: readonly StoredComparison[];
  /** `YYYY-MM-DD` of `asOf` when concert recency feeds the result, else null. */
  recencyDay?: string | null;
  /** View flags that change the output but not the fit. */
  view?: string;
}

export interface CachedRankingFit {
  /** Fit of every active judgement. */
  afterFit: BradleyTerryFit;
  /** Fit without the latest session; null when there is no earlier session. */
  beforeFit: BradleyTerryFit | null;
}

export interface RankingFitCache {
  get(key: string): CachedRankingFit | undefined;
  set(key: string, value: CachedRankingFit): void;
  readonly size: number;
  clear(): void;
}

interface RankingComputationInput {
  targets: readonly RankingTarget[];
  /** Every stored row for the member and scope; voided rows and skips are filtered here. */
  comparisons: readonly StoredComparison[];
  /** Fit ids ranked against each other (the fit itself always covers every target). */
  rankedFitIds: readonly string[];
  sortKey: RankSortKey;
  /** Revision of the fit inputs; enables the cache when present. */
  fitKey?: string;
  cache?: RankingFitCache;
}

export interface RankingComputation {
  fit: BradleyTerryFit;
  hasPreviousSession: boolean;
  ranks: Map<string, number>;
  /** Places gained (+) or lost (−) in the latest session, by fit id; absent = unmoved. */
  movement: Map<string, number>;
  records: Map<string, HeadToHeadRecord>;
  /** Active, non-skip judgements between two targets, oldest first, by fit id. */
  judged: (TimedComparison & { row: StoredComparison })[];
  /** Active rows (skips included) between two targets. */
  activeRows: StoredComparison[];
  skips: number;
}

interface ChosenMatch {
  a: RankingTarget;
  b: RankingTarget;
  isRecheck: boolean;
  reason: string;
}

const timeOf = (value: Date | null): string =>
  value === null ? "-" : String(value.getTime());

/** A concert's calendar day as the recency clock reads it (UTC midnight). */
export function concertInstant(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

/**
 * Canonical, order-independent material over everything a fit reads: scope,
 * member, eligible targets with priors and set types, every comparison row
 * with its outcome and create/update/void instants, optional recency day, and
 * view flags. Callers hash this with SHA-256 to derive the revision and cache
 * key.
 */
export function rankingRevisionMaterial(input: RankingRevisionInput): string {
  const targets = input.targets
    .map(
      (target) =>
        `${target.fitId}=${target.internalId}:${target.seedRating ?? "-"}:${target.alpha}:${target.setType ?? "-"}`,
    )
    .toSorted();
  const comparisons = input.comparisons
    .map(
      (row) =>
        `${row.id}:${row.aId}:${row.bId}:${row.outcome}:${row.isRecheck ? 1 : 0}:${timeOf(row.createdAt)}:${timeOf(row.updatedAt)}:${timeOf(row.voidedAt)}`,
    )
    .toSorted();
  return [
    `scope=${input.scope}`,
    ...(input.categoryId ? [`category=${input.categoryId}`] : []),
    `party=${input.ledgerPartyId}`,
    `targets=${targets.length}`,
    ...targets,
    `comparisons=${comparisons.length}`,
    ...comparisons,
    `recency=${input.recencyDay ?? "-"}`,
    `view=${input.view ?? "-"}`,
  ].join("\n");
}

export function computeRanking(
  input: RankingComputationInput,
): RankingComputation {
  const fitIdByInternal = new Map(
    input.targets.map((target) => [target.internalId, target.fitId]),
  );
  const activeRows: StoredComparison[] = [];
  const judged: (TimedComparison & { row: StoredComparison })[] = [];
  let skips = 0;
  const ordered = input.comparisons.toSorted(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  for (const row of ordered) {
    if (row.voidedAt !== null) continue;
    const a = fitIdByInternal.get(row.aId);
    const b = fitIdByInternal.get(row.bId);
    if (a === undefined || b === undefined || a === b) continue;
    activeRows.push(row);
    if (row.outcome === "skip") {
      skips++;
      continue;
    }
    judged.push({
      a,
      b,
      winner: row.outcome === "a" ? a : row.outcome === "b" ? b : null,
      timestamp: row.createdAt.getTime(),
      row,
    });
  }

  const fitItems = input.targets.map((target) => ({
    id: target.fitId,
    seedTheta: target.seedTheta,
    alpha: target.alpha,
  }));
  const known = new Set(fitItems.map((item) => item.id));
  const fitUnder = (comparisons: readonly TimedComparison[]) =>
    fitBradleyTerry(
      fitItems,
      outcomesFromComparisons(comparisons, known).outcomes,
    );

  let cached =
    input.fitKey !== undefined ? input.cache?.get(input.fitKey) : undefined;
  if (cached === undefined) {
    const sessions = splitSessions(judged);
    cached = {
      afterFit: fitUnder(judged),
      beforeFit:
        sessions.length >= 2 ? fitUnder(sessions.slice(0, -1).flat()) : null,
    };
    if (input.fitKey !== undefined) input.cache?.set(input.fitKey, cached);
  }

  const ranks = ranksFromFit(
    cached.afterFit,
    input.rankedFitIds,
    input.sortKey,
  );
  const movement = new Map<string, number>();
  if (cached.beforeFit !== null) {
    const before = ranksFromFit(
      cached.beforeFit,
      input.rankedFitIds,
      input.sortKey,
    );
    for (const [id, rank] of ranks) {
      const previous = before.get(id);
      if (previous !== undefined && previous !== rank)
        movement.set(id, previous - rank);
    }
  }

  return {
    fit: cached.afterFit,
    hasPreviousSession: cached.beforeFit !== null,
    ranks,
    movement,
    records: headToHead(judged),
    judged,
    activeRows,
    skips,
  };
}

/** The concert leaderboard sort: stars plus the recency offset, or plain stars. */
export function showSortKey(
  targets: readonly RankingTarget[],
  asOf: Date,
  includeRecency: boolean,
): RankSortKey {
  if (!includeRecency) return (_id, theta) => starsFromTheta(theta);
  const dates = new Map<string, Date>();
  for (const target of targets) {
    if (target.date !== null)
      dates.set(target.fitId, concertInstant(target.date));
  }
  return concertSortKey(dates, asOf);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

export function coverageStats(
  ranked: readonly RankingTarget[],
  computation: RankingComputation,
): RankingCoverageStatsOut {
  const counts = ranked.map(
    (target) => computation.fit.items.get(target.fitId)?.comparisons ?? 0,
  );
  const compared = counts.filter((count) => count > 0).length;
  return {
    totalItems: ranked.length,
    totalComparisons: computation.activeRows.length,
    activeComparisons: computation.judged.length,
    skips: computation.skips,
    uncomparedCount: ranked.length - compared,
    minComparisons: counts.length === 0 ? 0 : Math.min(...counts),
    medianComparisons: median(counts),
    targetComparisonsPerItem: TARGET_COMPARISONS_PER_ITEM,
    coverageRatio: ranked.length === 0 ? 0 : compared / ranked.length,
  };
}

export function targetSummary<Kind extends keyof RankingTargetRefs>(
  target: RankingTarget<Kind>,
): Omit<RankingTargetSummaryOut, "entityRef" | "entityKind"> &
  Pick<RankingTarget<Kind>, "entityRef" | "entityKind"> {
  return {
    id: target.id,
    label: target.label,
    subtitle: target.subtitle,
    date: target.date,
    entityRef: target.entityRef,
    entityKind: target.entityKind,
    entityName: target.entityName ?? null,
    placeName: target.placeName ?? null,
    photoUrl: target.photoUrl ?? null,
    setType: target.setType,
    seedRating: target.seedRating,
  };
}

/** Targets a member sees ranked: comedy sets only when asked for (they stay in the fit regardless). */
export function rankedTargetsFor<Kind extends keyof RankingTargetRefs>(
  scope: RankingScope,
  targets: readonly RankingTarget<Kind>[],
  includeComedy: boolean,
): RankingTarget<Kind>[] {
  if (scope !== "outing_sets:shows" || includeComedy) return [...targets];
  return targets.filter((target) => target.setType !== "comedy");
}

/**
 * A fresh pair first (never-judged and never-skipped, outside the caller's
 * exclusions), favouring under-compared targets against near-equals. Once
 * every pair has been judged, re-ask the oldest judgement so stale opinions
 * get refreshed.
 */
export function chooseMatch(
  ranked: readonly RankingTarget[],
  computation: RankingComputation,
  options: {
    excludePairKeys: readonly string[];
    focusTargetIds: readonly string[];
    random?: () => number;
  },
): ChosenMatch | null {
  const byFitId = new Map(ranked.map((target) => [target.fitId, target]));
  const byInternal = new Map(
    ranked.map((target) => [target.internalId, target]),
  );
  const callerExcluded = new Set(options.excludePairKeys);
  const excluded = new Set(callerExcluded);
  for (const row of computation.activeRows) {
    const a = byInternal.get(row.aId);
    const b = byInternal.get(row.bId);
    if (a && b) excluded.add(pairKey(a.id, b.id));
  }
  const focus =
    options.focusTargetIds.length > 0
      ? new Set(options.focusTargetIds)
      : undefined;
  const items = ranked
    .map((target) => ({
      id: target.id,
      theta: computation.fit.items.get(target.fitId)?.theta ?? target.seedTheta,
      comparisons: computation.fit.items.get(target.fitId)?.comparisons ?? 0,
      target,
    }))
    .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const fresh = selectNextMatch(items, {
    excludedPairs: excluded,
    focusIds: focus,
    random: options.random,
  });
  if (fresh) {
    return {
      a: fresh[0].target,
      b: fresh[1].target,
      isRecheck: false,
      reason: focus
        ? "Focus target paired with a near-equal it has not met yet."
        : "Least-compared target paired with a near-equal it has not met yet.",
    };
  }
  for (const comparison of computation.judged) {
    const a = byFitId.get(comparison.a);
    const b = byFitId.get(comparison.b);
    if (!a || !b) continue;
    if (callerExcluded.has(pairKey(a.id, b.id))) continue;
    if (focus && !focus.has(a.id) && !focus.has(b.id)) continue;
    return {
      a,
      b,
      isRecheck: true,
      reason: "Every pair has been judged; rechecking the oldest judgement.",
    };
  }
  return null;
}
