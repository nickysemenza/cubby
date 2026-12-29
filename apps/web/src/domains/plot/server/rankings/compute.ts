import { estimateFigure, type MeasureEstimate } from "@cubby/schemas/nutrition";
import type {
  PlotFoodFavoriteItem,
  PlotFoodFavorites,
  PlotForgottenFavoriteCandidate,
  PlotForgottenFavorites,
  PlotHeadToHeadCell,
  PlotHeadToHeadCellState,
  PlotHeadToHeadMatrixItem,
  PlotMethodComparisonMember,
  PlotMethodComparisonRow,
  PlotRankCorrelation,
  PlotRankingEvolution,
  PlotRankingMethodComparison,
  PlotRankingMover,
  PlotRankingRecipePool,
  PlotRankingScope,
  PlotRankingSession,
  PlotRankingTrack,
} from "@cubby/schemas/plot";
import type { RecipeYield } from "@cubby/schemas/recipe-shared";

import {
  fitBradleyTerry,
  outcomesFromComparisons,
} from "~/domains/ranking/lib/bradley-terry";
import {
  computeRanking,
  concertInstant,
  rankedTargetsFor,
  showSortKey,
  targetSummary,
  type RankingComputation,
  type RankingTarget,
  type StoredComparison,
} from "~/domains/ranking/lib/compute-ranking";
import type { ConsensusResult } from "~/domains/ranking/lib/consensus";
import {
  ranksFromFit,
  SESSION_GAP_MS,
  splitSessions,
  thetaSortKey,
  type RankSortKey,
  type TimedComparison,
} from "~/domains/ranking/lib/insights";
import {
  applyRecencyToStars,
  roundStars,
  starsFromTheta,
} from "~/domains/ranking/lib/scale";
import { householdLocalDate } from "~/lib/household-date";

/** Plots draw shows and recipes, never Products. */
export type PlotRankingTarget = RankingTarget<"outing" | "recipe">;
import {
  countsAsActualIntake,
  resolveMealIntake,
  type IntakeClock,
} from "~/lib/meal-intake";
import { resolveRecipeServingBounds } from "~/lib/recipe-servings";

const MAX_MATRIX_ITEMS = 12;

const RETROSPECTIVE_HISTORY_DISCLOSURE =
  "Retrospective replay: each session refits Bradley-Terry strengths using only active, non-skip comparisons recorded up to that session's close and targets eligible by that date. It reconstructs what the model would have shown then, not a stored historical snapshot.";

function calendarDaysBetween(from: string, to: string): number {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  return Math.round(
    (Date.UTC(ty!, tm! - 1, td) - Date.UTC(fy!, fm! - 1, fd)) / 86_400_000,
  );
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function makeSortKey(
  scope: PlotRankingScope,
  targets: readonly PlotRankingTarget[],
  asOf: Date,
  includeRecency: boolean,
): RankSortKey {
  return scope === "outing_sets:shows"
    ? showSortKey(targets, asOf, includeRecency)
    : thetaSortKey;
}

function displayStarsFor(
  scope: PlotRankingScope,
  theta: number,
  targetDate: string | null,
  asOf: Date,
  includeRecency: boolean,
): { stars: number | null; displayStars: number | null } {
  if (scope !== "outing_sets:shows") {
    return { stars: null, displayStars: null };
  }
  const rawStars = starsFromTheta(theta);
  const adjusted =
    includeRecency && targetDate !== null
      ? applyRecencyToStars(rawStars, concertInstant(targetDate), asOf)
      : rawStars;
  return {
    stars: roundStars(rawStars),
    displayStars: roundStars(adjusted),
  };
}

/**
 * Assign a non-judged comparison (skip or void) to the session it happened in,
 * using the same 6-hour quiet gap boundary. Returns null if outside all sessions.
 */
function findSessionIndexForInstant(
  timestamp: number,
  ranges: readonly { startMs: number; endMs: number }[],
): number | null {
  let bestIndex: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i]!;
    if (timestamp >= range.startMs && timestamp <= range.endMs) {
      return i;
    }
    const distance =
      timestamp < range.startMs
        ? range.startMs - timestamp
        : timestamp - range.endMs;
    if (distance <= SESSION_GAP_MS && distance < bestDistance) {
      bestDistance = distance;
      bestIndex = i;
    }
  }
  return bestIndex;
}

export interface BuildRankingEvolutionInput {
  scope: PlotRankingScope;
  targets: readonly PlotRankingTarget[];
  comparisons: readonly StoredComparison[];
  dateFrom: string;
  dateTo: string;
  asOf: Date;
  includeComedy: boolean;
  includeRecency: boolean;
  topN: number;
  /** Optional earliest eligible date per fitId (e.g. first actual meal date for recipes). */
  firstEligibleDateByFitId?: ReadonlyMap<string, string | null>;
}

interface SessionFitSnapshot {
  sessionId: string;
  ranks: Map<string, number>;
  thetas: Map<string, number>;
  stars: Map<string, number | null>;
  poolFitIds: Set<string>;
  comparisonsByFitId: Map<string, number>;
}

