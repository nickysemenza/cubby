import { recipeAvailabilityOut } from "@cubby/schemas/availability";
import { positiveAmount } from "@cubby/schemas/codec";
import { cookbookOut as cookbookSummary } from "@cubby/schemas/entities/cookbook";
import { equivalenceReportSchema } from "@cubby/schemas/equivalences";
import {
  ingredientShortcode,
  recipeShortcode,
} from "@cubby/schemas/identifiers";
import {
  attachCookbookRecipePhotoInput,
  attachCookbookRecipePhotoOut,
  cookbookDecideInput,
  cookbookDecideOut,
  cookbookDiffInput,
  cookbookDiffOut,
  cookbookExtractStructuredInput,
  cookbookExtractStructuredOut,
  cookbookIdInput,
  cookbookIdOut,
  cookbookImportEventSchema,
  cookbookReprocessEventSchema,
  cookbookSourceOut,
  deleteCookbookOut,
  finishCookbookExtractionRunInput,
  finishCookbookExtractionRunOut,
  cookbookImportChunkInput,
  cookbookReprocessChunkInput,
  importCookbookStreamInput,
  importRecipeSchema,
  mcpRecipeCreateFromTextInput,
  parseRecipeHtmlInput,
  recipeImportIdOut,
  recipeLineCoverageOut,
  reportCookbookRunProgressInput,
  reportCookbookRunProgressOut,
  scrapeRecipeInput,
  setCookbookProductInput,
  startCookbookExtractionRunInput,
  startCookbookExtractionRunOut,
  upsertCookbookInput,
} from "@cubby/schemas/import-recipe";
import { ingredientCooccurrenceSchema } from "@cubby/schemas/ingredient-cooccurrence";
import { ingredientUsageSchema } from "@cubby/schemas/ingredient-usage";
import {
  recipeCostingExplainDetail,
  recipeCostingExplainMcpOut,
  scrapeRecipeMcpOut,
} from "@cubby/schemas/mcp";
import { nutritionEstimate } from "@cubby/schemas/nutrition";
import {
  recipeCooccurrenceInput,
  recipeCookbookScopeInput,
  recipeDryRunRecomputeTotalsInput,
  recipeDryRunRecomputeTotalsOut,
  recipeGraphListOut,
  recipeIdInput,
  recipeIdsInput,
  recipeLineOptionInput,
  recipePreviousCooksInput,
  recipePreviousCooksOut,
  recipeRecomputeAllOut,
  recipeSaveAsVariantInput,
  recipeTagsOut,
  recipeWithSideEffectsOut,
} from "@cubby/schemas/recipe";
import { recipeDependencyGraphSchema } from "@cubby/schemas/recipe-dependency-graph";
import {
  recipeFlowArtifactSchema,
  recipeFlowGenerateInputSchema,
} from "@cubby/schemas/recipe-flow";
import {
  recipeCostingExplain,
  recipeDecisions,
  servingYieldWarning,
} from "@cubby/schemas/recipe-shared";
import {
  makeableRecipesInput,
  makeableRecipesOut,
  recipeAvailabilityInput,
} from "@cubby/schemas/suggestions";
import { z } from "zod";

import {
  defineContract,
  mutation,
  query,
  subscription,
} from "~/contracts/define";

const recipeNutritionInput = z.object({
  recipeId: recipeShortcode,
  servings: z.number().positive(),
});
export const recipeNutritionOut = z.object({
  recipe: z.object({ id: recipeShortcode, name: z.string() }),
  recipeServings: z.number().positive(),
  requestedServings: z.number().positive(),
  nutrition: nutritionEstimate,
  warnings: z.array(servingYieldWarning).optional(),
  coverage: z.object({
    totalLines: z.number().int().nonnegative(),
    mappedLines: z.number().int().nonnegative(),
    unmappedLines: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        reasons: z.array(z.enum(["weight", "nutrients"])),
      }),
    ),
  }),
});

