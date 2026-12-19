import {
  type LedgerPartyId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { MeasureEstimate } from "@cubby/schemas/nutrition";
import type {
  PlotMethodComparisonMember,
  PlotRankingMember,
  PlotRankingRecipePool,
  PlotRankingsInput,
  PlotRankingsOutput,
} from "@cubby/schemas/plot";
import { and, eq, inArray, ne, sql } from "drizzle-orm";

import type {
  RankingTarget,
  StoredComparison,
} from "~/domains/ranking/lib/compute-ranking";
import { fitConsensus } from "~/domains/ranking/lib/consensus";
import {
  loadComparisonRows,
  resolveRankingMember,
  type RankingMember,
} from "~/domains/ranking/server/repo/comparisons";
import {
  buildRecipeTargets,
  loadRecipeTargets,
  selectTriedRecipes,
} from "~/domains/ranking/server/repo/recipe-targets";
import { loadShowTargets } from "~/domains/ranking/server/repo/show-targets";
import { createIntakeClock, type IntakeClock } from "~/lib/meal-intake";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  ledgerParty,
  meal,
  mealRecipe,
  mealRecipePortion,
  recipe,
} from "~/server/db/schema";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import {
  buildFirstEatenDatesByFitId,
  buildFoodFavorites,
  buildForgottenFavorites,
  buildMethodComparison,
  buildRankingEvolution,
  type RecipeCostFact,
  type RecipeMealPortionFact,
} from "./compute";

async function loadMemberParties(db: Database): Promise<RankingMember[]> {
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
  const [portionsRows, allRecipeTargets] = await Promise.all([
    repositoryQueries(db)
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
      ),
    pool === "all"
      ? loadRecipeTargets(db, memberId, "all", clock)
      : Promise.resolve(null),
  ]);

  const portions: RecipeMealPortionFact[] = portionsRows.map((row) => ({
    recipeId: row.recipeId,
    mealId: row.mealId,
    mealDate: row.mealDate,
    mealType: row.mealType,
    intakeIntent: row.intakeIntent,
    confirmedAt: row.confirmedAt,
  }));

  const targets: RankingTarget[] =
    allRecipeTargets ??
    buildRecipeTargets(selectTriedRecipes(portionsRows, clock));

  const firstEatenDateByFitId = buildFirstEatenDatesByFitId(
    targets,
    portions,
    clock,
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

export interface ExecutePlotRankingsOptions {
  /** Injectable clock for deterministic tests; defaults to now. */
  now?: Date;
}

/**
 * Execute the plot rankings read: Section 3A Reports 7 & 8 (Ranking evolution,
 * Food favorites), Forgotten favorites, and Fitted vs direct/consensus
 * comparison using the canonical ranking targets, comparisons, and fit helpers.
 */
export async function executePlotRankings(
  context: AuthenticatedOperationContext,
  input: PlotRankingsInput,
  options: ExecutePlotRankingsOptions = {},
): Promise<PlotRankingsOutput> {
  const asOf = options.now ?? new Date();
  const clock = createIntakeClock(asOf);

  const [currentParty, allMembers] = await Promise.all([
    context.currentParty(),
    loadMemberParties(context.db),
  ]);
  const member = await resolveRankingMember(context.db, input.member, {
    actorLedgerPartyShortcode: currentParty?.shortcode ?? null,
  });

  const allMemberIds = allMembers.map((m) => m.id);

  // Load scope comparisons across all household members (for personal evolution
  // + household consensus), plus recipe data & recipe comparisons for Food
  // favorites and Forgotten favorites.
  const [scopeComparisonsAll, recipeData, recipeComparisonsOwn] =
    await Promise.all([
      loadComparisonRows(context.db, allMemberIds, input.scope),
      loadRecipeDataForMember(context.db, member.id, input.recipePool, clock),
      input.scope === "recipes"
        ? Promise.resolve(null)
        : loadComparisonRows(context.db, [member.id], "recipes"),
    ]);

  const scopeComparisonsOwn = scopeComparisonsAll.filter(
    (row) => row.ledgerPartyId === member.id,
  );
  const recipeComparisons = recipeComparisonsOwn ?? scopeComparisonsOwn;

  // Load personal targets for the requested scope using canonical target loaders.
  const scopeTargets =
    input.scope === "recipes"
      ? recipeData.targets
      : await loadShowTargets(context.db, member.id);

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

  // Build household consensus for the requested scope (matching rankingConsensus).
  const activeByMember = new Map<LedgerPartyId, StoredComparison[]>();
  for (const row of scopeComparisonsAll) {
    if (row.voidedAt !== null || row.outcome === "skip") continue;
    const list = activeByMember.get(row.ledgerPartyId) ?? [];
    list.push(row);
    activeByMember.set(row.ledgerPartyId, list);
  }
  const voters = allMembers
    .filter((m) => activeByMember.has(m.id))
    .toSorted((a, b) =>
      a.shortcode < b.shortcode ? -1 : a.shortcode > b.shortcode ? 1 : 0,
    );
  const targetsByVoter = await Promise.all(
    voters.map((voter) => {
      if (voter.id === member.id) return Promise.resolve(scopeTargets);
      return input.scope === "outing_sets:shows"
        ? loadShowTargets(context.db, voter.id)
        : loadRecipeTargets(context.db, voter.id, input.recipePool, clock);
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
  if (input.scope === "recipes" && foodFavorites.coverage.rankedRecipes === 0) {
    warnings.push(
      "No active recipe comparisons recorded yet; food favorites are ordered by recipe shortcode until compared.",
    );
  } else if (evolution.coverage.sessionCount === 0) {
    warnings.push(
      "No active pairwise comparisons recorded yet in this scope; rankings reflect initial priors only.",
    );
  } else if (evolution.coverage.windowSessionCount === 0) {
    warnings.push(
      "No comparison sessions fell inside the selected date window; showing full retrospective history for context.",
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