function buildSessionReplays(params: {
  scope: PlotRankingScope;
  targets: readonly PlotRankingTarget[];
  rankedFitIdSet: ReadonlySet<string>;
  judged: readonly (TimedComparison & { row: StoredComparison })[];
  skipRows: readonly StoredComparison[];
  voidRows: readonly StoredComparison[];
  dateFrom: string;
  dateTo: string;
  includeRecency: boolean;
  firstEligibleDateByFitId?: ReadonlyMap<string, string | null>;
}): { sessions: PlotRankingSession[]; sessionFits: SessionFitSnapshot[] } {
  const {
    scope,
    targets,
    rankedFitIdSet,
    judged,
    skipRows,
    voidRows,
    dateFrom,
    dateTo,
    includeRecency,
    firstEligibleDateByFitId,
  } = params;

  const rawSessions = splitSessions(judged);
  const sessionRanges = rawSessions.map((session) => ({
    startMs: session[0]!.timestamp,
    endMs: session[session.length - 1]!.timestamp,
  }));

  const sessionSkipCounts = Array.from({ length: rawSessions.length }, () => 0);
  const sessionVoidCounts = Array.from({ length: rawSessions.length }, () => 0);
  for (const row of skipRows) {
    const idx = findSessionIndexForInstant(
      row.createdAt.getTime(),
      sessionRanges,
    );
    if (idx !== null)
      sessionSkipCounts[idx] = (sessionSkipCounts[idx] ?? 0) + 1;
  }
  for (const row of voidRows) {
    const idx = findSessionIndexForInstant(
      row.createdAt.getTime(),
      sessionRanges,
    );
    if (idx !== null)
      sessionVoidCounts[idx] = (sessionVoidCounts[idx] ?? 0) + 1;
  }

  const sessions: PlotRankingSession[] = [];
  const sessionFits: SessionFitSnapshot[] = [];
  const cumulativeJudged: (TimedComparison & { row: StoredComparison })[] = [];
  const everComparedFitIds = new Set<string>();
  const everInPoolFitIds = new Set<string>();

  for (let i = 0; i < rawSessions.length; i++) {
    const sessionRows = rawSessions[i]!;
    for (const entry of sessionRows) {
      cumulativeJudged.push(entry);
      everComparedFitIds.add(entry.a);
      everComparedFitIds.add(entry.b);
    }

    const startedAt = new Date(sessionRows[0]!.timestamp);
    const endedAt = new Date(sessionRows[sessionRows.length - 1]!.timestamp);
    const sessionDate = householdLocalDate(endedAt);
    const sessionId = `s${i + 1}`;

    const poolTargets: PlotRankingTarget[] = [];
    const newlyEnteredIds: string[] = [];

    for (const target of targets) {
      const firstDate =
        firstEligibleDateByFitId?.get(target.fitId) ?? target.date;
      const eligibleByDate = firstDate !== null && firstDate <= sessionDate;
      const eligibleByComparison = everComparedFitIds.has(target.fitId);
      const alreadyInPool = everInPoolFitIds.has(target.fitId);

      if (alreadyInPool || eligibleByDate || eligibleByComparison) {
        poolTargets.push(target);
        if (!alreadyInPool) {
          everInPoolFitIds.add(target.fitId);
          if (rankedFitIdSet.has(target.fitId)) {
            newlyEnteredIds.push(target.id);
          }
        }
      }
    }

    const poolFitItems = poolTargets.map((t) => ({
      id: t.fitId,
      seedTheta: t.seedTheta,
      alpha: t.alpha,
    }));
    const poolFitIdSet = new Set(poolFitItems.map((item) => item.id));
    const { outcomes } = outcomesFromComparisons(
      cumulativeJudged,
      poolFitIdSet,
    );
    const fit = fitBradleyTerry(poolFitItems, outcomes);
    const poolRankedFitIds = poolTargets
      .filter((t) => rankedFitIdSet.has(t.fitId))
      .map((t) => t.fitId);
    const sortKey = makeSortKey(scope, poolTargets, endedAt, includeRecency);
    const ranks = ranksFromFit(fit, poolRankedFitIds, sortKey);

    const thetas = new Map<string, number>();
    const starsMap = new Map<string, number | null>();
    const comparisonsByFitId = new Map<string, number>();
    for (const target of poolTargets) {
      const itemFit = fit.items.get(target.fitId);
      const theta = itemFit?.theta ?? target.seedTheta;
      thetas.set(target.fitId, theta);
      const { displayStars } = displayStarsFor(
        scope,
        theta,
        target.date,
        endedAt,
        includeRecency,
      );
      starsMap.set(target.fitId, displayStars);
      comparisonsByFitId.set(target.fitId, itemFit?.comparisons ?? 0);
    }

    const prevPoolSize =
      sessions.length > 0 ? sessions[sessions.length - 1]!.eligiblePoolSize : 0;
    const eligiblePoolSize = poolRankedFitIds.length;
    const draws = sessionRows.filter((entry) => entry.winner === null).length;
    const rechecks = sessionRows.filter((entry) => entry.row.isRecheck).length;

    sessions.push({
      sessionIndex: i + 1,
      id: sessionId,
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      date: sessionDate,
      inWindow: sessionDate >= dateFrom && sessionDate <= dateTo,
      activeComparisons: sessionRows.length,
      draws,
      skips: sessionSkipCounts[i] ?? 0,
      voids: sessionVoidCounts[i] ?? 0,
      rechecks,
      cumulativeComparisons: cumulativeJudged.length,
      eligiblePoolSize,
      poolDelta: i === 0 ? eligiblePoolSize : eligiblePoolSize - prevPoolSize,
      newlyEnteredIds,
    });

    sessionFits.push({
      sessionId,
      ranks,
      thetas,
      stars: starsMap,
      poolFitIds: new Set(poolRankedFitIds),
      comparisonsByFitId,
    });
  }

  return { sessions, sessionFits };
}