export const recipeLinePatchFields = z
  .object({
    amounts: z
      .array(positiveAmount)
      .min(1)
      .optional()
      .describe('Replacement amounts, e.g. [{ value: 150, unit: "g" }]'),
    ingredientId: ingredientShortcode
      .optional()
      .describe("Point the line at this ingredient instead"),
    subRecipeId: recipeShortcode
      .optional()
      .describe("Point the line at this sub-recipe instead"),
    rawLine: z.string().optional().describe("Replacement source line text"),
    modifier: z.string().optional().describe("Replacement prep modifier"),
    optional: z
      .boolean()
      .optional()
      .describe("Whether this ingredient line is optional"),
    retainedFraction: z
      .number()
      .gt(0)
      .lte(1)
      .nullable()
      .optional()
      .describe(
        "Optional edible/retained fraction override in (0, 1] (scales eaten weight and nutrients while keeping purchased cost at 100%; pass null to clear)",
      ),
    options: z
      .array(recipeLineOptionInput)
      .optional()
      .describe("Replacement ordered alternative options"),
    promoteOptionIndex: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "1-based option index to promote to Option 0 (swaps with the current primary)",
      ),
  })
  .refine((patch) => !(patch.ingredientId && patch.subRecipeId), {
    message: "Give ingredientId or subRecipeId, not both",
  })
  .refine(
    (patch) =>
      !(
        patch.promoteOptionIndex !== undefined &&
        (patch.ingredientId || patch.subRecipeId)
      ),
    {
      message:
        "Do not combine promoteOptionIndex with ingredientId or subRecipeId",
    },
  )
  .refine((patch) => Object.values(patch).some((v) => v !== undefined), {
    message: "Give at least one field to change",
  });

const recipeLinePatchInput = z.object({
  recipeId: recipeShortcode,
  // Declared exception: a recipe line has no shortcode; this is the row id
  // `recipe_insights` returns (using_ingredient usages[].lineId, costing
  // per-line diagnostics id).
  lineId: z.uuid(),
  patch: recipeLinePatchFields,
});

/** The saved recipe's id plus per-line costing gaps (MCP-only writes). */
const recipeImportWriteOut = recipeImportIdOut.extend({
  lineCoverage: recipeLineCoverageOut,
});

const recipeLinePatchOut = z.object({
  recipeId: recipeShortcode,
  lineCoverage: recipeLineCoverageOut,
  line: z.object({
    type: z.enum(["ingredient", "recipe"]),
    ingredientId: ingredientShortcode.nullable(),
    subRecipeId: recipeShortcode.nullable(),
    amounts: z.array(z.object({ value: z.number(), unit: z.string() })),
    rawLine: z.string().nullish(),
    modifier: z.string().nullish(),
  }),
});

const cookbookReprocessOnceOut = z.object({
  reprocessed: z.number().int().nonnegative(),
  /** Where the next call starts; null when this window was the last. */
  nextStart: z.number().int().nonnegative().nullable(),
});
const cookbookImportOnceOut = z.object({
  imported: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  /** The raw reason each failed source recipe gave. */
  failures: z.array(
    z.object({ sourceRecipeId: z.string(), error: z.string() }),
  ),
  /** Source recipes the book still does not hold. */
  remaining: z.number().int().nonnegative(),
});

const recipeLineReparseInput = z.object({
  recipeId: recipeShortcode,
  // Declared exception: a recipe line has no shortcode (see `recipeLinePatchInput`).
  lineId: z.uuid(),
});
const recipeLineReparseOut = z.object({
  recipeId: recipeShortcode,
  status: z.enum(["updated", "unchanged"]),
  /** The axes written, in the order the parser reports drift. */
  changed: z.array(z.enum(["amount", "modifier", "name"])),
});

export const recipeExtractFromTextInput = z.object({
  text: z
    .string()
    .min(1)
    .max(100_000)
    .describe(
      "Unstructured recipe prose, Markdown, or pasted email text to extract",
    ),
  url: z
    .url()
    .optional()
    .describe("Optional source URL kept for recipe provenance"),
});

