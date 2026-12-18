import {
  type LedgerPartyId,
  type LedgerPartyShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { MeasureEstimate } from "@cubby/schemas/nutrition";
import type { RankingScope } from "@cubby/schemas/ranking";
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";

import { fitConsensus } from "~/domains/ranking/lib/consensus";
import {
  buildRecipeTargets,
  buildShowTargets,
  selectTriedRecipes,
  type RankingTarget,
  type StoredComparison,
} from "~/domains/ranking/server/repo/ranking";
import { createIntakeClock, type IntakeClock } from "~/lib/meal-intake";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  artist,
  ledgerParty,
  meal,
  mealRecipe,
  mealRecipePortion,
  outing,
  outingAttendance,
  outingSet,
  outingSetArtist,
  outingSetAttendance,
  place,
  rankingComparison,
  recipe,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import type {
  PlotMethodComparisonMember,
  PlotRankingMember,
  PlotRankingRecipePool,
  PlotRankingsInput,
  PlotRankingsOutput,
} from "../../../../../../../packages/schemas/src/plot-rankings";
import {
  buildFoodFavorites,
  buildForgottenFavorites,
  buildMethodComparison,
  buildRankingEvolution,
  type RecipeCostFact,
  type RecipeMealPortionFact,
} from "./compute";

interface ResolvedMember {
  id: LedgerPartyId;
  shortcode: LedgerPartyShortcode;
  name: string;
}

const ratingNumber = (value: string | null): number | null =>
  value === null ? null : Number(value);

async function loadMemberParties(db: Database): Promise<ResolvedMember[]> {
  const rows = await repositoryQueries(db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
    })
    .from(ledgerParty)
    .where(and(ne(ledgerParty.kind, "household"), notDeleted(ledgerParty)));

  return rows
    .map((row) => ({
      id: row.id,
      shortcode: parseShortcodeFor("ledgerParty", row.shortcode),
      name: row.name,
    }))
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

async function resolvePlotRankingMember(
  context: AuthenticatedOperationContext,
  requested: LedgerPartyShortcode | undefined,
): Promise<ResolvedMember> {
  const currentParty = await context.currentParty();
  const shortcode = requested ?? currentParty?.shortcode ?? null;
  if (!shortcode) {
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Link this login to a household member in Settings, or pass member.",
    );
  }
  const [row] = await repositoryQueries(context.db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
      kind: ledgerParty.kind,
    })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.shortcode, shortcode), notDeleted(ledgerParty)))
    .limit(1);

  if (!row) {
    throw createAppError(
      "LEDGER_PARTY_NOT_FOUND",
      `Ledger party not found: ${shortcode}`,
    );
  }
  if (row.kind === "household") {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Rankings are personal: pass a member ledger party, not the household.",
    );
  }
  return {
    id: row.id,
    shortcode: parseShortcodeFor("ledgerParty", row.shortcode),
    name: row.name,
  };
}