function buildHeadToHeadMatrix(
  matrixTargets: readonly PlotRankingTarget[],
  ranks: ReadonlyMap<string, number>,
  comparisons: readonly StoredComparison[],
): { items: PlotHeadToHeadMatrixItem[]; cells: PlotHeadToHeadCell[] } {
  const items: PlotHeadToHeadMatrixItem[] = matrixTargets.map((target) => ({
    id: target.id,
    label: target.label,
    rank: ranks.get(target.fitId) ?? 1,
    entityRef: target.entityRef,
    entityKind: target.entityKind,
  }));

  const orderedRows = comparisons.toSorted(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const matrixTargetByInternal = new Map(
    matrixTargets.map((t) => [t.internalId, t]),
  );

  interface PairStats {
    wins: number;
    losses: number;
    draws: number;
    skips: number;
    voids: number;
    latestOutcome: "win" | "loss" | "draw" | null;
    latestAt: string | null;
  }

  const directedStats = new Map<string, PairStats>();
  const getStats = (rowId: string, colId: string): PairStats => {
    const key = `${rowId}::${colId}`;
    let stats = directedStats.get(key);
    if (!stats) {
      stats = {
        wins: 0,
        losses: 0,
        draws: 0,
        skips: 0,
        voids: 0,
        latestOutcome: null,
        latestAt: null,
      };
      directedStats.set(key, stats);
    }
    return stats;
  };

  for (const row of orderedRows) {
    const targetA = matrixTargetByInternal.get(row.aId);
    const targetB = matrixTargetByInternal.get(row.bId);
    if (!targetA || !targetB || targetA.id === targetB.id) continue;

    const ab = getStats(targetA.id, targetB.id);
    const ba = getStats(targetB.id, targetA.id);

    if (row.voidedAt !== null) {
      ab.voids++;
      ba.voids++;
      continue;
    }
    if (row.outcome === "skip") {
      ab.skips++;
      ba.skips++;
      continue;
    }

    const iso = row.createdAt.toISOString();
    if (row.outcome === "draw") {
      ab.draws++;
      ba.draws++;
      ab.latestOutcome = "draw";
      ba.latestOutcome = "draw";
    } else if (row.outcome === "a") {
      ab.wins++;
      ba.losses++;
      ab.latestOutcome = "win";
      ba.latestOutcome = "loss";
    } else {
      ab.losses++;
      ba.wins++;
      ab.latestOutcome = "loss";
      ba.latestOutcome = "win";
    }
    ab.latestAt = iso;
    ba.latestAt = iso;
  }

  const cells: PlotHeadToHeadCell[] = [];
  for (const rowTarget of matrixTargets) {
    for (const colTarget of matrixTargets) {
      if (rowTarget.id === colTarget.id) {
        cells.push({
          rowId: rowTarget.id,
          colId: colTarget.id,
          state: "self",
          wins: 0,
          losses: 0,
          draws: 0,
          skips: 0,
          voids: 0,
          latestOutcome: null,
          latestAt: null,
        });
        continue;
      }
      const stats = directedStats.get(`${rowTarget.id}::${colTarget.id}`);
      const decisiveTotal =
        (stats?.wins ?? 0) + (stats?.losses ?? 0) + (stats?.draws ?? 0);
      const state: PlotHeadToHeadCellState =
        decisiveTotal === 0 || !stats?.latestOutcome
          ? "unplayed"
          : stats.latestOutcome;

      cells.push({
        rowId: rowTarget.id,
        colId: colTarget.id,
        state,
        wins: stats?.wins ?? 0,
        losses: stats?.losses ?? 0,
        draws: stats?.draws ?? 0,
        skips: stats?.skips ?? 0,
        voids: stats?.voids ?? 0,
        latestOutcome:
          decisiveTotal > 0 ? (stats?.latestOutcome ?? null) : null,
        latestAt: decisiveTotal > 0 ? (stats?.latestAt ?? null) : null,
      });
    }
  }

  return { items, cells };
}

/**
 * Build Report 7 (Ranking evolution): retrospective session replay, pool growth,
 * biggest movers, and head-to-head evidence matrix.
 */
export function buildRankingEvolution(input: BuildRankingEvolutionInput): {
  evolution: PlotRankingEvolution;
  computation: RankingComputation;
} {
  const {
    scope,
    targets,
    comparisons,
    dateFrom,
    dateTo,
    asOf,
    includeComedy,
    includeRecency,
    topN,
  } = input;

  const ranked = rankedTargetsFor(scope, targets, includeComedy);
  const rankedFitIds = ranked.map((t) => t.fitId);
  const currentSortKey = makeSortKey(scope, targets, asOf, includeRecency);

  const computation = computeRanking({
    targets,
    comparisons,
    rankedFitIds,
    sortKey: currentSortKey,
  });

  const fitIdByInternal = new Map(targets.map((t) => [t.internalId, t.fitId]));
  const rankedFitIdSet = new Set(rankedFitIds);

  const voidRows: StoredComparison[] = [];
  const skipRows: StoredComparison[] = [];
  for (const row of comparisons) {
    const a = fitIdByInternal.get(row.aId);
    const b = fitIdByInternal.get(row.bId);
    if (a === undefined || b === undefined || a === b) continue;
    if (row.voidedAt !== null) {
      voidRows.push(row);
    } else if (row.outcome === "skip") {
      skipRows.push(row);
    }
  }

  const { sessions, sessionFits } = buildSessionReplays({
    scope,
    targets,
    rankedFitIdSet,
    judged: computation.judged,
    skipRows,
    voidRows,
    dateFrom,
    dateTo,
    includeRecency,
    firstEligibleDateByFitId: input.firstEligibleDateByFitId,
  });

  const orderedRanked = [...ranked].toSorted(
    (a, b) =>
      (computation.ranks.get(a.fitId) ?? Number.MAX_SAFE_INTEGER) -
      (computation.ranks.get(b.fitId) ?? Number.MAX_SAFE_INTEGER),
  );

  const inWindowIndices = sessions
    .map((s, idx) => (s.inWindow ? idx : -1))
    .filter((idx) => idx >= 0);

  let baselineIdx: number | null = null;
  let endIdx: number | null = null;
  let moverBasis: "latest_session" | "window" = "latest_session";

  if (inWindowIndices.length >= 2) {
    baselineIdx = inWindowIndices[0]!;
    endIdx = inWindowIndices[inWindowIndices.length - 1]!;
    moverBasis = "window";
  } else if (sessionFits.length >= 2) {
    baselineIdx = sessionFits.length - 2;
    endIdx = sessionFits.length - 1;
    moverBasis = "latest_session";
  }

  const movers: PlotRankingMover[] = [];
  if (baselineIdx !== null && endIdx !== null && baselineIdx !== endIdx) {
    const before = sessionFits[baselineIdx]!;
    const after = sessionFits[endIdx]!;
    for (const target of orderedRanked) {
      const fromRank = before.ranks.get(target.fitId);
      const toRank = after.ranks.get(target.fitId);
      if (
        fromRank === undefined ||
        toRank === undefined ||
        fromRank === toRank
      ) {
        continue;
      }
      const beforeTheta = before.thetas.get(target.fitId) ?? target.seedTheta;
      const afterTheta = after.thetas.get(target.fitId) ?? target.seedTheta;
      const beforeCount = before.comparisonsByFitId.get(target.fitId) ?? 0;
      const afterCount = after.comparisonsByFitId.get(target.fitId) ?? 0;
      movers.push({
        target: targetSummary(target),
        fromRank,
        toRank,
        movement: fromRank - toRank,
        thetaDelta: round3(afterTheta - beforeTheta),
        comparisonsAdded: Math.max(0, afterCount - beforeCount),
        basis: moverBasis,
      });
    }
    movers.sort(
      (a, b) =>
        Math.abs(b.movement) - Math.abs(a.movement) ||
        Math.abs(b.thetaDelta) - Math.abs(a.thetaDelta) ||
        a.toRank - b.toRank,
    );
  }

  const trackedFitIds = new Set(
    orderedRanked.slice(0, topN).map((target) => target.fitId),
  );
  let extraMovers = 0;
  for (const mover of movers) {
    if (extraMovers >= 3) break;
    const target = orderedRanked.find((t) => t.id === mover.target.id);
    if (target && !trackedFitIds.has(target.fitId)) {
      trackedFitIds.add(target.fitId);
      extraMovers++;
    }
  }

  const tracks: PlotRankingTrack[] = orderedRanked
    .filter((target) => trackedFitIds.has(target.fitId))
    .map((target) => {
      const itemFit = computation.fit.items.get(target.fitId);
      const theta = itemFit?.theta ?? target.seedTheta;
      const se = itemFit?.se ?? 0;
      const record = computation.records.get(target.fitId) ?? {
        wins: 0,
        losses: 0,
        draws: 0,
      };
      const { stars, displayStars } = displayStarsFor(
        scope,
        theta,
        target.date,
        asOf,
        includeRecency,
      );
      const currentRank = computation.ranks.get(target.fitId) ?? 1;
      const previousRank =
        baselineIdx !== null
          ? (sessionFits[baselineIdx]?.ranks.get(target.fitId) ?? null)
          : null;
      const netMovement =
        previousRank !== null ? previousRank - currentRank : null;
      const latestSessionMovement = computation.hasPreviousSession
        ? (computation.movement.get(target.fitId) ?? 0)
        : null;

      return {
        target: targetSummary(target),
        currentRank,
        previousRank,
        netMovement,
        latestSessionMovement,
        theta: round3(theta),
        se: round3(se),
        stars,
        displayStars,
        wins: record.wins,
        losses: record.losses,
        draws: record.draws,
        comparisons: itemFit?.comparisons ?? 0,
        points: sessionFits.map((sf) => ({
          sessionId: sf.sessionId,
          rank: sf.ranks.get(target.fitId) ?? null,
          theta: sf.thetas.has(target.fitId)
            ? round3(sf.thetas.get(target.fitId)!)
            : null,
          stars: sf.stars.get(target.fitId) ?? null,
          inPool: sf.poolFitIds.has(target.fitId),
          comparisonsToDate: sf.comparisonsByFitId.get(target.fitId) ?? 0,
        })),
      };
    });

  const matrix = buildHeadToHeadMatrix(
    orderedRanked.slice(0, Math.min(topN, MAX_MATRIX_ITEMS)),
    computation.ranks,
    comparisons,
  );

  const comparedCount = orderedRanked.filter(
    (t) => (computation.fit.items.get(t.fitId)?.comparisons ?? 0) > 0,
  ).length;

  return {
    computation,
    evolution: {
      scope,
      historyKind: "retrospective_replay",
      historyDisclosure: RETROSPECTIVE_HISTORY_DISCLOSURE,
      scaleKind:
        scope === "outing_sets:shows" ? "show_stars" : "recipe_ordinal",
      coverage: {
        totalEligible: orderedRanked.length,
        comparedCount,
        uncomparedCount: orderedRanked.length - comparedCount,
        activeComparisons: computation.judged.length,
        skips: computation.skips,
        voids: voidRows.length,
        sessionCount: sessions.length,
        windowSessionCount: inWindowIndices.length,
        coverageRatio:
          orderedRanked.length === 0 ? 0 : comparedCount / orderedRanked.length,
      },
      sessions,
      tracks,
      movers: movers.slice(0, 12),
      matrix,
    },
  };
}

// ---------------------------------------------------------------------------
// Report 8: Food favorites & Cross-domain: Forgotten favorites
// ---------------------------------------------------------------------------

export interface RecipeMealPortionFact {
  recipeId: string;
  mealId: string;
  mealDate: string;
  mealType: Parameters<typeof resolveMealIntake>[0]["mealType"];
  intakeIntent: Parameters<typeof resolveMealIntake>[0]["intakeIntent"];
  confirmedAt: Date | null;
}

export interface RecipeCostFact {
  recipeId: string;
  yield: RecipeYield | null;
  servings: number | null;
  cost: MeasureEstimate | null;
}

/**
 * Earliest actual-intake meal date per recipe fitId for retrospective pool
 * growth. Skipped and future planned portions are excluded under the same
 * intake clock rules as tried-recipe eligibility.
 */
export function buildFirstEatenDatesByFitId(
  targets: readonly PlotRankingTarget[],
  portions: readonly RecipeMealPortionFact[],
  clock: IntakeClock,
): Map<string, string | null> {
  const firstDateByRecipeId = new Map<string, string>();
  for (const portion of portions) {
    const resolved = resolveMealIntake({
      mealDate: portion.mealDate,
      mealType: portion.mealType,
      intakeIntent: portion.intakeIntent,
      confirmedAt: portion.confirmedAt,
      asOf: clock.asOf,
      today: clock.today,
    });
    if (!countsAsActualIntake(resolved.state)) continue;
    const prev = firstDateByRecipeId.get(portion.recipeId);
    if (!prev || portion.mealDate < prev) {
      firstDateByRecipeId.set(portion.recipeId, portion.mealDate);
    }
  }
  return new Map(
    targets.map((target) => [
      target.fitId,
      firstDateByRecipeId.get(target.internalId) ?? null,
    ]),
  );
}

export interface BuildFoodFavoritesInput {
  recipePool: PlotRankingRecipePool;
  targets: readonly PlotRankingTarget[];
  comparisons: readonly StoredComparison[];
  portions: readonly RecipeMealPortionFact[];
  costFacts: readonly RecipeCostFact[];
  dateFrom: string;
  dateTo: string;
  clock: IntakeClock;
}

function resolveRecipeCostPerServing(fact: RecipeCostFact | undefined): {
  costPerServingCents: number | null;
  costStatus: "complete" | "partial" | "unavailable";
  servings: number | null;
} {
  if (!fact) {
    return {
      costPerServingCents: null,
      costStatus: "unavailable",
      servings: null,
    };
  }
  const servingBounds = resolveRecipeServingBounds({
    yield: fact.yield,
    servings: fact.servings,
  });
  const servings =
    servingBounds && servingBounds.upper == null && servingBounds.lower > 0
      ? servingBounds.lower
      : null;

  const cost = fact.cost;
  if (
    !cost ||
    (cost.status !== "complete" && cost.status !== "partial") ||
    servings === null
  ) {
    return {
      costPerServingCents: null,
      costStatus: "unavailable",
      servings,
    };
  }
  const batchCost = estimateFigure(cost, 2);
  if (batchCost === null) {
    return {
      costPerServingCents: null,
      costStatus: "unavailable",
      servings,
    };
  }
  return {
    costPerServingCents: Math.round((batchCost / servings) * 100),
    costStatus: cost.status,
    servings,
  };
}

export function buildFoodFavorites(
  input: BuildFoodFavoritesInput,
): PlotFoodFavorites {
  const {
    recipePool,
    targets,
    comparisons,
    portions,
    costFacts,
    dateFrom,
    dateTo,
    clock,
  } = input;

  const computation = computeRanking({
    targets,
    comparisons,
    rankedFitIds: targets.map((t) => t.fitId),
    sortKey: thetaSortKey,
  });

  const targetInternalIds = new Set(targets.map((t) => t.internalId));
  let voids = 0;
  for (const row of comparisons) {
    if (
      row.voidedAt !== null &&
      targetInternalIds.has(row.aId) &&
      targetInternalIds.has(row.bId) &&
      row.aId !== row.bId
    ) {
      voids++;
    }
  }

  // Resolve eater-scoped meal portions with #5421 intake semantics.
  let skippedPortionsExcluded = 0;
  let futurePortionsExcluded = 0;

  // Deduplicate by (recipeId, mealId) so multiple portions of the same recipe
  // in one meal count as one eating occasion.
  const actualMealsByRecipe = new Map<string, Map<string, string>>();
  for (const portion of portions) {
    const resolved = resolveMealIntake({
      mealDate: portion.mealDate,
      mealType: portion.mealType,
      intakeIntent: portion.intakeIntent,
      confirmedAt: portion.confirmedAt,
      asOf: clock.asOf,
      today: clock.today,
    });
    if (resolved.state === "skipped") {
      skippedPortionsExcluded++;
      continue;
    }
    if (!countsAsActualIntake(resolved.state)) {
      futurePortionsExcluded++;
      continue;
    }
    let meals = actualMealsByRecipe.get(portion.recipeId);
    if (!meals) {
      meals = new Map();
      actualMealsByRecipe.set(portion.recipeId, meals);
    }
    meals.set(portion.mealId, portion.mealDate);
  }

  const costByRecipeId = new Map(
    costFacts.map((fact) => [fact.recipeId, fact]),
  );

  const ordered = [...targets].toSorted(
    (a, b) =>
      (computation.ranks.get(a.fitId) ?? Number.MAX_SAFE_INTEGER) -
      (computation.ranks.get(b.fitId) ?? Number.MAX_SAFE_INTEGER),
  );

  let rankedRecipes = 0;
  let withActualMeals = 0;
  let withCostPerServing = 0;
  let unknownMealDateCount = 0;
  let neverTriedCount = 0;

  const items: PlotFoodFavoriteItem[] = ordered.map((target) => {
    const itemFit = computation.fit.items.get(target.fitId);
    const theta = itemFit?.theta ?? target.seedTheta;
    const se = itemFit?.se ?? 0;
    const compCount = itemFit?.comparisons ?? 0;
    if (compCount > 0) rankedRecipes++;

    const record = computation.records.get(target.fitId) ?? {
      wins: 0,
      losses: 0,
      draws: 0,
    };

    const meals = actualMealsByRecipe.get(target.internalId);
    let totalMealCount = 0;
    let mealCountInWindow = 0;
    let lastEatenDate: string | null = null;
    if (meals && meals.size > 0) {
      totalMealCount = meals.size;
      withActualMeals++;
      for (const mealDate of meals.values()) {
        if (mealDate >= dateFrom && mealDate <= dateTo) {
          mealCountInWindow++;
        }
        if (lastEatenDate === null || mealDate > lastEatenDate) {
          lastEatenDate = mealDate;
        }
      }
    }

    let mealHistoryStatus: "dated" | "never_tried" | "unknown_history";
    if (totalMealCount > 0 && lastEatenDate !== null) {
      mealHistoryStatus = "dated";
    } else if (compCount > 0) {
      mealHistoryStatus = "unknown_history";
      unknownMealDateCount++;
    } else {
      mealHistoryStatus = "never_tried";
      neverTriedCount++;
    }

    const daysSinceLastEaten =
      lastEatenDate !== null
        ? Math.max(0, calendarDaysBetween(lastEatenDate, clock.today))
        : null;

    const { costPerServingCents, costStatus, servings } =
      resolveRecipeCostPerServing(costByRecipeId.get(target.internalId));
    if (costPerServingCents !== null) withCostPerServing++;

    return {
      rank: computation.ranks.get(target.fitId) ?? 1,
      target: targetSummary(target),
      theta: round3(theta),
      se: round3(se),
      wins: record.wins,
      losses: record.losses,
      draws: record.draws,
      comparisons: compCount,
      mealCountInWindow,
      totalMealCount,
      lastEatenDate,
      daysSinceLastEaten,
      mealHistoryStatus,
      costPerServingCents,
      costStatus,
      servings,
    };
  });

  return {
    recipePool,
    scaleKind: "recipe_ordinal",
    coverage: {
      totalRecipes: items.length,
      rankedRecipes,
      withActualMeals,
      withCostPerServing,
      skippedPortionsExcluded,
      futurePortionsExcluded,
      unknownMealDateCount,
      neverTriedCount,
      activeComparisons: computation.judged.length,
      skips: computation.skips,
      voids,
    },
    items,
  };
}

export function buildForgottenFavorites(
  foodItems: readonly PlotFoodFavoriteItem[],
  criteria: {
    maxRank: number;
    minDaysSinceEaten: number;
    minComparisons?: number;
  },
): PlotForgottenFavorites {
  const minComparisons = criteria.minComparisons ?? 1;
  const topPool = foodItems.filter((item) => item.rank <= criteria.maxRank);

  let matchingCount = 0;
  let recentlyEatenCount = 0;
  let neverTriedCount = 0;
  let unknownHistoryCount = 0;

  const candidates: PlotForgottenFavoriteCandidate[] = topPool.map((item) => {
    let bucket: PlotForgottenFavoriteCandidate["bucket"];
    if (item.mealHistoryStatus === "never_tried") {
      bucket = "never_tried";
      neverTriedCount++;
    } else if (item.mealHistoryStatus === "unknown_history") {
      bucket = "unknown_history";
      unknownHistoryCount++;
    } else if (
      item.daysSinceLastEaten !== null &&
      item.daysSinceLastEaten >= criteria.minDaysSinceEaten &&
      item.comparisons >= minComparisons
    ) {
      bucket = "forgotten";
      matchingCount++;
    } else {
      bucket = "recent";
      recentlyEatenCount++;
    }

    return {
      rank: item.rank,
      target: item.target,
      theta: item.theta,
      comparisons: item.comparisons,
      totalMealCount: item.totalMealCount,
      lastEatenDate: item.lastEatenDate,
      daysSinceLastEaten: item.daysSinceLastEaten,
      costPerServingCents: item.costPerServingCents,
      mealHistoryStatus: item.mealHistoryStatus,
      bucket,
    };
  });

  const bucketOrder: Record<PlotForgottenFavoriteCandidate["bucket"], number> =
    {
      forgotten: 0,
      unknown_history: 1,
      never_tried: 2,
      recent: 3,
    };

  candidates.sort((a, b) => {
    const order = bucketOrder[a.bucket] - bucketOrder[b.bucket];
    if (order !== 0) return order;
    if (a.bucket === "forgotten") {
      return (
        (b.daysSinceLastEaten ?? -1) - (a.daysSinceLastEaten ?? -1) ||
        a.rank - b.rank
      );
    }
    return a.rank - b.rank;
  });

  return {
    criteria: {
      maxRank: criteria.maxRank,
      minDaysSinceEaten: criteria.minDaysSinceEaten,
      minComparisons,
    },
    counts: {
      matchingCount,
      recentlyEatenCount,
      neverTriedCount,
      unknownHistoryCount,
    },
    candidates,
  };
}

// ---------------------------------------------------------------------------
// Fitted vs direct & household consensus comparison
// ---------------------------------------------------------------------------

/** Average ranks for Spearman rho (handles ties cleanly). */
function averageRanks(values: readonly number[]): number[] {
  const indexed = values
    .map((value, index) => ({ value, index }))
    .toSorted((a, b) => a.value - b.value);
  const ranks = Array.from({ length: values.length }, () => 0);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (
      j + 1 < indexed.length &&
      indexed[j + 1]!.value === indexed[i]!.value
    ) {
      j++;
    }
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) {
      ranks[indexed[k]!.index] = avgRank;
    }
    i = j + 1;
  }
  return ranks;
}

