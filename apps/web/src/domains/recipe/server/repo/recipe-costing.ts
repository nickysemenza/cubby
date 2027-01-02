import type { EntityRef } from "@cubby/schemas/entity";
/**
 * Server-side recipe cost/calorie rollup. Computes the same totals the client
 * used to (reusing `computeRecipeCosting` + the ingredient USDA enrichment) and
 * persists them on `Recipe.totals`, so the list reads them directly instead of
 * fetching every ingredient and running WASM per page load.
 *
 * Writes clear `totalsComputedAt` on affected rows. A transactional Job
 * refreshes stale rows and older calculation versions. Page reads serve the
 * stored projection. Queue messages wake the Job.
 */
import {
  type IngredientId,
  type IngredientShortcode,
  parseEntityId,
  type RecipeId,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import {
  nutrientKey,
  toStoredTotals,
  withMacros,
} from "@cubby/schemas/nutrition";
import {
  DRY_RUN_RECOMPUTE_DEFAULT_PAGE_SIZE,
  DRY_RUN_RECOMPUTE_MAX_PAGE_SIZE,
  type RecipeDryRunRecomputeTotalsInput,
  type RecipeDryRunRecomputeTotalsOut,
} from "@cubby/schemas/recipe";
import type {
  RecipeCostingExplain,
  RecipeDecisions,
  RecipeTotals,
} from "@cubby/schemas/recipe-shared";
import { TIER1_NUTRIENT_KEYS } from "@cubby/schemas/usda-food";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { isEqual, keyBy, uniq } from "es-toolkit";
import { z } from "zod";

import {
  type CostingIngredient,
  enrichCostingIngredients,
  getCostingIngredientsByIDs,
  getCostingIngredientsByIDsLean,
} from "~/domains/ingredient/server/repo/ingredient-with-food";
import { enumerateStaleMealRecipeDecisionTotals } from "~/domains/meal/server/repo/decision-totals";
import { foodLookupParamFromProduct } from "~/domains/product/server/repo/helpers";
import {
  type CostingRecipeGraph,
  getRecipesForCosting,
  getSubRecipeClosure,
} from "~/domains/recipe/server/repo/crud";
import {
  commitRecipeTotals,
  getRecipeTotalsState,
  markRecipesStale,
  selectActiveRecipeIdPage,
  selectAllActiveRecipeIds,
  selectAllStaleRecipeIds,
} from "~/domains/recipe/server/repo/totals";
import type { UsdaFoodBatchPort } from "~/domains/usda-food/server/repo/usda-helpers";
import { hasCurrentNutritionTotals } from "~/lib/nutrition-estimates";
import {
  type CalculateTotalsResult,
  computeRecipeCosting,
  computeRecipeCostingList,
  type IngredientDataItem,
  type RecipeCostingInput,
  recipeWasmInput,
} from "~/lib/recipe-costing";
import {
  collectDecisionSubstituteIds,
  hasNutritionAffectingDecisions,
} from "~/lib/recipe-decisions";
import {
  collectIngredientIds,
  getRecipeIngredientName,
} from "~/lib/recipe-graph";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  contributingCaptureTables,
  rebuildDeclarations,
  requestDerivedCatchUp,
} from "~/server/generic/derived/repo/rebuild";
import {
  captureSourceRevisionFence,
  publishFencedProjectionObligation,
  StaleSourceRevision,
  withoutDerivedCapture,
} from "~/server/generic/derived/repo/write-capture";
import { resolveAllPresent } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { jsonCursor } from "~/server/lib/json-cursor";
import { TraceNames, withTrace } from "~/server/observability/tracing";

const dryRunRecomputeCursor = jsonCursor(
  z.object({
    afterId: z.uuid().transform((value) => parseEntityId("recipe", value)),
  }),
  {
    prefix: "rcp_dry_run_",
    invalid: "Invalid recipe dry-run cursor",
  },
);

const toRecipeTotals = (totals: CalculateTotalsResult): RecipeTotals =>
  totals.estimates;

/**
 * Collect primary ingredient IDs, option ingredient IDs, and recipe default
 * substitute IDs across a recipe closure so all candidate ingredients' products
 * are serialized into WASM.
 */
export const collectCostingIngredientIds = (
  recipes: readonly RecipeCostingInput[],
): IngredientShortcode[] => collectIngredientIds(recipes);

interface RecipeRecomputeDispatchMetadata {
  source?: string;
  entity?: EntityRef;
}