async function loadShowTargetsForMember(
  db: Database,
  memberId: LedgerPartyId,
): Promise<RankingTarget[]> {
  const [attendedOutings, setAttendances] = await Promise.all([
    repositoryQueries(db)
      .select({ outingId: outingAttendance.outingId })
      .from(outingAttendance)
      .where(
        and(
          eq(outingAttendance.ledgerPartyId, memberId),
          notDeleted(outingAttendance),
        ),
      ),
    repositoryQueries(db)
      .select({
        outingSetId: outingSetAttendance.outingSetId,
        rating: outingSetAttendance.rating,
      })
      .from(outingSetAttendance)
      .where(
        and(
          eq(outingSetAttendance.ledgerPartyId, memberId),
          notDeleted(outingSetAttendance),
        ),
      ),
  ]);

  const outingIds = attendedOutings.map((row) => row.outingId);
  const attendedSetIds = setAttendances.map((row) => row.outingSetId);
  if (outingIds.length === 0 && attendedSetIds.length === 0) return [];

  const eligibility = [
    ...(outingIds.length > 0 ? [inArray(outingSet.outingId, outingIds)] : []),
    ...(attendedSetIds.length > 0
      ? [inArray(outingSet.id, attendedSetIds)]
      : []),
  ];

  const sets = await repositoryQueries(db)
    .select({
      setId: outingSet.id,
      date: outingSet.date,
      setType: outingSet.setType,
      publicSlug: outingSet.publicSlug,
      placeOverrideId: outingSet.placeOverrideId,
      outingName: outing.name,
      outingShortcode: outing.shortcode,
      outingPlaceId: outing.placeId,
    })
    .from(outingSet)
    .innerJoin(
      outing,
      and(eq(outing.id, outingSet.outingId), notDeleted(outing)),
    )
    .where(
      and(
        notDeleted(outingSet),
        isNull(outingSet.placeholderLabel),
        or(...eligibility),
      ),
    );
  if (sets.length === 0) return [];

  const setIds = sets.map((set) => set.setId);
  const placeIds = [
    ...new Set(
      sets.flatMap((set) =>
        [set.placeOverrideId, set.outingPlaceId].filter(
          (id): id is NonNullable<typeof id> => id !== null,
        ),
      ),
    ),
  ];

  const [credits, places] = await Promise.all([
    repositoryQueries(db)
      .select({
        outingSetId: outingSetArtist.outingSetId,
        position: outingSetArtist.position,
        name: artist.name,
      })
      .from(outingSetArtist)
      .innerJoin(
        artist,
        and(eq(artist.id, outingSetArtist.artistId), notDeleted(artist)),
      )
      .where(
        and(
          inArray(outingSetArtist.outingSetId, setIds),
          notDeleted(outingSetArtist),
        ),
      )
      .orderBy(asc(outingSetArtist.outingSetId), asc(outingSetArtist.position)),
    placeIds.length > 0
      ? repositoryQueries(db)
          .select({ id: place.id, name: place.name })
          .from(place)
          .where(and(inArray(place.id, placeIds), notDeleted(place)))
      : Promise.resolve([]),
  ]);

  const placeNames = new Map<string, string>(
    places.map((row) => [row.id, row.name]),
  );
  const artistNamesBySet = new Map<string, string[]>();
  for (const credit of credits) {
    const names = artistNamesBySet.get(credit.outingSetId) ?? [];
    names.push(credit.name);
    artistNamesBySet.set(credit.outingSetId, names);
  }
  const ratingBySet = new Map<string, number | null>(
    setAttendances.map((row) => [row.outingSetId, ratingNumber(row.rating)]),
  );

  return buildShowTargets(
    sets.map((set) => ({
      setId: set.setId,
      date: set.date,
      setType: set.setType,
      publicSlug: set.publicSlug,
      outingName: set.outingName,
      outingShortcode: set.outingShortcode,
      placeName:
        (set.placeOverrideId && placeNames.get(set.placeOverrideId)) ??
        (set.outingPlaceId && placeNames.get(set.outingPlaceId)) ??
        null,
    })),
    artistNamesBySet,
    ratingBySet,
  );
}

interface LoadedRecipeData {
  targets: RankingTarget[];
  portions: RecipeMealPortionFact[];
  costFacts: RecipeCostFact[];
  firstEatenDateByFitId: Map<string, string | null>;
}

async function loadRecipeDataForMember(
  db: Database,
  memberId: LedgerPartyId,
  pool: PlotRankingRecipePool,
  clock: IntakeClock,
): Promise<LoadedRecipeData> {
  const portionsRows = await repositoryQueries(db)
    .select({
      recipeId: recipe.id,
      recipeShortcode: recipe.shortcode,
      recipeName: recipe.name,
      mealId: meal.id,
      mealDate: meal.date,
      mealType: meal.mealType,
      intakeIntent: mealRecipePortion.intakeIntent,
      confirmedAt: mealRecipePortion.confirmedAt,
    })
    .from(mealRecipePortion)
    .innerJoin(
      mealRecipe,
      and(
        eq(mealRecipe.id, mealRecipePortion.mealRecipeId),
        notDeleted(mealRecipe),
      ),
    )
    .innerJoin(
      meal,
      and(eq(meal.id, mealRecipePortion.mealId), notDeleted(meal)),
    )
    .innerJoin(
      recipe,
      and(eq(recipe.id, mealRecipe.recipeId), notDeleted(recipe)),
    )
    .where(
      and(
        eq(mealRecipePortion.ledgerPartyId, memberId),
        notDeleted(mealRecipePortion),
      ),
    );

  const portions: RecipeMealPortionFact[] = portionsRows.map((row) => ({
    recipeId: row.recipeId,
    mealId: row.mealId,
    mealDate: row.mealDate,
    mealType: row.mealType,
    intakeIntent: row.intakeIntent,
    confirmedAt: row.confirmedAt,
  }));

  let targets: RankingTarget[];
  if (pool === "all") {
    const allRecipes = await repositoryQueries(db)
      .select({ id: recipe.id, shortcode: recipe.shortcode, name: recipe.name })
      .from(recipe)
      .where(notDeleted(recipe));
    targets = buildRecipeTargets(
      allRecipes
        .map((row) => ({
          recipeId: row.id,
          shortcode: row.shortcode,
          name: row.name,
          lastEatenDate: null,
        }))
        .toSorted((a, b) =>
          a.shortcode < b.shortcode ? -1 : a.shortcode > b.shortcode ? 1 : 0,
        ),
    );
  } else {
    targets = buildRecipeTargets(selectTriedRecipes(portionsRows, clock));
  }

  // Earliest meal date per recipe shortcode for retrospective pool growth.
  const firstDateByRecipeId = new Map<string, string>();
  for (const row of portionsRows) {
    const prev = firstDateByRecipeId.get(row.recipeId);
    if (!prev || row.mealDate < prev) {
      firstDateByRecipeId.set(row.recipeId, row.mealDate);
    }
  }
  const firstEatenDateByFitId = new Map<string, string | null>(
    targets.map((t) => [
      t.fitId,
      firstDateByRecipeId.get(t.internalId) ?? null,
    ]),
  );

  // Load cost and servings for the target recipes.
  const recipeIds = targets.map((t) => t.internalId);
  const costRows =
    recipeIds.length > 0
      ? await repositoryQueries(db)
          .select({
            id: recipe.id,
            yield: recipe.yield,
            servings: recipe.servings,
            cost: sql<MeasureEstimate | null>`${recipe.totals} -> 'cost'`,
          })
          .from(recipe)
          .where(
            and(
              inArray(
                recipe.id,
                recipeIds as (typeof recipe.$inferSelect.id)[],
              ),
              notDeleted(recipe),
            ),
          )
      : [];

  const costFacts: RecipeCostFact[] = costRows.map((row) => ({
    recipeId: row.id,
    yield: row.yield,
    servings: row.servings,
    cost: row.cost,
  }));

  return { targets, portions, costFacts, firstEatenDateByFitId };
}