export function computeSpearmanCorrelation(
  pairs: readonly [number, number][],
): PlotRankCorrelation {
  const n = pairs.length;
  if (n < 3) {
    return {
      spearmanRho: null,
      pairCount: n,
      suppressedReason:
        "Requires at least 3 overlapping items to compute rank correlation.",
    };
  }
  const rx = averageRanks(pairs.map(([x]) => x));
  const ry = averageRanks(pairs.map(([, y]) => y));
  const meanX = rx.reduce((s, v) => s + v, 0) / n;
  const meanY = ry.reduce((s, v) => s + v, 0) / n;

  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i++) {
    const dx = rx[i]! - meanX;
    const dy = ry[i]! - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }
  if (varX === 0 || varY === 0) {
    return {
      spearmanRho: null,
      pairCount: n,
      suppressedReason:
        "All overlapping values in one series are identical; rank correlation is undefined.",
    };
  }
  const rho = Math.max(-1, Math.min(1, cov / Math.sqrt(varX * varY)));
  return {
    spearmanRho: round3(rho),
    pairCount: n,
    suppressedReason: null,
  };
}

export interface BuildMethodComparisonInput {
  scope: PlotRankingScope;
  targets: readonly PlotRankingTarget[];
  computation: RankingComputation;
  consensus: ConsensusResult;
  participatingMembers: readonly PlotMethodComparisonMember[];
  includeComedy: boolean;
  includeRecency: boolean;
  minComparisonsPerMember: number;
  asOf: Date;
}