// An fdc_id lookup miss is transient, not evidence of absent nutrition data.
const usdaMissesFor = (
  rows: readonly IngredientDataItem[],
  ingMap: Record<string, CostingIngredient>,
): { ingredientName: string; productName: string; fdcId: number }[] => {
  const misses: {
    ingredientName: string;
    productName: string;
    fdcId: number;
  }[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.excluded) continue;
    const targetId =
      row.effectiveTargetId ??
      (row.type === "ingredient" ? row.ingredient.id : null);
    if (!targetId || seen.has(targetId)) continue;
    seen.add(targetId);
    const entry = ingMap[targetId];
    if (!entry) continue;
    const entriesToCheck = [entry];
    if (entry.derivedFromIngredientId && entry.nutritionMode === "conserved") {
      const source = ingMap[entry.derivedFromIngredientId];
      if (source && !seen.has(source.id)) {
        seen.add(source.id);
        entriesToCheck.push(source);
      }
    }
    for (const candidate of entriesToCheck) {
      for (const p of candidate.product) {
        // A label supersedes the fdc lookup outright, so a labelled product's
        // fdc miss isn't a real gap — it already has nutrition.
        if (p.fdc_id != null && p.food == null && p.labelNutrition == null) {
          misses.push({
            ingredientName: candidate.name,
            productName: p.name,
            fdcId: p.fdc_id,
          });
        }
      }
    }
  }
  return misses;
};

export class RecipeCostingService {
  constructor(
    private db: Database,
    private usdaClient: UsdaFoodBatchPort,
  ) {}

  /** Bind stale markers and durable Job admission to the caller's transaction. */
  bindTo(db: Database): RecipeCostingService {
    return new RecipeCostingService(db, this.usdaClient);
  }

  /** The handle this instance reads and writes through — the request's strong pool unless `bindTo` rebound it. */
  get database(): Database {
    return this.db;
  }

  /** A drain page shares its ingredient closure, USDA lookup and costing call. */
  async computeStoredTotals(
    ids: RecipeId[],
  ): Promise<Map<string, RecipeTotals | null>> {
    const recipes = await getRecipesForCosting(this.db, ids);
    const computed = await this.computeTotals(recipes);
    const result = new Map<string, RecipeTotals | null>(
      ids.map((id) => [id, null]),
    );
    for (const recipe of recipes) {
      const value = computed.get(recipe.id);
      if (!value?.complete) {
        throw new Error(
          `Recipe ${recipe.id} totals are incomplete and must be retried`,
        );
      }
      result.set(recipe.internalId, value.totals);
    }
    return result;
  }