type ComparisonRow = typeof rankingComparison.$inferSelect;

function toStoredComparison(row: ComparisonRow): StoredComparison | null {
  const aId = row.scope === "recipes" ? row.recipeAId : row.outingSetAId;
  const bId = row.scope === "recipes" ? row.recipeBId : row.outingSetBId;
  if (aId === null || bId === null) return null;
  return {
    id: row.id,
    aId,
    bId,
    outcome: row.outcome,
    isRecheck: row.isRecheck,
    idempotencyKey: row.idempotencyKey,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    voidedAt: row.voidedAt,
  };
}

async function loadComparisons(
  db: Database,
  memberIds: readonly LedgerPartyId[],
  scope: RankingScope,
): Promise<(StoredComparison & { ledgerPartyId: LedgerPartyId })[]> {
  if (memberIds.length === 0) return [];
  const rows = await repositoryQueries(db)
    .select()
    .from(rankingComparison)
    .where(
      and(
        inArray(rankingComparison.ledgerPartyId, [...memberIds]),
        eq(rankingComparison.scope, scope),
      ),
    );
  return rows.flatMap((row) => {
    const stored = toStoredComparison(row);
    return stored ? [{ ...stored, ledgerPartyId: row.ledgerPartyId }] : [];
  });
}

export interface ExecutePlotRankingsOptions {
  /** Injectable clock for deterministic tests; defaults to now. */
  now?: Date;
}

/**
 * Execute the plot rankings read: Section 3A Reports 7 & 8 (Ranking evolution,
 * Food favorites), Forgotten favorites, and Fitted vs direct/consensus
 * comparison under #5421 authoritative semantics.
 */