export function buildMethodComparison(
  input: BuildMethodComparisonInput,
): PlotRankingMethodComparison {
  const {
    scope,
    targets,
    computation,
    consensus,
    participatingMembers,
    includeComedy,
    includeRecency,
    minComparisonsPerMember,
    asOf,
  } = input;

  const ranked = rankedTargetsFor(scope, targets, includeComedy);
  const orderedRanked = [...ranked].toSorted(
    (a, b) =>
      (computation.ranks.get(a.fitId) ?? Number.MAX_SAFE_INTEGER) -
      (computation.ranks.get(b.fitId) ?? Number.MAX_SAFE_INTEGER),
  );

  // Standard competition rank for direct ratings (higher rating = better rank).
  const ratedTargets = orderedRanked
    .filter((t) => t.seedRating !== null)
    .toSorted((a, b) => (b.seedRating ?? 0) - (a.seedRating ?? 0));
  const directRankByFitId = new Map<string, number>();
  for (let i = 0; i < ratedTargets.length; i++) {
    const current = ratedTargets[i]!;
    if (i > 0 && current.seedRating === ratedTargets[i - 1]!.seedRating) {
      directRankByFitId.set(
        current.fitId,
        directRankByFitId.get(ratedTargets[i - 1]!.fitId)!,
      );
    } else {
      directRankByFitId.set(current.fitId, i + 1);
    }
  }

  // Consensus rank restricted to visible targets (matching #5421 comedy filter).
  const visibleFitIds = new Set(orderedRanked.map((t) => t.fitId));
  const consensusByFitId = new Map<
    string,
    {
      rank: number;
      theta: number;
      se: number;
      sufficient: boolean;
      memberCount: number;
      totalComparisons: number;
    }
  >();
  let visibleConsensusRank = 0;
  for (const entry of consensus.entries) {
    if (!visibleFitIds.has(entry.id)) continue;
    visibleConsensusRank++;
    const counts = Object.values(entry.memberComparisons);
    consensusByFitId.set(entry.id, {
      rank: visibleConsensusRank,
      theta: entry.theta,
      se: entry.se,
      sufficient: entry.sufficient,
      memberCount: counts.filter((c) => c > 0).length,
      totalComparisons: counts.reduce((sum, c) => sum + c, 0),
    });
  }

  let withDirectRating = 0;
  let withPersonalComparisons = 0;
  let inConsensusPool = 0;
  let sufficientConsensus = 0;
  let overlapAllThree = 0;

  const directVsFittedPairs: [number, number][] = [];
  const fittedVsConsensusPairs: [number, number][] = [];
  const directVsConsensusPairs: [number, number][] = [];

  const rows: PlotMethodComparisonRow[] = orderedRanked.map((target) => {
    const itemFit = computation.fit.items.get(target.fitId);
    const fittedTheta = itemFit?.theta ?? target.seedTheta;
    const fittedSe = itemFit?.se ?? 0;
    const personalComparisons = itemFit?.comparisons ?? 0;
    const fittedRank = computation.ranks.get(target.fitId) ?? 1;
    const { stars, displayStars } = displayStarsFor(
      scope,
      fittedTheta,
      target.date,
      asOf,
      includeRecency,
    );

    const directRating = target.seedRating;
    const directRank = directRankByFitId.get(target.fitId) ?? null;
    const consensusEntry = consensusByFitId.get(target.fitId) ?? null;

    if (directRating !== null) withDirectRating++;
    if (personalComparisons > 0) withPersonalComparisons++;
    if (consensusEntry !== null) {
      inConsensusPool++;
      if (consensusEntry.sufficient) sufficientConsensus++;
    }
    if (
      directRating !== null &&
      personalComparisons > 0 &&
      consensusEntry !== null
    ) {
      overlapAllThree++;
    }

    if (directRating !== null && personalComparisons > 0) {
      directVsFittedPairs.push([directRating, fittedTheta]);
    }
    if (personalComparisons > 0 && consensusEntry !== null) {
      fittedVsConsensusPairs.push([-fittedRank, -consensusEntry.rank]);
    }
    if (directRating !== null && consensusEntry !== null) {
      directVsConsensusPairs.push([directRating, consensusEntry.theta]);
    }

    return {
      target: targetSummary(target),
      directRating,
      directRank,
      fittedRank,
      fittedTheta: round3(fittedTheta),
      fittedSe: round3(fittedSe),
      fittedStars: stars,
      fittedDisplayStars: displayStars,
      personalComparisons,
      consensusRank: consensusEntry?.rank ?? null,
      consensusTheta:
        consensusEntry !== null ? round3(consensusEntry.theta) : null,
      consensusSe: consensusEntry !== null ? round3(consensusEntry.se) : null,
      consensusSufficient: consensusEntry?.sufficient ?? false,
      consensusMemberCount: consensusEntry?.memberCount ?? 0,
      consensusTotalComparisons: consensusEntry?.totalComparisons ?? 0,
      directToFittedRankShift:
        directRank !== null ? directRank - fittedRank : null,
      fittedToConsensusRankShift:
        consensusEntry !== null ? consensusEntry.rank - fittedRank : null,
      directToFittedStarDelta:
        directRating !== null && stars !== null
          ? Math.round((stars - directRating) * 10) / 10
          : null,
    };
  });

  return {
    scope,
    scaleKind: scope === "outing_sets:shows" ? "show_stars" : "recipe_ordinal",
    coverage: {
      totalEligible: orderedRanked.length,
      withDirectRating,
      withPersonalComparisons,
      inConsensusPool,
      sufficientConsensus,
      overlapAllThree,
      participatingMembers: [...participatingMembers],
      minComparisonsPerMember,
    },
    correlations: {
      directVsFitted: computeSpearmanCorrelation(directVsFittedPairs),
      fittedVsConsensus: computeSpearmanCorrelation(fittedVsConsensusPairs),
      directVsConsensus: computeSpearmanCorrelation(directVsConsensusPairs),
    },
    rows,
  };
}

export function rankingCoverageWarnings(
  scope: PlotRankingScope,
  coverage: Pick<
    PlotRankingEvolution["coverage"],
    "sessionCount" | "windowSessionCount"
  >,
  rankedRecipes: number,
): string[] {
  const warnings: string[] = [];
  if (scope === "recipes" && rankedRecipes === 0) {
    warnings.push(
      "No active recipe comparisons recorded yet; food favorites are ordered by recipe shortcode until compared.",
    );
  } else if (coverage.sessionCount === 0) {
    warnings.push(
      "No active pairwise comparisons recorded yet in this scope; rankings reflect initial priors only.",
    );
  } else if (coverage.windowSessionCount === 0) {
    warnings.push(
      "No comparison sessions fell inside the selected date window; showing full retrospective history for context.",
    );
  }

  return warnings;
}