export const recipeExtractFromImageInput = z.object({
  images: z
    .array(z.string().min(1))
    .min(1)
    .max(4)
    .describe(
      "1 to 4 recipe photos or screenshots as base64 data URLs or public HTTP(S) image URLs",
    ),
  contextText: z
    .string()
    .max(2_000)
    .optional()
    .describe("Optional note or hint accompanying the recipe photo(s)"),
});

export const recipeExtractFromPdfInput = z.object({
  dataBase64: z
    .string()
    .min(1)
    .describe(
      "Base64-encoded PDF bytes (raw base64 or data:application/pdf;base64,...)",
    ),
  filename: z.string().max(255).optional().describe("Optional PDF filename"),
});

export const recipeGraphRead = recipeGraphListOut.element;
export const recipeDuplicateRead = recipeWithSideEffectsOut;

export const recipeContract = defineContract(
  "recipe",
  {
    getManyByIDs: query({
      note: "entity_read.get per id, or entity_read.list with an ids filter on recipes",
      input: recipeIdsInput,
      output: z.array(recipeGraphRead),
      cache: { tags: [["recipe"]] },
    }),
    duplicate: mutation({
      note: "entity_read.get the recipe, then entity.create the copy",
      command: { label: "Duplicate recipe", confirmation: null },
      input: recipeIdInput,
      output: recipeDuplicateRead,
      invalidates: ["recipeList"],
    }),
    saveAsVariant: mutation({
      native: {
        method: "saveRecipeAsVariant",
        doc: "Save edited recipe content as a new recipe linked to the one it started from. The source recipe is not changed.",
      },
      note: "Editor save that keeps the original; agents use entity.create with forkedFromRecipeId",
      command: { label: "Save as variant", confirmation: null },
      input: recipeSaveAsVariantInput,
      output: recipeDuplicateRead,
      // The source recipe's own page lists its variants.
      invalidates: ["recipe"],
    }),
    insights: query({
      exposure: "view",
      input: z.object({}),
      output: z.object({
        months: z.array(
          z.object({
            month: z.string(),
            recipes: z.number(),
            withCalories: z.number(),
            withServingCost: z.number(),
            medianServingCost: z.number().nullable(),
          }),
        ),
        medianServingCost: z.number().nullable(),
      }),
      cache: { tags: [["recipe"]] },
    }),
    getIngredientCooccurrence: query({
      input: recipeCooccurrenceInput,
      output: ingredientCooccurrenceSchema,
      cache: { tags: [["recipe", "cooccurrence"]] },
    }),
    getDependencyGraph: query({
      input: recipeCookbookScopeInput,
      output: recipeDependencyGraphSchema,
      cache: { tags: [["recipe", "dependencyGraph"]] },
    }),
    getIngredientUsage: query({
      native: { method: "ingredientUsage" },
      input: recipeCookbookScopeInput,
      output: ingredientUsageSchema,
      cache: { tags: [["recipe", "ingredientUsage"]] },
    }),
    recomputeOne: mutation({
      exposure: "capability",
      description:
        "Recompute one recipe’s derived totals from its current ingredients and mappings. This writes derived values; inspect recipe.costing_explanation afterward.",
      input: recipeIdInput,
      output: recipeRecomputeAllOut,
      invalidates: ["recipe"],
    }),
    previousCooks: query({
      exposure: "capability",
      native: {
        method: "recipePreviousCooks",
        doc: "Recent genuine cooks of a recipe (scale, yield, containers, and cook note), newest first.",
      },
      description:
        "Recent genuine cooks of a recipe (scale, measured yield, container breakdown, and cook note), newest first. Excludes future plans with no cook evidence.",
      input: recipePreviousCooksInput,
      output: recipePreviousCooksOut,
      cache: { tags: [["meal"], ["recipe"]] },
    }),
    // Reads that drive imports or delegate to modules owning a strong database.
    dryRunRecomputeTotals: query({
      exposure: "capability",
      description:
        "Preview one bounded page of recipes whose derived totals would change under the current calculation rules. Pass nextCursor back as cursor until it is null. This is read-only; use recompute_one only for a reviewed recipe.",
      input: recipeDryRunRecomputeTotalsInput,
      output: recipeDryRunRecomputeTotalsOut,
      cache: { tags: [["recipe", "dryRun"]] },
    }),
    explainCosting: query({
      native: { method: "explainRecipeCosting" },
      input: recipeIdInput
        .extend({
          decisions: recipeDecisions.optional(),
        })
        .meta({ id: "RecipeCostingExplainInput" }),
      output: recipeCostingExplain.meta({ id: "RecipeCostingExplainOut" }),
      cache: { tags: [["recipe", "costing"]] },
    }),
    generateFlow: mutation({
      note: "Recipe page walkthrough button; model-backed render for the UI",
      command: { label: "Generate walkthrough", confirmation: null },
      input: recipeFlowGenerateInputSchema,
      output: recipeFlowArtifactSchema,
      invalidates: ["recipe"],
    }),
    harvestEquivalences: query({
      exposure: "capability",
      description:
        "Read candidate ingredient equivalences harvested from recipe data. Treat these as leads and review the source before changing an Ingredient.",
      input: z.undefined(),
      output: equivalenceReportSchema,
      cache: { tags: [["recipe", "equivalences"]] },
    }),
    scrape: mutation({
      note: "Recipe form URL prefill; agents read nutrition_read.scrape_url or import through nutrition.import_from_url",
      input: scrapeRecipeInput,
      output: importRecipeSchema,
      invalidates: [],
    }),
    // Agent-facing (MCP `recipe_insights`, `recipe_import`).
    /** Nutrient totals scaled to a serving count, with mapped-line coverage. */
    nutrition: query({
      exposure: "capability",
      description:
        "Recipe nutrient totals scaled to a requested serving count, plus mapped-line coverage and compact reasons for unmapped lines. Refuses a recipe with no effective serving basis instead of guessing.",
      input: recipeNutritionInput,
      output: recipeNutritionOut,
    }),
    /** `explainCosting` trimmed to the per-line diagnostics unless `detail: "full"`. */
    costingExplanation: query({
      exposure: "capability",
      description:
        'A recipe\'s cost/calorie totals with per-ingredient diagnostics. `detail: "lines"` (default) drops the two full nutrient-totals blocks and the drift record and returns only the per-line diagnostics plus a cost/kcal coverage headline — use it when hunting the uncovered line, not the number.',
      input: z.object({
        id: recipeShortcode,
        detail: recipeCostingExplainDetail.default("lines"),
        decisions: recipeDecisions.optional(),
      }),
      output: recipeCostingExplainMcpOut,
    }),
    tags: query({
      exposure: "capability",
      description: "Every distinct recipe tag in use.",
      input: z.undefined(),
      output: recipeTagsOut,
    }),
    /** Parse a recipe URL into structured form without saving it. */
    scrapeUrl: query({
      exposure: "capability",
      description:
        "Parse a recipe from a URL into structured form WITHOUT saving it; nutrition.import_from_url saves.",
      openWorld: true,
      input: z.object({ url: scrapeRecipeInput }),
      output: scrapeRecipeMcpOut,
      cache: { tags: [] },
    }),
    importFromUrl: mutation({
      exposure: "capability",
      description:
        "Scrape a recipe from a URL and save it in one step; returns the new recipe's shortcode and `lineCoverage` (per line, which of price/weight/nutrients are still missing). nutrition_read.scrape_url parses without saving.",
      openWorld: true,
      input: z.object({ url: scrapeRecipeInput }),
      output: recipeImportWriteOut,
      invalidates: ["recipe"],
    }),
    createFromText: mutation({
      exposure: "capability",
      description:
        "Create a recipe from raw text lines WITHOUT pre-resolving ingredient IDs — the path for a pasted prep sheet. Use entity.create(recipe) when you already have ingredient ids. Also returns `lineCoverage`.",
      input: mcpRecipeCreateFromTextInput,
      output: recipeImportWriteOut,
      invalidates: ["recipe"],
    }),
    /** Change one ingredient line without resending the recipe's sections. */
    patchLine: mutation({
      exposure: "capability",
      description:
        "Change one recipe ingredient line — its amounts, the ingredient or sub-recipe it points at, or its source text/modifier — without resending the recipe's sections. The line keeps its position and every other line and instruction is left as-is. `lineId` comes from nutrition_read.costing_explanation's per-line diagnostics or nutrition_read.recipe_usages's usages. Also returns the recipe's refreshed `lineCoverage`.",
      input: recipeLinePatchInput,
      output: recipeLinePatchOut,
      invalidates: ["recipe"],
    }),
    /**
     * `reprocessCookbook` for a client with no stream, one bounded window per call (the server
     * caps it): the same workflow, finalized per window, answered with where to continue.
     */
    reprocessCookbookOnce: mutation({
      native: {
        method: "reprocessCookbook",
        doc: "Re-derives a cookbook's imported recipes from its stored extraction (no AI) and answers once with the summary.",
      },
      exposure: "capability",
      description:
        "Reprocess one bounded window of a Cookbook's already-imported recipes in place from its stored `rawJson`: re-parses every ingredient line with the current hybrid parser, re-applies title and line normalization, and re-resolves ingredients and sub-recipes without deleting recipes. Ingredient lines are rewritten from the source, replacing manual line edits. Start at `start: 0` and call again with the returned `nextStart` until it is null.",
      input: cookbookReprocessChunkInput,
      output: cookbookReprocessOnceOut,
      invalidates: ["recipe", "cookbook"],
    }),
    /** `importCookbookStream` for one capped chunk of source recipes, answered with its counts. */
    importCookbookRecipesOnce: mutation({
      native: {
        method: "importCookbookRecipes",
        doc: "Imports the named source recipes from a cookbook's stored extraction and answers once with the summary.",
      },
      exposure: "capability",
      description:
        "Import one bounded chunk of missing source recipes from a Cookbook's stored `rawJson` using the hybrid ingredient parser and title normalization, returning imported/failed counts and `remaining`.",
      input: cookbookImportChunkInput,
      output: cookbookImportOnceOut,
      invalidates: ["recipe", "cookbook"],
    }),
    /** Re-parse one stored line with the current parser and write what changed. */
    reparseLine: mutation({
      exposure: "capability",
      note: "Parser-upgrade repair; agents edit lines through nutrition.patch_line",
      description:
        "Reparse one recipe ingredient line after a parser upgrade or source correction. This changes the saved line; use recipe.patch_line for ordinary member edits.",
      command: { label: "Reparse line", confirmation: null },
      input: recipeLineReparseInput,
      output: recipeLineReparseOut,
      invalidates: ["recipe", "ingredient"],
    }),
    parseHtml: mutation({
      note: "The recipe form's paste-HTML parse; it saves nothing",
      input: parseRecipeHtmlInput,
      output: importRecipeSchema,
      invalidates: [],
    }),
    extractFromText: mutation({
      exposure: "capability",
      description:
        "Extract a structured recipe (title, yield, times, sections, hybrid-parsed ingredients, instructions, notes) from unstructured prose, Markdown, or pasted email text WITHOUT saving it.",
      input: recipeExtractFromTextInput,
      output: importRecipeSchema,
      invalidates: [],
    }),
    extractFromImage: mutation({
      exposure: "capability",
      description:
        "Extract a structured recipe from 1 to 4 recipe photos or screenshots (base64 data URLs or public HTTP(S) image URLs) WITHOUT saving it.",
      openWorld: true,
      input: recipeExtractFromImageInput,
      output: importRecipeSchema,
      invalidates: [],
    }),
    extractFromPdf: mutation({
      exposure: "capability",
      description:
        "Extract a structured recipe from a base64-encoded PDF recipe document WITHOUT saving it.",
      input: recipeExtractFromPdfInput,
      output: importRecipeSchema,
      invalidates: [],
    }),
    upsertCookbook: mutation({
      exposure: "internal",
      note: "In-browser cookbook extraction driver",
      input: upsertCookbookInput,
      output: cookbookIdOut,
      invalidates: ["cookbook"],
    }),
    getCookbookSource: query({
      input: cookbookIdInput,
      output: cookbookSourceOut,
      cache: { tags: [["cookbook", "source"]] },
    }),
    getCookbookDiff: query({
      input: cookbookDiffInput,
      output: cookbookDiffOut,
      cache: { tags: [["cookbook", "diff"]] },
    }),
    setCookbookProduct: mutation({
      exposure: "capability",
      note: "entity.update on the cookbook's product",
      description:
        "Link or unlink a Cookbook to its catalog Product so cookbook ownership, cover fallback, and quality checks resolve.",
      input: setCookbookProductInput,
      output: cookbookSummary,
      invalidates: ["cookbookProductLink"],
    }),
    deleteCookbook: mutation({
      exposure: "capability",
      note: "Removes an imported cookbook with its recipes",
      description:
        "Delete an imported Cookbook and its associated recipes. Confirm the member intends to remove the whole import before calling this destructive action.",
      destructive: true,
      input: cookbookIdInput,
      output: deleteCookbookOut,
      invalidates: ["recipeCookbook"],
    }),
    startCookbookExtractionRun: mutation({
      exposure: "internal",
      note: "In-browser cookbook extraction driver",
      input: startCookbookExtractionRunInput,
      output: startCookbookExtractionRunOut,
      invalidates: [],
    }),
    finishCookbookExtractionRun: mutation({
      exposure: "internal",
      note: "In-browser cookbook extraction driver",
      input: finishCookbookExtractionRunInput,
      output: finishCookbookExtractionRunOut,
      invalidates: [],
    }),
    reportCookbookRunProgress: mutation({
      exposure: "internal",
      note: "In-browser cookbook extraction driver",
      input: reportCookbookRunProgressInput,
      output: reportCookbookRunProgressOut,
      invalidates: [],
    }),
    cookbookDecide: mutation({
      exposure: "internal",
      note: "In-browser cookbook extraction driver",
      input: cookbookDecideInput,
      output: cookbookDecideOut,
      invalidates: [],
    }),
    cookbookExtractStructured: mutation({
      exposure: "internal",
      note: "In-browser cookbook extraction driver",
      input: cookbookExtractStructuredInput,
      output: cookbookExtractStructuredOut,
      invalidates: [],
    }),
    attachCookbookRecipePhoto: mutation({
      exposure: "internal",
      note: "In-browser cookbook extraction driver",
      input: attachCookbookRecipePhotoInput,
      output: attachCookbookRecipePhotoOut,
      invalidates: [],
    }),
  },
  { exposure: "view", mcpToolGroup: "nutrition" },
);

