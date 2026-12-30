import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import type {
  CandidateEquivalence,
  EquivalenceReport,
} from "@cubby/schemas/equivalences";
import { parseShortcodeFor, type RecipeId } from "@cubby/schemas/identifiers";
import type { recipeCostingExplainDetail } from "@cubby/schemas/mcp";
import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";
import {
  recipeGraphOut,
  recipeWithSideEffectsOut,
  type recipeCookbookScopeInput,
  type recipeIdInput,
} from "@cubby/schemas/recipe";
import {
  recipeServingsForRead,
  type RecipeCostingExplain,
  type RecipeDecisions,
} from "@cubby/schemas/recipe-shared";
import type { makeableRecipesInput } from "@cubby/schemas/suggestions";
import { uniq } from "es-toolkit";
import { z } from "zod";

import { getCostingIngredientsByIDs } from "~/domains/ingredient/server/repo/ingredient-with-food";
import { getMultiMeasureRecipeIngredients } from "~/domains/product/server/repo/equivalences";
import { harvestEquivalences } from "~/domains/product/server/repo/harvest-equivalences";
import {
  recipeContract,
  recipeNutritionOut,
  recipeStreamsContract,
  recipeAvailabilityContract,
} from "~/domains/recipe/recipe.contract";
import {
  duplicateRecipe,
  getRecipesByIDs,
  readRecipeById,
  recipeScaffold,
} from "~/domains/recipe/server/repo/crud";
import { recipeInsights } from "~/domains/recipe/server/repo/insights";
import {
  getAllTags,
  getIngredientCooccurrence,
  getIngredientUsage,
  getRecipeDependencyGraph,
  getRecipePreviousCooks,
} from "~/domains/recipe/server/repo/queries";
import { saveRecipeAsVariant } from "~/domains/recipe/server/repo/variant";
import {
  runCookbookDecision,
  runCookbookStructuredExtraction,
  startCookbookExtractionRun,
} from "~/domains/recipe/server/service/cookbook-ai-transport.service";
import { generateRecipeFlow } from "~/domains/recipe/server/service/recipe-flow/recipe-flow.service";
import {
  finishCookbookExtractionRunRecord,
  reportCookbookExtractionProgressRecord,
} from "~/domains/run/server/repo/ensure-run";
import { scaleTotals } from "~/lib/nutrition-estimates";
import { recipeYieldGrams } from "~/lib/preparation-yield";
import { servingYieldWarnings } from "~/lib/serving-yield-warnings";
import { getIngredientMappings } from "~/lib/unit-mapping-utils";
import { wasm } from "~/lib/wasm";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import type { Database } from "~/server/db";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { createAppError } from "~/server/errors/app-error";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import {
  bindShortcodeResolver,
  resolveLiveShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { streamCoordinator } from "~/server/lib/bulk-stream";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";
import { implementSubscriptionDomain } from "~/server/operation-runtime/subscription-domain.server";

import {
  MAKEABLE_CANDIDATE_CAP,
  rankMakeableRecipes,
} from "./makeable-ranking";
import * as imports from "./recipe-import.server";
import { patchRecipeLine } from "./recipe-line-patch";
import { reparseRecipeLine } from "./recipe-line-reparse";

const recipeShortcodes = bindShortcodeResolver("recipe");
const cookbookShortcodes = bindShortcodeResolver("cookbook");

async function getManyRecipesByIDs(
  db: Database,
  input: { ids: Parameters<typeof recipeShortcodes.all>[1] },
) {
  return getRecipesByIDs(db, await recipeShortcodes.all(db, input.ids));
}

export async function duplicateWorkflow(
  context: AuthenticatedOperationContext,
  input: typeof recipeIdInput._output,
) {
  const sourceId = await recipeShortcodes.one(context.db, input.id);
  const duplicated = await duplicateRecipe(
    context.db,
    sourceId,
    context.actorContext,
  );
  const entityId = await recipeShortcodes.one(context.db, duplicated.id);
  await context.services.recipeCosting.dispatchRecompute([entityId], {
    source: "recipe.duplicate",
    entity: { entityKind: "recipe", entityId },
  });
  return {
    ...duplicated,
    sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
  };
}

const cookbookScoped =
  <Output>(
    read: (
      db: Database,
      id: Parameters<typeof getRecipeDependencyGraph>[1],
    ) => Promise<Output>,
  ) =>
  async (
    db: Database,
    input: typeof recipeCookbookScopeInput._output,
  ): Promise<Output> =>
    read(
      db,
      input?.cookbookId
        ? await cookbookShortcodes.one(db, input.cookbookId)
        : undefined,
    );

type Costing = AuthenticatedOperationContext["services"]["recipeCosting"];
async function recomputeOne(
  db: Database,
  input: typeof recipeIdInput._output,
  costing: Costing,
) {
  const processed = await costing.recompute([
    await recipeShortcodes.one(db, input.id),
  ]);
  return { processed };
}

type RecipeCostingCoordinatorResult = {
  readonly enqueued: number;
  readonly total: number;
};

const recipeCostingCoordinator =
  (
    select: (costing: Costing) => Promise<RecipeId[]>,
    enqueue: (
      costing: Costing,
      ids: RecipeId[],
    ) => Promise<RecipeCostingCoordinatorResult>,
  ) =>
  (costing: Costing, signal?: AbortSignal) =>
    streamCoordinator({
      signal,
      select: () => select(costing),
      total: (ids) => ids.length,
      commit: (ids) => enqueue(costing, ids),
    });

export const recomputeAllDurableWorkflow = recipeCostingCoordinator(
  (costing) => costing.selectAllQueued(),
  (costing, ids) => costing.enqueueAllQueued(ids),
);
export const recomputeStaleDurableWorkflow = recipeCostingCoordinator(
  (costing) => costing.selectStaleQueued(),
  (costing, ids) => costing.enqueueStaleQueued(ids),
);

const convertWithinKind = (
  value: number,
  fromUnit: string,
  toUnit: string,
): number | null => {
  if (fromUnit === toUnit) return value;
  try {
    const kind = wasm.amount_kind({ value: 1, unit: toUnit });
    const from = wasm.conv_amount_to_kind([], kind, { value, unit: fromUnit });
    const per = wasm.conv_amount_to_kind([], kind, { value: 1, unit: toUnit });
    if (!from || !per || !(per.value > 0) || !Number.isFinite(from.value))
      return null;
    return from.value / per.value;
  } catch {
    return null;
  }
};

const compareEquivalences = (
  candidates: ReturnType<typeof harvestEquivalences>,
  ingredients: Awaited<ReturnType<typeof getCostingIngredientsByIDs>>,
): EquivalenceReport => {
  const mappingsById = new Map(
    ingredients.map((ingredient) => [
      ingredient.id,
      getIngredientMappings({
        product: ingredient.product.map((product) => ({
          ...product,
          price: product.pricing.effectivePrice,
        })),
      }),
    ]),
  );
  const visible: CandidateEquivalence[] = [];
  let hiddenCovered = 0;
  for (const candidate of candidates) {
    const mappings = mappingsById.get(candidate.ingredientId);
    let existing: number | null = null;
    if (mappings?.length) {
      try {
        const kind = wasm.amount_kind({ value: 1, unit: candidate.unitB });
        const converted = wasm.conv_amount_to_kind(mappings, kind, {
          value: 1,
          unit: candidate.unitA,
        });
        if (converted?.value && Number.isFinite(converted.value))
          existing = convertWithinKind(
            converted.value,
            converted.unit,
            candidate.unitB,
          );
      } catch {
        // SILENT: no conversion path between the two units is expected for a
        // genuinely novel equivalence; `existing` stays null and the
        // `existing == null` branch below already treats that as visible.
      }
    }
    if (existing == null) {
      visible.push(candidate);
      continue;
    }
    const factor = Math.max(
      existing / candidate.medianRatio,
      candidate.medianRatio / existing,
    );
    if (factor <= 1.15) hiddenCovered++;
    else visible.push({ ...candidate, existingRatio: existing });
  }
  return { candidates: visible, hiddenCovered };
};

async function harvestEquivalencesReport(
  db: Database,
  usdaClient: Parameters<typeof getCostingIngredientsByIDs>[1],
): Promise<EquivalenceReport> {
  const rows = await getMultiMeasureRecipeIngredients(db);
  const candidates = harvestEquivalences(rows, {
    kindOf: (amount) => wasm.amount_kind(amount),
    convert: convertWithinKind,
  });
  if (candidates.length === 0) return { candidates: [], hiddenCovered: 0 };
  const ingredients = await getCostingIngredientsByIDs(
    db,
    usdaClient,
    uniq(candidates.map((candidate) => candidate.ingredientEntityId)),
  );
  return compareEquivalences(candidates, ingredients);
}

type MakeableAvailability = Pick<
  AuthenticatedOperationContext["services"]["availability"],
  "getRecipesAvailability"
>;
export async function getMakeableWorkflow(
  db: Database,
  input: typeof makeableRecipesInput._output,
  availability: MakeableAvailability,
) {
  const candidates = await recipeScaffold.read(db, {
    filters: { subRecipe: false },
    sorts: [{ orderBy: "name", direction: "asc" }],
    pagination: { pageIndex: 0, pageSize: MAKEABLE_CANDIDATE_CAP },
    projection: ["id"],
  });
  const availabilities = await availability.getRecipesAvailability(
    candidates.data.map((item) => parseShortcodeFor("recipe", item.id)),
  );
  return rankMakeableRecipes(
    availabilities,
    z.number().parse(candidates.count),
    input,
  );
}

export async function explainCostingWorkflow(
  db: Database,
  input: typeof recipeIdInput._output & { decisions?: RecipeDecisions },
  costing: Costing,
) {
  return costing.explainRecipe(
    await recipeShortcodes.one(db, input.id),
    input.decisions,
  );
}

const COVERAGE_GAPS = ["price", "weight", "nutrients"] as const;

/**
 * Per costed line, which of price / weight / nutrients cannot be derived —
 * the `explainRecipe` row flags, read fresh from the stored recipe so an
 * agent sees what blocks costing right after a write. MCP projection only:
 * the entity output stays as the manifest declares it.
 */
export async function recipeLineCoverage(
  context: EntityKernelContext,
  recipeCode: string,
) {
  const explain = await context.services.recipeCosting.explainRecipe(
    await recipeShortcodes.one(context.db, recipeCode),
  );
  return explain.computed.diagnostics.map((line) => ({
    id: line.id,
    name: line.name,
    missing: COVERAGE_GAPS.filter((gap) => line.missing[gap]),
  }));
}

const withLineCoverage = async <T extends { id: string }>(
  context: EntityKernelContext,
  saved: T,
) => ({
  ...saved,
  lineCoverage: await recipeLineCoverage(context, saved.id),
});

export const recipeHandlers = implementOperationDomain(recipeContract, {
  getManyByIDs: async (context, input) =>
    publicFieldEnvelopeRows({
      db: context.db,
      entity: "recipe",
      schema: recipeGraphOut,
      rows: await getManyRecipesByIDs(context.db, input),
    }),
  duplicate: async (context, input) => {
    const result = await duplicateWorkflow(context, input);
    const [row] = await publicFieldEnvelopeRows({
      db: context.db,
      entity: "recipe",
      schema: recipeWithSideEffectsOut,
      rows: [result],
    });
    if (!row) throw new Error("Duplicated recipe result is missing");
    return row;
  },
  saveAsVariant: async (context, input) => {
    const { id } = await saveRecipeAsVariant(
      context.db,
      input,
      context.actorContext,
    );
    await context.services.recipeCosting.dispatchRecompute([id], {
      source: "recipe.saveAsVariant",
      entity: { entityKind: "recipe", entityId: id },
    });
    const saved = await readRecipeById(context.db, id);
    if (!saved)
      throw createAppError(
        "RUN_OPERATION_OUTCOME_UNCERTAIN",
        "Saved variant could not be read back; read back before retrying.",
      );
    const [row] = await publicFieldEnvelopeRows({
      db: context.db,
      entity: "recipe",
      schema: recipeWithSideEffectsOut,
      rows: [{ ...saved, sideEffects: EMPTY_MUTATION_SIDE_EFFECTS }],
    });
    if (!row) throw new Error("Saved variant result is missing");
    return row;
  },
  insights: (context) => recipeInsights(context.db),
  getIngredientCooccurrence: (context, input) =>
    getIngredientCooccurrence(context.db, input?.minEdgeWeight ?? 2),
  getDependencyGraph: (context, input) =>
    cookbookScoped(getRecipeDependencyGraph)(context.db, input),
  getIngredientUsage: (context, input) =>
    cookbookScoped(getIngredientUsage)(context.db, input),
  recomputeOne: (context, input) =>
    recomputeOne(context.db, input, context.services.recipeCosting),
  previousCooks: async (context, input) =>
    getRecipePreviousCooks(
      context.db,
      await recipeShortcodes.one(context.db, input.id),
      input.id,
      input.limit,
    ),
  dryRunRecomputeTotals: (context, input) =>
    context.services.recipeCosting.dryRunRecomputeTotals(input),
  explainCosting: (context, input) =>
    explainCostingWorkflow(context.db, input, context.services.recipeCosting),
  generateFlow: async (context, input) => {
    return generateRecipeFlow(
      context.db,
      { ...input, id: await recipeShortcodes.one(context.db, input.id) },
      aiCallOwner(context.actorContext),
    );
  },
  harvestEquivalences: (context) =>
    harvestEquivalencesReport(context.db, context.usdaClient),
  scrape: (context, input) => imports.scrapeWorkflow(context, input),
  parseHtml: (context, input) => imports.parseHtmlWorkflow(context, input),
  extractFromText: (context, input) =>
    imports.extractFromTextWorkflow(context, input),
  extractFromImage: (context, input) =>
    imports.extractFromImageWorkflow(context, input),
  extractFromPdf: (context, input) =>
    imports.extractFromPdfWorkflow(context, input),
  upsertCookbook: (context, input) =>
    imports.upsertCookbookWorkflow(context, input),
  getCookbookSource: (context, input) =>
    imports.getCookbookSourceWorkflow(context, input),
  getCookbookDiff: (context, input) =>
    imports.getCookbookDiffWorkflow(context, input),
  setCookbookProduct: (context, input) =>
    imports.setCookbookProductWorkflow(context, input),
  deleteCookbook: (context, input) =>
    imports.deleteCookbookWorkflow(context, input),
  startCookbookExtractionRun: (context, input) =>
    startCookbookExtractionRun(context.db, context.actorContext, input),
  finishCookbookExtractionRun: (context, input) =>
    finishCookbookExtractionRunRecord(context.db, context.actorContext, input),
  reportCookbookRunProgress: (context, input) =>
    reportCookbookExtractionProgressRecord(
      context.db,
      context.actorContext,
      input,
    ),
  cookbookDecide: (context, input) => runCookbookDecision(context, input),
  cookbookExtractStructured: (context, input) =>
    runCookbookStructuredExtraction(context, input),
  attachCookbookRecipePhoto: (context, input) =>
    imports.attachCookbookRecipePhotoWorkflow(context, input),
  nutrition: (context, input) => recipeNutrition(context, input),
  costingExplanation: async (context, input) =>
    costingExplanation(
      await explainCostingWorkflow(
        context.db,
        { id: input.id, decisions: input.decisions },
        context.services.recipeCosting,
      ),
      input.detail,
    ),
  tags: (context) => getAllTags(context.db),
  scrapeUrl: (context, input) => imports.scrapeWorkflow(context, input.url),
  importFromUrl: async (context, input) =>
    withLineCoverage(
      context,
      await imports.insertImportWorkflow(
        context,
        await imports.scrapeWorkflow(context, input.url),
      ),
    ),
  createFromText: async (context, input) => {
    const importRecipe = {
      meta: {
        title: input.name,
        description: input.notes || undefined,
        recipe_yield: input.yield || undefined,
      },
      sections: input.sections.map((section) => ({
        name: section.name || undefined,
        ingredients: section.ingredients,
        instructions: section.instructions,
      })),
      references: [],
      servings: input.servings ?? undefined,
    };
    return withLineCoverage(
      context,
      await imports.insertImportWorkflow(context, importRecipe),
    );
  },
  reprocessCookbookOnce: (context, input) =>
    imports.reprocessCookbookChunkWorkflow(context, input),
  importCookbookRecipesOnce: (context, input) =>
    imports.importCookbookChunkWorkflow(context, input),
  reparseLine: async (context, input) => {
    return reparseRecipeLine(context, input);
  },
  patchLine: async (context, input) => {
    const patched = await patchRecipeLine(context, input);
    return {
      ...patched,
      lineCoverage: await recipeLineCoverage(context, patched.recipeId),
    };
  },
});

export const effectiveRecipeServings = recipeServingsForRead;

export const buildRecipeNutrition = (input: {
  recipe: { id: string; name: string };
  recipeServings: number;
  requestedServings: number;
  yieldGrams: number | null;
  explain: RecipeCostingExplain;
}) => {
  const scaled = scaleTotals(
    input.explain.computed.totals,
    input.requestedServings / input.recipeServings,
  );
  const unmappedLines = input.explain.computed.diagnostics.flatMap((line) => {
    const reasons = [
      ...(line.missing.weight ? (["weight"] as const) : []),
      ...(line.missing.nutrients ? (["nutrients"] as const) : []),
    ];
    return reasons.length > 0
      ? [{ id: line.id, name: line.name, reasons }]
      : [];
  });
  return recipeNutritionOut.parse({
    recipe: input.recipe,
    recipeServings: input.recipeServings,
    requestedServings: input.requestedServings,
    nutrition: scaled.nutrition,
    warnings: servingYieldWarnings({
      servings: input.recipeServings,
      yieldGrams: input.yieldGrams,
    }),
    coverage: {
      totalLines: input.explain.computed.diagnostics.length,
      mappedLines:
        input.explain.computed.diagnostics.length - unmappedLines.length,
      unmappedLines,
    },
  });
};

const recipeServingBasis = entityFieldEnvelopeSchemas.recipe.detail.pick({
  id: true,
  name: true,
  fields: true,
  yield: true,
});

/** Refuses a recipe with no effective serving basis instead of guessing. */
async function recipeNutrition(
  context: AuthenticatedOperationContext,
  input: { recipeId: string; servings: number },
) {
  const detail = await executeEntityAs(context, "get", {
    entity: "recipe",
    id: input.recipeId,
    missing: "error",
  });
  if (!detail.item)
    throw createAppError("RECIPE_NOT_FOUND", "Recipe not found");
  const recipe = recipeServingBasis.parse(detail.item);
  const recipeServings = effectiveRecipeServings(recipe);
  if (!recipeServings || recipeServings <= 0)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Recipe ${input.recipeId} has no effective serving basis`,
    );
  const recipeId = (
    await resolveLiveShortcodes(context.db, [input.recipeId], "recipe")
  ).get(input.recipeId);
  if (!recipeId) throw createAppError("RECIPE_NOT_FOUND", "Recipe not found");
  return buildRecipeNutrition({
    recipe: { id: input.recipeId, name: recipe.name },
    recipeServings,
    requestedServings: input.servings,
    yieldGrams: recipeYieldGrams(recipe.yield ?? null),
    explain: await context.services.recipeCosting.explainRecipe(recipeId),
  });
}

/** `detail: "lines"` drops both totals blocks and the drift record. */
export function costingExplanation(
  explain: RecipeCostingExplain,
  detail: z.output<typeof recipeCostingExplainDetail>,
) {
  if (detail === "full") return explain;
  const { totals: _persistedTotals, ...persisted } = explain.persisted;
  const { totals: computedTotals, ...computed } = explain.computed;
  return {
    detail: "lines" as const,
    persisted,
    computed,
    coverage: {
      cost: computedTotals.cost,
      kcal: computedTotals.nutrition.kcal,
    },
  };
}

export const recipeAvailabilityHandlers = implementOperationDomain(
  recipeAvailabilityContract,
  {
    getRecipeAvailability: (context, input) =>
      context.services.availability.getRecipeAvailability(
        input.recipeId,
        undefined,
        input.decisions,
        input.scale,
      ),
    getMakeable: (context, input) =>
      getMakeableWorkflow(context.db, input, context.services.availability),
  },
);

export const recipeStreamHandlers = implementSubscriptionDomain(
  recipeStreamsContract,
  {
    recomputeAllDurable: (context, _input, signal) =>
      recomputeAllDurableWorkflow(context.services.recipeCosting, signal),
    recomputeStaleDurable: (context, _input, signal) =>
      recomputeStaleDurableWorkflow(context.services.recipeCosting, signal),
    importCookbookStream: (context, input, signal) =>
      imports.importCookbookWorkflow(context, input, signal),
    reprocessCookbook: (context, input, signal) =>
      imports.reprocessCookbookWorkflow(context, input, signal),
  },
);