  /** Fingerprint authoritative inputs before provider/WASM work can fail. */
  async prepareRefresh(recipeId: RecipeId) {
    const recipes = await getRecipesForCosting(this.db, [recipeId]);
    const recipeMap = await getSubRecipeClosure(this.db, recipes);
    const closure = [...recipes, ...Object.values(recipeMap)];
    const initialIngredients = await getCostingIngredientsByIDsLean(
      this.db,
      await resolveAllPresent(
        this.db,
        "ingredient",
        collectCostingIngredientIds(closure),
      ),
    );
    const loadedCodes = new Set(initialIngredients.map((i) => i.id));
    const derivedSourceCodes = uniq(
      initialIngredients.flatMap((i) =>
        i.derivedFromIngredientId && !loadedCodes.has(i.derivedFromIngredientId)
          ? [i.derivedFromIngredientId]
          : [],
      ),
    );
    const derivedSources =
      derivedSourceCodes.length > 0
        ? await getCostingIngredientsByIDsLean(
            this.db,
            await resolveAllPresent(this.db, "ingredient", derivedSourceCodes),
          )
        : [];
    const ingredients = [...initialIngredients, ...derivedSources];
    const fingerprint = await sha256Hex(
      JSON.stringify([
        "recipe-costing-input-v13",
        closure
          .map((recipe) => recipeWasmInput(recipe, getRecipeIngredientName))
          .sort((a, b) => a.id.localeCompare(b.id)),
        ingredients
          .map((ingredient) => ({
            id: ingredient.id,
            naKinds: ingredient.naKinds,
            derivedFromIngredientId: ingredient.derivedFromIngredientId,
            yieldFactor: ingredient.yieldFactor,
            nutritionMode: ingredient.nutritionMode,
            products: ingredient.product
              .map((product) => ({
                id: product.id,
                price: product.pricing.effectivePrice,
                measuredPrices: product.measuredPrices,
                averagePrices: product.averagePrices,
                unitMappings: product.unitMappings,
                labelNutrition: product.labelNutrition,
                food: foodLookupParamFromProduct(product),
              }))
              .sort((a, b) => a.id.localeCompare(b.id)),
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      ]),
    );
    return {
      fingerprint,
      compute: async (): Promise<RecipeTotals | null> => {
        const recipe = recipes[0];
        if (!recipe) return null;
        const enriched = await enrichCostingIngredients(
          this.usdaClient,
          ingredients,
        );
        const computed = await this.computePreparedTotals(recipes, {
          ingMap: keyBy(enriched, (ingredient) => ingredient.id),
          recipeMap,
        });
        return computed.get(recipe.id)?.totals ?? null;
      },
    };
  }

  private async loadContext(
    recipes: RecipeCostingInput[],
    extraDecisions: readonly (RecipeDecisions | null | undefined)[] = [],
    known?: ReadonlyMap<string, CostingRecipeGraph>,
  ): Promise<{
    ingMap: Record<string, CostingIngredient>;
    recipeMap: Record<string, CostingRecipeGraph>;
  }> {
    return withTrace(
      TraceNames.service("recipeCosting", "loadContext"),
      async (span) => {
        const recipeMap = await getSubRecipeClosure(this.db, recipes, known);

        const ingredientIds = uniq([
          ...collectCostingIngredientIds([
            ...recipes,
            ...Object.values(recipeMap),
          ]),
          ...extraDecisions.flatMap(collectDecisionSubstituteIds),
        ]);
        span.setAttribute(
          "recipe.subrecipe_count",
          Object.keys(recipeMap).length,
        );
        span.setAttribute("ingredient.count", ingredientIds.length);
        const initialIngredients = await getCostingIngredientsByIDs(
          this.db,
          this.usdaClient,
          await resolveAllPresent(this.db, "ingredient", ingredientIds),
        );
        const loadedCodes = new Set(initialIngredients.map((i) => i.id));
        const derivedSourceCodes = uniq(
          initialIngredients.flatMap((i) =>
            i.derivedFromIngredientId &&
            !loadedCodes.has(i.derivedFromIngredientId)
              ? [i.derivedFromIngredientId]
              : [],
          ),
        );
        const derivedSources =
          derivedSourceCodes.length > 0
            ? await getCostingIngredientsByIDs(
                this.db,
                this.usdaClient,
                await resolveAllPresent(
                  this.db,
                  "ingredient",
                  derivedSourceCodes,
                ),
              )
            : [];
        const ingMap = keyBy(
          [...initialIngredients, ...derivedSources],
          (i) => i.id,
        );
        return { ingMap, recipeMap };
      },
    );
  }

  /**
   * Batch-compute live decision-adjusted totals for `(recipeId, decisions)`
   * entries in a single WASM call, returning results keyed by entry index so
   * duplicate recipes with differing decisions never collide.
   */
  async computeTotalsWithDecisions(
    entries: Array<{ recipeId: RecipeId; decisions: RecipeDecisions }>,
  ): Promise<Map<number, RecipeTotals | null>> {
    const result = new Map<number, RecipeTotals | null>(
      entries.map((_, i) => [i, null]),
    );
    if (entries.length === 0) return result;

    const distinctIds = uniq(entries.map((entry) => entry.recipeId));
    const recipes = await getRecipesForCosting(this.db, distinctIds);
    const byInternalId = new Map<RecipeId, CostingRecipeGraph>(
      recipes.map((recipe) => [recipe.internalId, recipe]),
    );

    const active: Array<{
      index: number;
      recipe: CostingRecipeGraph;
      decisions: RecipeDecisions;
    }> = [];
    for (const [index, entry] of entries.entries()) {
      const recipe = byInternalId.get(entry.recipeId);
      if (recipe) {
        active.push({ index, recipe, decisions: entry.decisions });
      }
    }
    if (active.length === 0) return result;

    const { ingMap, recipeMap } = await this.loadContext(
      recipes,
      active.map((a) => a.decisions),
    );
    const costings = await withTrace(
      TraceNames.wasm("computeRecipeCosting"),
      async () =>
        computeRecipeCostingList(
          active.map((a) => a.recipe),
          ingMap,
          getRecipeIngredientName,
          recipeMap,
          { rootDecisions: active.map((a) => a.decisions) },
        ),
    );
    active.forEach((a, i) => {
      const costing = costings[i];
      if (costing) result.set(a.index, toRecipeTotals(costing.totals));
    });
    return result;
  }

  /**
   * Compute totals for the given (fully-loaded) recipes. `complete` is false
   * when a USDA lookup that should have resolved (a product with an `fdc_id`)
   * came back null — a transient backend miss the caller should retry rather
   * than bake in.
   */
  async computeTotals(
    recipes: RecipeCostingInput[],
  ): Promise<
    Map<RecipeShortcode, { totals: RecipeTotals; complete: boolean }>
  > {
    return withTrace(
      TraceNames.service("recipeCosting", "computeTotals"),
      async (span) => {
        span.setAttribute("recipe.count", recipes.length);
        return this.computeTotalsInner(recipes);
      },
    );
  }

  private async computeTotalsInner(
    recipes: RecipeCostingInput[],
  ): Promise<
    Map<RecipeShortcode, { totals: RecipeTotals; complete: boolean }>
  > {
    const { ingMap, recipeMap } = await this.loadContext(recipes);
    return this.computePreparedTotals(recipes, { ingMap, recipeMap });
  }

  private async computePreparedTotals(
    recipes: RecipeCostingInput[],
    {
      ingMap,
      recipeMap,
    }: Awaited<ReturnType<RecipeCostingService["loadContext"]>>,
  ): Promise<
    Map<RecipeShortcode, { totals: RecipeTotals; complete: boolean }>
  > {
    // One engine call for the whole batch (ingredients serialized once). Traced
    // separately so WASM engine time is visible apart from DB/USDA IO. NOTE:
    // wall-clock timing of this call is meaningless on workerd — its frozen clock
    // doesn't advance during pure-CPU work, so any `performance.now()` delta reads
    // ~0 and the real CPU lands on the next I/O. Rely on the trace span / CF CPU
    // metric, not a log line.
    const costings = await withTrace(
      TraceNames.wasm("computeRecipeCosting"),
      async () =>
        computeRecipeCosting(
          recipes,
          ingMap,
          getRecipeIngredientName,
          recipeMap,
        ),
    );

    const result = new Map<
      RecipeShortcode,
      { totals: RecipeTotals; complete: boolean }
    >();
    for (const r of recipes) {
      const costing = costings.get(r.id);
      if (!costing) continue;
      result.set(r.id, {
        complete: usdaMissesFor(costing.rows, ingMap).length === 0,
        totals: toRecipeTotals(costing.totals),
      });
    }
    return result;
  }

  /**
   * One recipe's complete costing with the ingredient context it was computed from. Coverage reads
   * need both: the per-row measures say what could not be resolved, the ingredients say which fix
   * would resolve it.
   */
  async costingWithContext(recipeId: RecipeId, decisions?: RecipeDecisions) {
    const [recipe] = await getRecipesForCosting(this.db, [recipeId]);
    if (!recipe) throw createAppError("RECIPE_NOT_FOUND", "Recipe not found");
    const { ingMap, recipeMap } = await this.loadContext(
      [recipe],
      decisions ? [decisions] : [],
    );
    const costing = computeRecipeCosting(
      [recipe],
      ingMap,
      getRecipeIngredientName,
      recipeMap,
      decisions ? { decisions } : {},
    ).get(recipe.id);
    if (!costing)
      throw createAppError("RECIPE_NOT_FOUND", "Recipe could not be costed");
    return { costing, ingMap };
  }

  async explainRecipe(
    recipeId: RecipeId,
    decisions?: RecipeDecisions,
  ): Promise<RecipeCostingExplain> {
    // An ad-hoc preview has no publication for these inputs.
    const adjusted = hasNutritionAffectingDecisions(decisions);
    const [state, recipes] = await Promise.all([
      adjusted ? null : getRecipeTotalsState(this.db, recipeId),
      getRecipesForCosting(this.db, [recipeId]),
    ]);
    const recipe = recipes[0];
    if (!recipe || (!adjusted && !state)) {
      throw createAppError("RECIPE_NOT_FOUND", "Recipe not found");
    }

    const { ingMap, recipeMap } = await this.loadContext(
      [recipe],
      decisions ? [decisions] : [],
    );
    // Explain mode: the engine attaches the unit-graph route per measure to
    // each row's diagnostic — the "show your work" that makes a wrong number
    // self-explanatory — driven by the row's own amount or its estimated grams.
    const costing = computeRecipeCosting(
      [recipe],
      ingMap,
      getRecipeIngredientName,
      recipeMap,
      { explain: true, ...(decisions ? { decisions } : {}) },
    ).get(recipe.id);
    if (!costing) {
      throw createAppError("RECIPE_NOT_FOUND", "Recipe could not be costed");
    }
    const computedTotals = toRecipeTotals(costing.totals);
    const usdaMisses = usdaMissesFor(costing.rows, ingMap);
    const diagnostics = costing.totals.diagnostics;

    const persisted = state?.totals ?? null;
    const totalsComputedAt = state?.totalsComputedAt ?? null;
    const drift = {
      cost: persisted != null && !isEqual(persisted.cost, computedTotals.cost),
      nutrition: z
        .record(nutrientKey, z.boolean())
        .parse(
          Object.fromEntries(
            TIER1_NUTRIENT_KEYS.map((key) => [
              key,
              persisted != null &&
                !isEqual(
                  persisted.nutrition[key],
                  computedTotals.nutrition[key],
                ),
            ]),
          ),
        ),
    };

    return {
      persisted: {
        totals: persisted ? withMacros(persisted) : null,
        totalsComputedAt,
        stale:
          totalsComputedAt == null || !hasCurrentNutritionTotals(persisted),
      },
      computed: {
        totals: computedTotals,
        complete: usdaMisses.length === 0,
        diagnostics,
        usdaMisses,
      },
      drift,
    };
  }

  /** Compute and persist derived totals synchronously for explicit single-recipe refreshes. */
  async recompute(recipeIds: RecipeId[]): Promise<number> {
    const ids = uniq(recipeIds);
    if (ids.length === 0) return 0;
    const recipeTotalsDecl = rebuildDeclarations().find(
      (decl) => decl.compute === "recipe.totals",
    );
    const contributingTables = recipeTotalsDecl
      ? contributingCaptureTables(recipeTotalsDecl)
      : [
          "EntityExternalId",
          "Ingredient",
          "Product",
          "ProductUnitMapping",
          "Recipe",
          "RecipeSection",
          "RecipeSectionIngredient",
          "RecipeSectionIngredientOption",
        ];
    const fence = await captureSourceRevisionFence(
      this.db,
      contributingTables,
      [],
      undefined,
      { trackDrainXmin: true },
    );
    const totals = await this.computeStoredTotals(ids);
    const updates = ids.flatMap((id) => {
      const value = totals.get(id);
      return value ? [{ id, totals: value }] : [];
    });
    if (updates.length === 0) return 0;
    try {
      await withTransaction(this.db, (tx) =>
        publishFencedProjectionObligation(tx, fence, async () => {
          await withoutDerivedCapture(tx, () =>
            commitRecipeTotals(databaseForTransaction(tx), {
              updates,
              freshOnlyIds: [],
            }),
          );
        }),
      );
    } catch (error) {
      if (error instanceof StaleSourceRevision) {
        // A newer edit landed while totals were computing; keep recipes stale
        // for catch-up instead of publishing obsolete totals as fresh.
        await requestDerivedCatchUp(this.db);
        return 0;
      }
      throw error;
    }
    if (
      (await enumerateStaleMealRecipeDecisionTotals(this.db, null, 1)).length >
      0
    ) {
      await requestDerivedCatchUp(this.db);
    }
    return updates.length;
  }

  async recomputeQueued(recipeIds: RecipeId[]): Promise<number> {
    return this.dispatchRecompute(recipeIds, {
      source: "recipe-costing.explicit",
    });
  }

  async recomputeForIngredient(
    ingredientId: IngredientId,
    metadata: RecipeRecomputeDispatchMetadata = {
      entity: { entityKind: "ingredient", entityId: ingredientId },
    },
  ): Promise<void> {
    return this.recomputeForIngredients([ingredientId], metadata);
  }

  async recomputeForIngredients(
    ingredientIds: IngredientId[],
    metadata: RecipeRecomputeDispatchMetadata = {},
  ): Promise<void> {
    if (ingredientIds.length === 0) return;
    const uniqueIngredientIds = uniq(ingredientIds);
    return await withTrace(
      TraceNames.service("recipeCosting", "dispatchForIngredient"),
      async (span) => {
        span.setAttributes({
          "ingredient.count": uniqueIngredientIds.length,
          "refresh.source": metadata.source ?? "recipe-costing",
        });
        await recordChange(this.db, {
          kind: "source",
          categories: ["ingredient"],
        });
      },
    );
  }

  /** Record stale totals and broad refresh intent in the same transaction. */
  async dispatchRecompute(
    recipeIds: RecipeId[],
    _metadata: RecipeRecomputeDispatchMetadata = {},
  ): Promise<number> {
    const ids = uniq(recipeIds);
    if (ids.length === 0) return 0;
    await markRecipesStale(this.db, ids);
    await requestDerivedCatchUp(this.db);
    return ids.length;
  }

  async dryRunRecomputeTotals(
    input: Partial<RecipeDryRunRecomputeTotalsInput> = {},
  ): Promise<RecipeDryRunRecomputeTotalsOut> {
    const pageSize = Math.min(
      Math.max(input.pageSize ?? DRY_RUN_RECOMPUTE_DEFAULT_PAGE_SIZE, 1),
      DRY_RUN_RECOMPUTE_MAX_PAGE_SIZE,
    );
    let afterId: RecipeId | undefined;
    if (input.cursor) {
      try {
        afterId = dryRunRecomputeCursor.decode(input.cursor).afterId;
      } catch (error) {
        throw createAppError(
          "INVALID_LIST_INPUT",
          error instanceof Error
            ? error.message
            : "Invalid recipe dry-run cursor",
        );
      }
    }
    return withTrace(
      TraceNames.service("recipeCosting", "dryRunRecomputeTotals"),
      async (span) => {
        const { ids, total, hasMore } = await selectActiveRecipeIdPage(
          this.db,
          { afterId, limit: pageSize },
        );
        const CHUNK = 50;
        const chunkCount = Math.ceil(ids.length / CHUNK);
        span.setAttributes({
          "recipe.total": total,
          "page.size": pageSize,
          "page.count": ids.length,
          "chunk.size": CHUNK,
          "chunk.count": chunkCount,
        });
        // Chunked graph reads keep each chunk's row order; the costing context
        // (sub-recipe closure, ingredients, USDA lookups) and the engine call
        // are shared by the whole page, and a page recipe that is another's
        // sub-recipe is not read again for the closure.
        const chunks: CostingRecipeGraph[][] = [];
        for (let i = 0; i < ids.length; i += CHUNK) {
          chunks.push(
            await getRecipesForCosting(this.db, ids.slice(i, i + CHUNK)),
          );
        }
        const recipes = chunks.flat();
        const totalsMap = await withTrace(
          TraceNames.service("recipeCosting", "computeTotals"),
          async (computeSpan) => {
            computeSpan.setAttribute("recipe.count", recipes.length);
            return this.computePreparedTotals(
              recipes,
              await this.loadContext(
                recipes,
                [],
                new Map(recipes.map((recipe) => [recipe.id, recipe])),
              ),
            );
          },
        );
        let wouldChange = 0;
        let scanned = 0;
        const changedRecipeIds: RecipeShortcode[] = [];
        for (const r of recipes) {
          scanned++;
          const computed = totalsMap.get(r.id);
          // As the write reports it: new figures, or an edit's cleared ones.
          if (
            computed &&
            (r.totalsComputedAt === null ||
              !isEqual(r.storedTotals, toStoredTotals(computed.totals)))
          ) {
            wouldChange++;
            changedRecipeIds.push(r.id);
          }
        }
        const lastId = ids.at(-1);
        const nextCursor =
          hasMore && lastId
            ? dryRunRecomputeCursor.encode({ afterId: lastId })
            : null;
        span.setAttributes({
          "recipe.scanned": scanned,
          "recipe.would_change": wouldChange,
          "page.has_more": nextCursor !== null,
        });
        return {
          wouldChange,
          scanned,
          total,
          pageSize,
          nextCursor,
          changedRecipeIds,
        };
      },
    );
  }

  /** Explicit full refresh uses the same broad recipes Job as mutation capture. */
  async selectAllQueued(): Promise<RecipeId[]> {
    return selectAllActiveRecipeIds(this.db);
  }

  async enqueueAllQueued(ids: RecipeId[]) {
    const total = ids.length;
    if (total === 0) return { enqueued: 0, total: 0 };
    await this.dispatchRecompute(ids, { source: "maintenance.recompute-all" });
    return { enqueued: total, total };
  }

  /** Select persisted pending totals for an explicit refresh request. */
  async selectStaleQueued(): Promise<RecipeId[]> {
    return selectAllStaleRecipeIds(this.db);
  }

  async enqueueStaleQueued(ids: RecipeId[]) {
    const total = ids.length;
    if (total === 0) return { enqueued: 0, total: 0 };
    await this.dispatchRecompute(ids, {
      source: "maintenance.recompute-stale",
    });
    return { enqueued: total, total };
  }
}
