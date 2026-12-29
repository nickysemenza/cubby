import {
  type LedgerPartyId,
  type LedgerPartyShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type {
  RankingConsensusInput,
  RankingConsensusOut,
  RankingLeaderboardEntryOut,
  RankingLeaderboardInput,
  RankingLeaderboardOut,
  RankingNextMatchInput,
  RankingNextMatchOut,
  RankingRecipePool,
  RankingScope,
} from "@cubby/schemas/ranking";
import { and, eq } from "drizzle-orm";
import { LRUCache } from "lru-cache";

import {
  chooseMatch,
  computeRanking,
  concertInstant,
  coverageStats,
  rankedTargetsFor,
  rankingRevisionMaterial,
  showSortKey,
  targetSummary,
  type CachedRankingFit,
  type RankingComputation,
  type RankingFitCache,
  type RankingRevisionInput,
  type RankingTarget,
  type StoredComparison,
} from "~/domains/ranking/lib/compute-ranking";
import { fitConsensus } from "~/domains/ranking/lib/consensus";
import { thetaSortKey } from "~/domains/ranking/lib/insights";
import { pairKey } from "~/domains/ranking/lib/matchmaking";
import {
  applyRecencyToStars,
  starsFromTheta,
} from "~/domains/ranking/lib/scale";
import { createIntakeClock, type IntakeClock } from "~/lib/meal-intake";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ledgerParty } from "~/server/db/schema";
import { sha256Text } from "~/server/lib/sha256-text";

import {
  loadComparisonRows,
  resolveRankingMember,
  type RankingActor,
  type RankingMember,
} from "./comparisons";
import { loadProductRatings, type ProductRatings } from "./product-ratings";
import { loadRecipeTargets } from "./recipe-targets";
import { loadShowTargets } from "./show-targets";

type Db = Database | DrizzleTransaction;

/** Bounded so a long-lived isolate never grows without limit across members and scopes. */
const RANKING_FIT_CACHE_MAX_ENTRIES = 128;
const RECENT_COMPARISON_LIMIT = 10;

// ---------------------------------------------------------------------------
// Revision key and fit cache
// ---------------------------------------------------------------------------

/**
 * Deterministic revision over everything a fit reads: scope, member, the
 * eligible targets with their priors and set types, and every comparison row
 * with its outcome and create/update/void instants. A vote, a void, a seed
 * rating edit, or a target gaining or losing liveness or eligibility changes
 * it, which is what keys the fit cache.
 */
export function rankingRevision(input: RankingRevisionInput): string {
  return `r1-${sha256Text(rankingRevisionMaterial(input))}`;
}

/** Least-recently-used fit cache. Fits are clock-free, so a revision fully determines one. */
export function createRankingFitCache(
  maxEntries = RANKING_FIT_CACHE_MAX_ENTRIES,
): RankingFitCache {
  return new LRUCache<string, CachedRankingFit>({ max: maxEntries });
}

const defaultFitCache = createRankingFitCache();

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

async function loadRankingTargets(
  db: Db,
  scope: RankingScope,
  memberId: LedgerPartyId,
  pool: RankingRecipePool,
  clock: IntakeClock,
  options: { publishedOnly?: boolean; ratings?: ProductRatings | null } = {},
): Promise<RankingTarget[]> {
  if (options.ratings) return options.ratings.targets(memberId);
  return scope === "outing_sets:shows"
    ? loadShowTargets(db, memberId, options)
    : loadRecipeTargets(db, memberId, pool, clock);
}

interface RankingReadOptions {
  cache?: RankingFitCache;
  /** Injectable clock; defaults to now. */
  now?: Date;
  /** Injectable for deterministic match selection. */
  random?: () => number;
}

interface RankingState {
  member: RankingMember;
  targets: RankingTarget[];
  ranked: RankingTarget[];
  comparisons: StoredComparison[];
  computation: RankingComputation;
  revision: string;
  asOf: Date;
}