export const recipeAvailabilityContract = defineContract(
  "recipeAvailability",
  {
    getRecipeAvailability: query({
      exposure: "view",
      note: "Agents read cookable recipes through nutrition_read.get_makeable",
      input: recipeAvailabilityInput,
      output: recipeAvailabilityOut,
      cache: { tags: [["recipe", "availability"]] },
    }),
    getMakeable: query({
      description:
        "Recipes ranked by planning coverage. Coverage distinguishes recorded inventory from ingredients marked usually on hand; quantity and blocked-sub-recipe warnings remain visible.",
      input: makeableRecipesInput,
      output: makeableRecipesOut,
      cache: { tags: [["recipe", "makeable"]] },
    }),
  },
  { exposure: "capability", mcpToolGroup: "nutrition" },
);

const recomputeEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("progress"),
    done: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("done"),
    result: z.object({
      enqueued: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    }),
  }),
]);
export const recipeStreamsContract = defineContract("recipe", {
  recomputeAllDurable: subscription({
    input: z.undefined(),
    event: recomputeEventSchema,
  }),
  recomputeStaleDurable: subscription({
    input: z.undefined(),
    event: recomputeEventSchema,
  }),
  importCookbookStream: subscription({
    input: importCookbookStreamInput,
    event: cookbookImportEventSchema,
  }),
  reprocessCookbook: subscription({
    input: cookbookIdInput,
    event: cookbookReprocessEventSchema,
  }),
});