export async function executePlotRankings(
  context: AuthenticatedOperationContext,
  input: PlotRankingsInput,
  options: ExecutePlotRankingsOptions = {},
): Promise<PlotRankingsOutput> {
  const asOf = options.now ?? new Date();
  const clock = createIntakeClock(asOf);

  const [member, allMembers] = await Promise.all([
    resolvePlotRankingMember(context, input.member),
    loadMemberParties(context.db),
  ]);

  const allMemberIds = allMembers.map((m) => m.id);

  // Load scope comparisons across all household members (for personal evolution
  // + household consensus), plus recipe data & recipe comparisons for Food
  // favorites and Forgotten favorites.
  const [scopeComparisonsAll, recipeData, recipeComparisonsOwn] =
    await Promise.all([
      loadComparisons(context.db, allMemberIds, input.scope),
      loadRecipeDataForMember(context.db, member.id, input.recipePool, clock),
      input.scope === "recipes"
        ? Promise.resolve(null)
        : loadComparisons(context.db, [member.id], "recipes"),
    ]);

  const scopeComparisonsOwn = scopeComparisonsAll.filter(
    (row) => row.ledgerPartyId === member.id,
  );
  const recipeComparisons = recipeComparisonsOwn ?? scopeComparisonsOwn;

  // Load personal targets for the requested scope.
  const scopeTargets =
    input.scope === "recipes"
      ? recipeData.targets
      : await loadShowTargetsForMember(context.db, member.id);

  // Build Report 7: Ranking evolution.
  const { evolution, computation } = buildRankingEvolution({
    scope: input.scope,
    targets: scopeTargets,
    comparisons: scopeComparisonsOwn,
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    asOf,
    includeComedy: input.includeComedy,
    includeRecency: input.includeRecency,
    topN: input.topN,
    firstEligibleDateByFitId:
      input.scope === "recipes" ? recipeData.firstEatenDateByFitId : undefined,
  });

  // Build household consensus for the requested scope (reusing #5421 fitConsensus).
  const activeByMember = new Map<LedgerPartyId, StoredComparison[]>();
  for (const row of scopeComparisonsAll) {
    if (row.voidedAt !== null || row.outcome === "skip") continue;
    const list = activeByMember.get(row.ledgerPartyId) ?? [];
    list.push(row);
    activeByMember.set(row.ledgerPartyId, list);
  }
  const voters = allMembers.filter((m) => activeByMember.has(m.id));
  const targetsByVoter = await Promise.all(
    voters.map((voter) => {
      if (voter.id === member.id) return Promise.resolve(scopeTargets);
      return input.scope === "outing_sets:shows"
        ? loadShowTargetsForMember(context.db, voter.id)
        : loadRecipeDataForMember(
            context.db,
            voter.id,
            input.recipePool,
            clock,
          ).then((data) => data.targets);
    }),
  );

  const consensusMemberInputs = voters.map((voter, idx) => {
    const targets = targetsByVoter[idx] ?? [];
    const fitIdByInternal = new Map(
      targets.map((t) => [t.internalId, t.fitId]),
    );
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
      items: targets.map((t) => ({ id: t.fitId, seedTheta: t.seedTheta })),
      comparisons,
    };
  });

  const consensus = fitConsensus({
    members: consensusMemberInputs,
    minComparisonsPerMember: input.minComparisonsPerMember,
  });

  const participatingMembers: PlotMethodComparisonMember[] = voters
    .map((voter) => {
      const summary = consensus.members.find(
        (m) => m.memberId === voter.shortcode,
      );
      if (!summary?.participating) return null;
      return {
        id: voter.shortcode,
        name: voter.name,
        activeComparisons: summary.comparisons,
        weight: Math.round(summary.weight * 1000) / 1000,
      };
    })
    .filter((m): m is PlotMethodComparisonMember => m !== null);

  const methodComparison = buildMethodComparison({
    scope: input.scope,
    targets: scopeTargets,
    computation,
    consensus,
    participatingMembers,
    includeComedy: input.includeComedy,
    includeRecency: input.includeRecency,
    minComparisonsPerMember: input.minComparisonsPerMember,
    asOf,
  });

  // Build Report 8: Food favorites (always recipes scope, ordinal only).
  const foodFavorites = buildFoodFavorites({
    recipePool: input.recipePool,
    targets: recipeData.targets,
    comparisons: recipeComparisons,
    portions: recipeData.portions,
    costFacts: recipeData.costFacts,
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    clock,
  });

  // Build Cross-domain: Forgotten favorites.
  const forgottenFavorites = buildForgottenFavorites(foodFavorites.items, {
    maxRank: input.maxRank,
    minDaysSinceEaten: input.minDaysSinceEaten,
  });

  const warnings: string[] = [];
  if (evolution.coverage.sessionCount === 0) {
    warnings.push(
      "No active pairwise comparisons recorded yet in this scope; rankings reflect initial priors only.",
    );
  } else if (evolution.coverage.windowSessionCount === 0) {
    warnings.push(
      "No comparison sessions fell inside the selected date window; showing full retrospective history for context.",
    );
  }
  if (foodFavorites.coverage.rankedRecipes === 0) {
    warnings.push(
      "No active recipe comparisons recorded yet; food favorites are ordered by recipe shortcode until compared.",
    );
  }

  const availableMembers: PlotRankingMember[] = allMembers.map((m) => ({
    id: m.shortcode,
    name: m.name,
  }));

  return {
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    asOf: clock.today,
    scope: input.scope,
    member: { id: member.shortcode, name: member.name },
    availableMembers,
    warnings,
    evolution,
    foodFavorites,
    forgottenFavorites,
    methodComparison,
  };
}