async function loadRankingState(
  db: Db,
  params: {
    scope: RankingScope;
    categoryId: string | undefined;
    ledgerPartyId: LedgerPartyShortcode | undefined;
    recipePool: RankingRecipePool;
    includeComedy: boolean;
    includeRecency: boolean;
    publishedOnly: boolean;
    asOf: Date;
  },
  actor: RankingActor,
  options: RankingReadOptions,
): Promise<RankingState> {
  const member = await resolveRankingMember(db, params.ledgerPartyId, actor);
  const clock = createIntakeClock(params.asOf);
  const ratings =
    params.scope === "products"
      ? await loadProductRatings(db, params.categoryId, [member.id])
      : null;
  const [targets, storedComparisons] = await Promise.all([
    loadRankingTargets(db, params.scope, member.id, params.recipePool, clock, {
      publishedOnly: params.publishedOnly,
      ratings,
    }),
    loadComparisonRows(db, [member.id], params.scope, ratings),
  ]);
  const concert = params.scope === "outing_sets:shows";
  const ranked = rankedTargetsFor(params.scope, targets, params.includeComedy);
  const eligibleInternalIds = new Set(
    targets.map((target) => target.internalId),
  );
  const comparisons =
    concert && params.publishedOnly
      ? storedComparisons.filter(
          (row) =>
            eligibleInternalIds.has(row.aId) &&
            eligibleInternalIds.has(row.bId),
        )
      : storedComparisons;
  const revisionBase = {
    scope: params.scope,
    categoryId: params.categoryId,
    ledgerPartyId: member.id,
    targets,
    comparisons,
  };
  const fitKey = rankingRevision(revisionBase);
  const recencyDay =
    concert && params.includeRecency
      ? params.asOf.toISOString().slice(0, 10)
      : null;
  const revision = rankingRevision({
    ...revisionBase,
    recencyDay,
    view: `comedy=${concert && params.includeComedy ? 1 : 0}:recency=${concert && params.includeRecency ? 1 : 0}:published=${concert && params.publishedOnly ? 1 : 0}`,
  });
  const computation = computeRanking({
    targets,
    comparisons,
    rankedFitIds: ranked.map((target) => target.fitId),
    sortKey: concert
      ? showSortKey(targets, params.asOf, params.includeRecency)
      : thetaSortKey,
    fitKey,
    cache: options.cache ?? defaultFitCache,
  });
  return {
    member,
    targets,
    ranked,
    comparisons,
    computation,
    revision,
    asOf: params.asOf,
  };
}

export async function rankingLeaderboard(
  db: Db,
  input: RankingLeaderboardInput,
  actor: RankingActor,
  options: RankingReadOptions = {},
): Promise<RankingLeaderboardOut> {
  const asOf = input.asOf ?? options.now ?? new Date();
  const state = await loadRankingState(
    db,
    {
      scope: input.scope,
      categoryId: input.categoryId,
      ledgerPartyId: input.ledgerPartyId,
      recipePool: input.recipePool,
      includeComedy: input.includeComedy,
      includeRecency: input.includeRecency,
      publishedOnly: input.publishedOnly,
      asOf,
    },
    actor,
    options,
  );
  const concert = input.scope === "outing_sets:shows";
  const { computation } = state;

  const entries: RankingLeaderboardEntryOut[] = state.ranked
    .map((target) => {
      const itemFit = computation.fit.items.get(target.fitId);
      const theta = itemFit?.theta ?? target.seedTheta;
      const record = computation.records.get(target.fitId) ?? {
        wins: 0,
        losses: 0,
        draws: 0,
      };
      const stars = concert ? starsFromTheta(theta) : null;
      const displayStars =
        stars === null
          ? null
          : input.includeRecency && target.date !== null
            ? applyRecencyToStars(stars, concertInstant(target.date), asOf)
            : stars;
      return {
        rank: computation.ranks.get(target.fitId) ?? 1,
        target: targetSummary(target),
        theta,
        se: itemFit?.se ?? 0,
        wins: record.wins,
        losses: record.losses,
        draws: record.draws,
        comparisons: itemFit?.comparisons ?? 0,
        stars,
        displayStars,
        movement: computation.hasPreviousSession
          ? (computation.movement.get(target.fitId) ?? 0)
          : null,
      };
    })
    .toSorted((a, b) => a.rank - b.rank);

  const byFitId = new Map(
    state.targets.map((target) => [target.fitId, target]),
  );
  const byInternal = new Map(
    state.targets.map((target) => [target.internalId, target]),
  );
  const recentComparisons = computation.activeRows
    .toSorted(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    )
    .slice(0, RECENT_COMPARISON_LIMIT)
    .flatMap((row) => {
      const a = byInternal.get(row.aId);
      const b = byInternal.get(row.bId);
      if (!a || !b || !byFitId.has(a.fitId) || !byFitId.has(b.fitId)) return [];
      return [
        {
          id: row.id,
          targetALabel: a.label,
          targetBLabel: b.label,
          outcome: row.outcome,
          isRecheck: row.isRecheck,
          createdAt: row.createdAt,
        },
      ];
    });

  return {
    scope: input.scope,
    ledgerPartyId: state.member.shortcode,
    revision: state.revision,
    stats: coverageStats(state.ranked, computation),
    entries,
    recentComparisons,
  };
}

export async function rankingNextMatch(
  db: Db,
  input: RankingNextMatchInput,
  actor: RankingActor,
  options: RankingReadOptions = {},
): Promise<RankingNextMatchOut> {
  const asOf = options.now ?? new Date();
  const state = await loadRankingState(
    db,
    {
      scope: input.scope,
      categoryId: input.categoryId,
      ledgerPartyId: input.ledgerPartyId,
      recipePool: input.recipePool,
      includeComedy: input.includeComedy,
      includeRecency: true,
      publishedOnly: false,
      asOf,
    },
    actor,
    options,
  );
  const { computation } = state;
  const match = chooseMatch(state.ranked, computation, {
    excludePairKeys: input.excludePairKeys,
    focusTargetIds: input.focusTargetIds,
    random: options.random,
  });
  // Product comparisons are blind: nothing here may hint at an earlier opinion.
  const blind = input.scope === "products";
  const summary = (target: RankingTarget) =>
    targetSummary(blind ? { ...target, seedRating: null } : target);
  const score = (target: RankingTarget) => {
    if (blind) return null;
    const itemFit = computation.fit.items.get(target.fitId);
    return {
      theta: itemFit?.theta ?? target.seedTheta,
      comparisons: itemFit?.comparisons ?? 0,
      rank: computation.ranks.get(target.fitId) ?? null,
    };
  };
  return {
    scope: input.scope,
    ledgerPartyId: state.member.shortcode,
    revision: state.revision,
    stats: coverageStats(state.ranked, computation),
    match: match
      ? {
          pairKey: pairKey(match.a.id, match.b.id),
          targetA: summary(match.a),
          targetB: summary(match.b),
          isRecheck: match.isRecheck,
          reason: !blind
            ? match.reason
            : match.isRecheck
              ? "You compared these before. See if you still agree."
              : "You haven't compared these yet.",
          aScore: score(match.a),
          bScore: score(match.b),
        }
      : null,
  };
}

export async function rankingConsensus(
  db: Db,
  input: RankingConsensusInput,
  options: RankingReadOptions = {},
): Promise<RankingConsensusOut> {
  const clock = createIntakeClock(options.now ?? new Date());
  const parties = await repositoryQueries(db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
    })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.kind, "member"), notDeleted(ledgerParty)));
  const partyIds = parties.map((party) => party.id);
  const ratings =
    input.scope === "products"
      ? await loadProductRatings(db, input.categoryId, partyIds)
      : null;
  const rows = await loadComparisonRows(db, partyIds, input.scope, ratings);
  const activeByMember = new Map<LedgerPartyId, StoredComparison[]>();
  for (const row of rows) {
    if (row.voidedAt !== null || row.outcome === "skip") continue;
    const list = activeByMember.get(row.ledgerPartyId) ?? [];
    list.push(row);
    activeByMember.set(row.ledgerPartyId, list);
  }
  const voters = parties
    .filter((party) => activeByMember.has(party.id))
    .map((party) => ({
      id: party.id,
      shortcode: parseShortcodeFor("ledgerParty", party.shortcode),
      name: party.name,
    }))
    .toSorted((a, b) =>
      a.shortcode < b.shortcode ? -1 : a.shortcode > b.shortcode ? 1 : 0,
    );

  const targetsByMember = await Promise.all(
    voters.map((voter) =>
      loadRankingTargets(db, input.scope, voter.id, input.recipePool, clock, {
        ratings,
      }),
    ),
  );
  const targetByFitId = new Map<string, RankingTarget>();
  const memberInputs = voters.map((voter, index) => {
    const targets = targetsByMember[index] ?? [];
    const fitIdByInternal = new Map<string, string>();
    for (const target of targets) {
      fitIdByInternal.set(target.internalId, target.fitId);
      if (!targetByFitId.has(target.fitId))
        targetByFitId.set(target.fitId, target);
    }
    const comparisons = (activeByMember.get(voter.id) ?? []).flatMap((row) => {
      const a = fitIdByInternal.get(row.aId);
      const b = fitIdByInternal.get(row.bId);
      if (a === undefined || b === undefined || a === b) return [];
      return [
        {
          a,
          b,
          winner: row.outcome === "a" ? a : row.outcome === "b" ? b : null,
        },
      ];
    });
    return {
      memberId: voter.shortcode,
      items: targets.map((target) => ({
        id: target.fitId,
        seedTheta: target.seedTheta,
      })),
      comparisons,
    };
  });

  const result = fitConsensus({
    members: memberInputs,
    minComparisonsPerMember: input.minComparisonsPerMember,
  });
  const participants = voters.filter((voter) =>
    result.members.some(
      (summary) =>
        summary.memberId === voter.shortcode && summary.participating,
    ),
  );
  const summaryOf = (shortcode: string) =>
    result.members.find((summary) => summary.memberId === shortcode);

  const visible = result.entries.filter((entry) => {
    const target = targetByFitId.get(entry.id);
    return (
      target !== undefined &&
      (input.scope !== "outing_sets:shows" ||
        input.includeComedy ||
        target.setType !== "comedy")
    );
  });
  const entries = visible.flatMap((entry, index) => {
    const target = targetByFitId.get(entry.id);
    if (!target) return [];
    return [
      {
        rank: index + 1,
        // A shared Product keeps no one member's date, place or score.
        target: targetSummary(
          ratings
            ? { ...target, date: null, placeName: null, seedRating: null }
            : target,
        ),
        theta: entry.theta,
        se: entry.se,
        sufficient: entry.sufficient,
        perMemberComparisons: participants.map((voter) => ({
          ledgerPartyId: voter.shortcode,
          ledgerPartyName: voter.name,
          comparisons: entry.memberComparisons[voter.shortcode] ?? 0,
        })),
      },
    ];
  });

  return {
    scope: input.scope,
    participatingMembers: participants.map((voter) => ({
      ledgerPartyId: voter.shortcode,
      ledgerPartyName: voter.name,
      activeComparisons: summaryOf(voter.shortcode)?.comparisons ?? 0,
    })),
    sharedTargetCount: entries.length,
    minComparisonsPerMember: input.minComparisonsPerMember,
    sufficient:
      participants.length >= 2 &&
      entries.length > 0 &&
      entries.every((entry) => entry.sufficient),
    entries,
  };
}
