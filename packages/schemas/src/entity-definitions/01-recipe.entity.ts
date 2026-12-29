import {
  booleanOptions,
  presenceOptions,
  relatedFilterTriplet,
} from "./filter-helpers";
import { fkEdge } from "./edges";
import { galleryImagesField, galleryWriteFields } from "./image-fields";
import {
  entitySelect,
  hiddenField,
  idField,
  readField,
  readOnly,
  timestampField,
} from "./field-policy";
import {
  attachedImageInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import { recipeReadSchemas } from "../recipe-fields";
import { defineEntity, defineEntityModel } from "./definition.js";
import type { DerivedStoredInput } from "./definition/primitives";
import {
  cookbookShortcode,
  ingredientShortcode,
  recipeShortcode,
} from "../identifier-fields.js";
import { imageOut } from "./field-primitives.js";
import { labelField } from "./label-field.js";
import {
  recipeSectionsInput,
  recipeSectionsOut,
  recipeSectionsUpdateInput,
} from "../recipe-fields.js";
import {
  recipeMeta,
  recipeNotes,
  recipeServings,
  recipeSourceValues,
  recipeTags,
  rawRecipeTopLevelFields,
  recipeTotals,
  recipeYieldSchema,
} from "@cubby/schemas/recipe-shared";
import { FILTER_NONE } from "../filter-sentinel-fields.js";
import { z } from "zod";
/** Recipes read ingredients both in their primary lines and in selectable options. */
const ingredientRecipePaths = [
  [
    {
      table: "RecipeSectionIngredient",
      from: "ingredientId",
      to: "recipeSectionId",
    },
    { table: "RecipeSection", from: "id", to: "recipeId" },
  ],
  [
    {
      table: "RecipeSectionIngredientOption",
      from: "ingredientId",
      to: "recipeSectionIngredientId",
    },
    { table: "RecipeSectionIngredient", from: "id", to: "recipeSectionId" },
    { table: "RecipeSection", from: "id", to: "recipeId" },
  ],
] satisfies NonNullable<DerivedStoredInput["paths"]>;

const { definition, readSchemas } = defineEntityModel(
  {
    key: "recipe",
    edges: [
      fkEdge({
        column: "Recipe.forkedFromRecipeId",
        from: "recipe",
        to: "recipe",
        toEnd: {
          role: "hierarchy",
          label: "forks",
          description:
            "A recipe that records this one as the recipe it was forked from — a lineage pointer only, enforced by the Recipe self-FK.",
        },
        order: 0,
        onDelete: {
          code: "clear-fork-pointer",
          effect: "detach",
          description:
            "A deleted recipe's forks have their forkedFromRecipeId pointer nulled out — a fork is a full independent recipe, so it survives its parent's deletion, just without the lineage pointer.",
        },
      }),
      fkEdge({
        column: "RecipeSectionIngredient.subRecipeId",
        from: "row:RecipeSectionIngredient",
        to: "recipe",
        ownership: {
          kind: "via",
          column: "RecipeSectionIngredient.recipeSectionId",
          table: "RecipeSection",
          owner: "RecipeSection.recipeId",
        },
        toEnd: {
          role: "reference",
          label: "sub-recipe lines",
          description:
            "A line in another recipe's section that uses this recipe as a sub-recipe (composition) rather than a plain ingredient.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Deleting a recipe deliberately preserves the lines that use it as a sub-recipe (`preserve-sub-recipe-pointer`) so parent recipes still resolve the tombstone for staleness detection and recompute, instead of silently losing a line.",
          },
        },
        order: 1,
        onDelete: {
          code: "preserve-sub-recipe-pointer",
          effect: "preserve",
          description:
            "Lines that use a deleted recipe as a sub-recipe are left untouched — parent recipes are recomputed and re-resolved rather than having this edge cascaded or guarded.",
        },
      }),
      fkEdge({
        column: "RecipeSectionIngredientOption.subRecipeId",
        from: "row:RecipeSectionIngredientOption",
        to: "recipe",
        ownership: {
          kind: "excluded",
          reason:
            "Option rows belong to their parent RecipeSectionIngredient line.",
        },
        toEnd: {
          role: "reference",
          label: "sub-recipe line options",
          description:
            "An alternative on another recipe's line that uses this recipe as a sub-recipe.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Meal decisions name an option by its position (`optionIndex`), so deleting a recipe keeps its option rows: removing one would shift every later option onto a different choice.",
          },
        },
        order: 2,
        onDelete: {
          code: "preserve-sub-recipe-pointer",
          effect: "preserve",
          description:
            "Options that use a deleted recipe are left untouched, so recorded meal decisions keep naming the same option.",
        },
      }),
      fkEdge({
        column: "RecipeSection.recipeId",
        from: "row:RecipeSection",
        to: "recipe",
        ownership: { kind: "column", column: "RecipeSection.recipeId" },
        toEnd: {
          role: "composition",
          label: "recipe sections",
          description:
            'A named section (e.g. "For the crust") that structures this recipe\'s ingredient list; meaningless outside the recipe it belongs to.',
        },
        order: 3,
        onDelete: {
          code: "soft-delete-owned-row",
          effect: "soft-delete",
          description:
            "A recipe's sections, and their ingredient lines, are soft-deleted along with it.",
          before: {
            module: "~/domains/recipe/server/repo/crud",
            export: "removeRecipeGrandchildren",
          },
        },
      }),
      fkEdge({
        column: "MealRecipe.recipeId",
        from: "row:MealRecipe",
        to: "recipe",
        ownership: { kind: "column", column: "MealRecipe.mealId" },
        toEnd: {
          role: "association",
          label: "meal-plan entries",
          description:
            "A join row placing this recipe on the meal calendar; the meal and the recipe each exist independently of the pairing.",
        },
        order: 4,
        onDelete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "Meal-plan associations are soft-deleted with the recipe; the meals themselves are not.",
        },
      }),
      fkEdge({
        column: "EntityAttachment.entityId",
        from: "row:EntityAttachment",
        to: "recipe",
        partitioned: true,
        toEnd: {
          role: "media",
          label: "recipe photos",
          description: "A photo attached to this recipe.",
        },
        order: 5,
        onDelete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "Image associations are soft-deleted with the recipe, and each file is\n      deleted too unless something else still references it.",
        },
      }),
      fkEdge({
        column: "RankingComparison.recipeAId",
        from: "row:RankingComparison",
        to: "recipe",
        ownership: {
          kind: "excluded",
          reason: "Append-only pairwise ranking vote, not entity ownership.",
        },
        toEnd: {
          role: "history",
          label: "ranking comparisons (A)",
          description:
            "Pairwise ranking comparisons referencing this recipe as target A.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Deleting a recipe voids active ranking comparisons referencing it while keeping the immutable vote audit log.",
          },
        },
        order: 6,
        onDelete: {
          code: "void-ranking-comparisons",
          effect: "preserve",
          description:
            "Active pairwise ranking comparisons referencing the deleted recipe are voided before deletion inside removeRecipeGrandchildren.",
        },
      }),
      fkEdge({
        column: "RankingComparison.recipeBId",
        from: "row:RankingComparison",
        to: "recipe",
        ownership: {
          kind: "excluded",
          reason: "Append-only pairwise ranking vote, not entity ownership.",
        },
        toEnd: {
          role: "history",
          label: "ranking comparisons (B)",
          description:
            "Pairwise ranking comparisons referencing this recipe as target B.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Deleting a recipe voids active ranking comparisons referencing it while keeping the immutable vote audit log.",
          },
        },
        order: 7,
        onDelete: {
          code: "void-ranking-comparisons",
          effect: "preserve",
          description:
            "Active pairwise ranking comparisons referencing the deleted recipe are voided before deletion inside removeRecipeGrandchildren.",
        },
      }),
    ],

    names: { singular: "Recipe", plural: "Recipes" },
    route: {
      listColumns: {
        module: "~/domains/recipe/ui/list-columns",
        export: "recipeListOverride",
      },
      basePath: "recipes",
      createOverride: "page",
      detail: null,
    },
    table: "Recipe",
    identifiers: { brand: "RecipeId", shortcode: "RCP-" },
    presentation: {
      searchFacts: ["totalMinutes", "servings"],
      edit: {
        sections: [
          {
            id: "identity",
            title: "Identity",
            fields: ["name"],
          },
          { id: "main" },
          {
            id: "servings",
            title: "Servings",
            fields: ["servings"],
          },
        ],
      },
      titleField: "name",
      domain: "cook",
      description: "Recipes, their sections, and composition.",
      emptyState: {
        title: "Your recipe book awaits",
        description:
          "Start a collection of recipes you love. Import one from a URL, or write it from scratch.",
        actionLabel: "Create Recipe",
      },
      sections: [
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            {
              title: "Availability",
              show: "report:recipe.availability",
              jump: "availability",
            },
            {
              title: "Estimated cost",
              show: "report:recipe.costing-coverage",
            },
            { title: "Total minutes", show: "field:totalMinutes" },
          ],
        },
        {
          // One view switcher, one scale and one set of line choices.
          kind: "custom",
          id: "workflow",
          title: "Ingredients and method",
          weight: "answer",
          workflow: true,
          draws: [
            "view:workflow",
            "relation:ingredients",
            "relation:sub-recipes",
          ],
          explains: "totals",
        },
        {
          kind: "report",
          id: "availability",
          title: "Pantry",
          report: "recipe.availability",
        },
        {
          kind: "relation",
          id: "meals",
          title: "Meals",
          relation: "meals",
          filter: { descriptor: "recipeId" },
          columns: ["date", "mealType", "mealKind", "cost"],
        },
        {
          // Follows the workflow's scale, choices and basis.
          kind: "custom",
          id: "nutrition",
          title: "Nutrition",
          weight: "reference",
          draws: ["view:nutrition"],
        },
        {
          kind: "facts",
          id: "about",
          title: "Recipe",
          fields: [
            "yield",
            "servings",
            "activeMinutes",
            "source",
            "forkedFromRecipeId",
            "defaultSubstituteIngredientId",
            "isStaple",
          ],
        },
      ],
      // `meta` displays the page of a Website recipe, which Source links.
      sameOutput: [["relation:cookbook", "field:source", "field:meta"]],
      leftOut: [
        {
          output: "report:recipe.walkthrough",
          surfaces: ["page", "inspector", "native"],
          reason:
            "The iPhone app's recipe workflow loads the AI walkthrough when a member asks for it. The web page has never offered it.",
        },
      ],
      detail: {
        activityRelations: [
          { relation: "images", dateField: "capturedAt" },
          { relation: "meals", dateField: "date" },
        ],
      },
      list: {
        rail: [{ field: "totalMinutes" }, { field: "servings" }],
        savedViews: [
          {
            id: "no-instructions",
            label: "No instructions",
            description: "Recipes with no written instructions",
            // The source exclusion is spelled as a POSITIVE list plus the `(none)`
            // sentinel, not as a negation: `sourceType` is nullable, a NULL is a
            // legacy hand-entered recipe that must stay visible, and `!= 'Book'`
            // would evaluate UNKNOWN against it and drop it. Book recipes live
            // elsewhere by design — the text isn't supposed to be here.
            filters: [
              { id: "instructions", value: "none" },
              { id: "sourceType", value: ["Website", "Other", FILTER_NONE] },
            ],
            sort: [{ id: "name", desc: false }],
            layout: {
              columnVisibility: { sourceType: true },
            },
          },
        ],
        links: [
          { label: "Graph", path: "/recipes/graph" },
          { label: "Import", path: "/recipes/import" },
        ],
      },
    },
    model: {
      fields: [
        {
          key: "name",
          column: true,
          kind: "text",
          control: { kind: "text" },
          display: { standard: "name" },
          validation: {
            read: rawRecipeTopLevelFields.name,
            create: z.string().trim().min(1, "Recipe name is required"),
            update: z
              .string()
              .trim()
              .min(1, "Recipe name is required")
              .optional(),
          },
        },
        {
          audit: false,
          key: "meta",
          column: {
            specialized: "json:meta",
            type: {
              module: "@cubby/schemas/recipe-shared",
              export: "RecipeStoredMeta",
            },
          },
          kind: "json",
          label: "Source URL",
          nullable: true,
          control: { kind: "specialized", renderer: "structured-field" },
          // The detail row is the source URL: read from the structured value, drawn as a link.
          display: {
            list: false,
            readPath: "meta.url",
            format: "external-link",
          },
          validation: {
            read: rawRecipeTopLevelFields.meta,
            create: recipeMeta.optional(),
            update: recipeMeta.optional(),
          },
        },
        {
          audit: false,
          key: "yield",
          column: {
            specialized: "json:yield",
            type: {
              module: "@cubby/schemas/recipe-shared",
              export: "RecipeYield",
            },
          },
          kind: "json",
          nullable: true,
          control: { kind: "specialized", renderer: "structured-field" },
          display: { list: false, format: "amount" },
          validation: {
            read: rawRecipeTopLevelFields.yield,
            create: recipeYieldSchema.nullable().optional(),
            update: recipeYieldSchema.nullable().optional(),
          },
        },
        {
          audit: false,
          key: "servings",
          column: true,
          kind: "number",
          nullable: true,
          control: { kind: "number" },
          display: {
            columnGroup: "Recipe",
            width: "xs",
            // The list's structured-yield branch is intentionally read-only.
            readFields: ["yield"],
            mobile: { slot: "trailing", priority: 5, interactive: true },
          },
          resolution: {
            reset: { servings: null },
            resetSource: "recipeYield",
            redundancy: "eligible",
          },
          explanation: {
            evidence: { kind: "yield" },
            ruleId: "recipe.effective-servings",
            description:
              "An explicit serving count wins; otherwise a recipe yield measured in servings supplies the count. Clearing servings resumes the live yield fallback.",
            resolver: "field",
            projections: {
              list: "servings",
              detail: "servings",
              summary: "servings",
            },
            sourceDependencies: [
              {
                path: "fields.servings.current.assignment.value",
                label: "Stored servings",
              },
              { path: "yield", label: "Recipe yield" },
            ],
          },
          validation: {
            read: rawRecipeTopLevelFields.servings,
            create: recipeServings.nullable().optional(),
            update: recipeServings.nullable().optional(),
          },
        },
        {
          audit: false,
          key: "tags",
          column: {
            nullableOverride: false,
            defaultValue: "'{}'::text[]",
            specialized: "text-array",
          },
          kind: "text-array",
          collection: { key: "value" },
          nullable: true,
          control: { kind: "specialized", renderer: "tag-list" },
          display: { columnGroup: "Recipe", detail: false },
          validation: {
            read: rawRecipeTopLevelFields.tags,
            create: recipeTags.nullable().optional(),
            update: recipeTags.nullable().optional(),
          },
        },
        {
          audit: false,
          key: "notes",
          column: true,
          kind: "text",
          nullable: true,
          description: "Optional. Supports Markdown.",
          control: { kind: "textarea" },
          // Hidden by default (`listHidden`) but toggleable via the View menu —
          // never actually shown by default before this field went through
          // `createEntityDisplayColumns`.
          display: {
            columnGroup: "Recipe",
            listHidden: true,
            detail: false,
            width: "xl",
          },
          validation: {
            read: rawRecipeTopLevelFields.notes,
            create: recipeNotes.nullable().optional(),
            update: recipeNotes.nullable().optional(),
          },
        },
        {
          output: false,
          key: "costTotal",
          kind: "number",
          nullable: true,
          // Computed from `totals.cost` at read time — no column of its own
          // in the list row, so a named renderer builds the cell.
          display: {
            columnGroup: "Per recipe",

            labelPath: "costTotalLabel",
            renderer: { list: "estimate-cost" },
          },
          provenance: { kind: "derived", sources: [{ entity: "recipe" }] },
          explanation: {
            ruleId: "recipe.cost-total",
            description:
              "Recipe cost is the stored costing result for the current recipe inputs, including its range and coverage state.",
            resolver: "recipeTotals",
            projections: {
              list: "totals.cost",
              summary: "totals.cost",
            },
            sourceDependencies: [
              { path: "storedResult.cost", label: "Published cost result" },
            ],
          },
        },
        {
          output: false,
          key: "caloriesTotal",
          kind: "number",
          nullable: true,
          // Computed from `totals.nutrition.kcal` at read time; see costTotal.
          display: {
            columnGroup: "Per recipe",

            columnLabel: "Calories",
            labelPath: "caloriesTotalLabel",
            renderer: { list: "estimate-kcal" },
          },
          provenance: { kind: "derived", sources: [{ entity: "recipe" }] },
          explanation: {
            ruleId: "recipe.calories-total",
            description:
              "Recipe calories are the stored nutrition result for the current recipe inputs, including its range and coverage state.",
            resolver: "recipeTotals",
            projections: {
              list: "totals.nutrition.kcal",
              summary: "totals.nutrition.kcal",
            },
            sourceDependencies: [
              {
                path: "storedResult.nutrition.kcal",
                label: "Published calorie result",
              },
            ],
          },
        },
        {
          output: false,
          key: "meals",
          kind: "number",
          // A live MealRecipe count in the list response, not a stored column.
          reference: { entity: "meal", multiple: true },
          display: {
            columnGroup: "Source & use",
            columnBar: true,
            width: "xs",
            format: "count",
            mobile: { slot: "meta", priority: 40 },
          },
          validation: readOnly(z.number().int()),
          explanation: {
            ruleId: "recipe.meal-count",
            description:
              "Meal count is the number of live meal-recipe links that currently include this recipe.",
            readPath: "meals",
          },
        },
        {
          audit: false,
          key: "sections",
          kind: "json",
          label: "Composition",
          control: { kind: "specialized", renderer: "structured-field" },
          // The body renders in the workflow slot.
          display: { detail: false },
          provenance: {
            kind: "relation",
            sources: [{ label: "Recipe sections" }],
          },
          explanation: {
            ruleId: "recipe.sections",
            description:
              "Recipe contents are the current live sections and ingredient lines in their recorded order.",
            readPath: "sections",
            sourceDependencies: [
              {
                path: "sections",
                label: "Recipe sections and ingredient lines",
              },
            ],
          },
          validation: {
            read: recipeSectionsOut,
            create: recipeSectionsInput,
            update: recipeSectionsUpdateInput.optional(),
          },
        },
        ...galleryWriteFields({ pickers: true }),
        idField(rawRecipeTopLevelFields.id),
        timestampField("createdAt"),
        timestampField("updatedAt"),
        {
          key: "source",
          // Object-valued (a discriminated union of book/website/other
          // sources) — not a text field. The list column always renders
          // through recipelist.tsx's override (cookbook link or external URL).
          kind: "json",
          nullable: true,
          display: {
            columnGroup: "Source & use",
            renderer: { list: "recipe-source", detail: "recipe-source" },
          },
          provenance: {
            kind: "derived",
            sources: [{ label: "Recipe source" }],
          },
          explanation: {
            ruleId: "recipe.source",
            description:
              "The source display is normalized from the recipe's cookbook, website, or free-form source record.",
            readPath: "source",
            sourceDependencies: [
              { path: "source", label: "Normalized recipe source" },
            ],
          },
          validation: readOnly(rawRecipeTopLevelFields.source),
        },
        {
          key: "totals",
          column: {
            specialized: "json:totals",
            type: {
              module: "@cubby/schemas/recipe-shared",
              export: "StoredRecipeTotals",
            },
          },
          storedKey: "totals",
          storedProjection: true,
          kind: "json",
          nullable: true,
          display: {
            list: false,
            detail: false,
          },
          explanation: {
            ruleId: "recipe.totals",
            description:
              "These cost and nutrition totals are the stored costing result exposed for the current recipe inputs.",
            resolver: "recipeTotals",
            readPath: "totals",
            sourceDependencies: [
              { path: "storedResult", label: "Published recipe totals" },
            ],
          },
          validation: readOnly(recipeTotals.nullable().optional()),
        },
        // Scalar previews require complete, single-valued, fully covered
        // estimates. Other totals retain their full estimate representation.
        readField(
          "cost",
          "number",
          z
            .number()
            .nullable()
            .default(null)
            .describe("Complete single-valued cost of the totals, in dollars"),
          {
            nullable: true,
            display: {
              detail: false,
              list: false,
              preview: true,
              format: "currency",
            },
          },
        ),
        readField(
          "calories",
          "number",
          z
            .number()
            .nullable()
            .default(null)
            .describe("Complete single-valued kilocalories of the totals"),
          {
            nullable: true,
            display: { detail: false, list: false, preview: true },
          },
        ),
        {
          key: "protein",
          label: "Protein (g)",
          kind: "number",
          nullable: true,
          display: { detail: false, list: false, preview: true },
          validation: readOnly(
            z
              .number()
              .nullable()
              .default(null)
              .describe("Known grams of protein"),
          ),
        },
        {
          key: "carbs",
          label: "Carbs (g)",
          kind: "number",
          nullable: true,
          display: { detail: false, list: false, preview: true },
          validation: readOnly(
            z
              .number()
              .nullable()
              .default(null)
              .describe("Known grams of carbohydrate"),
          ),
        },
        {
          key: "fat",
          label: "Fat (g)",
          kind: "number",
          nullable: true,
          display: { detail: false, list: false, preview: true },
          validation: readOnly(
            z.number().nullable().default(null).describe("Known grams of fat"),
          ),
        },
        galleryImagesField("recipe", "Recipe", z.array(imageOut)),
        { output: false, key: "shortcode", kind: "text" },
        { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
        {
          output: false,
          display: {},
          key: "sourceType",
          column: {
            specialized: "enum:sourceType",
            enum: { values: [...recipeSourceValues] },
          },
          kind: "enum",
          nullable: true,
          readKey: "source",
        },
        {
          output: false,
          display: {},
          // A Website recipe's page; a cookbook recipe names its Cookbook.
          key: "sourceUrl",
          column: true,
          kind: "text",
          nullable: true,
          readKey: "source",
        },
        {
          output: false,
          display: {},
          // The book a Book recipe came from when no Cookbook row exists.
          key: "sourceLabel",
          column: true,
          kind: "text",
          nullable: true,
          readKey: "source",
        },
        {
          output: false,
          audit: false,
          // Re-pointing a recipe at another cookbook (or none). Read through
          // `source`, so no read schema of its own.
          key: "cookbookId",
          column: true,
          kind: "identifier",
          nullable: true,
          reference: { entity: "cookbook" },
          control: entitySelect(),
          validation: {
            read: null,
            create: null,
            update: cookbookShortcode.nullable().optional(),
          },
        },
        {
          output: false,
          audit: false,
          // Stable recipe identifier from the cookbook's stored extraction tree
          // (`CookbookRecipe.id`), persisted so coverage and photo retries survive renames.
          key: "cookbookSourceRecipeId",
          column: true,
          kind: "text",
          nullable: true,
        },
        {
          output: false,
          audit: false,
          // Cookbook extraction revision / source SHA-256 recorded at import time.
          key: "cookbookExtractionRevision",
          column: true,
          kind: "text",
          nullable: true,
        },
        {
          key: "forkedFromRecipeId",
          column: true,
          kind: "identifier",
          nullable: true,
          reference: { entity: "recipe" },
          control: entitySelect(),
          display: { list: false },
          validation: {
            read: rawRecipeTopLevelFields.forkedFromRecipeId,
            create: recipeShortcode.nullable().optional(),
            update: recipeShortcode.nullable().optional(),
          },
        },
        // Derived, read-only: the forked-from recipe's name, joined at read time
        // (same "<ref>Id" + "<ref>Name" pairing as Task.parentTaskId/parentTaskName)
        // so the UI can render a real link label instead of a bare shortcode.
        hiddenField(
          "forkedFromRecipeName",
          "text",
          rawRecipeTopLevelFields.forkedFromRecipeName,
          { nullable: true },
        ),
        {
          key: "defaultSubstituteIngredientId",
          column: true,
          label: "Default store-bought substitute",
          kind: "identifier",
          nullable: true,
          description:
            "Store-bought ingredient used BY DEFAULT whenever another recipe references this recipe as a sub-recipe (overrides homemade in costing, nutrition, availability, and shopping lists unless a meal explicitly selects optionIndex: 0). Leave null to default to homemade; use line options for an alternate that does not override by default.",
          reference: { entity: "ingredient" },
          control: entitySelect(),
          display: { list: false },
          validation: {
            read: rawRecipeTopLevelFields.defaultSubstituteIngredientId,
            create: ingredientShortcode
              .nullable()
              .optional()
              .describe(
                "Store-bought ingredient used BY DEFAULT whenever another recipe references this recipe as a sub-recipe (overrides homemade in costing, nutrition, availability, and shopping lists unless a meal explicitly selects optionIndex: 0). Leave null to default to homemade; use line options for an alternate that does not override by default.",
              ),
            update: ingredientShortcode
              .nullable()
              .optional()
              .describe(
                "Store-bought ingredient used BY DEFAULT whenever another recipe references this recipe as a sub-recipe (overrides homemade in costing, nutrition, availability, and shopping lists unless a meal explicitly selects optionIndex: 0). Set null to default to homemade.",
              ),
          },
        },
        hiddenField(
          "defaultSubstituteIngredientName",
          "text",
          rawRecipeTopLevelFields.defaultSubstituteIngredientName,
          { nullable: true },
        ),
        {
          key: "isStaple",
          column: { defaultValue: false },
          label: "Staple",
          kind: "boolean",
          description:
            "Batch-cooked household staple (e.g. steamed rice, stock) regularly made and reused across meals.",
          control: { kind: "checkbox" },
          display: { list: false },
          validation: {
            read: rawRecipeTopLevelFields.isStaple,
            create: z.boolean().optional(),
            update: z.boolean().optional(),
          },
        },
        {
          output: false,
          key: "totalsComputedAt",
          column: true,
          kind: "timestamp",
          nullable: true,
        },
        {
          output: false,
          key: "totalsPublishedAt",
          column: true,
          kind: "timestamp",
          nullable: true,
        },
        {
          output: false,
          key: "activeMinutes",
          column: true,
          kind: "number",
          nullable: true,
          display: { list: false, readPath: "meta.times.activeMinutes" },
        },
        {
          output: false,
          key: "totalMinutes",
          column: true,
          kind: "number",
          nullable: true,
          // The cell prints the source's own time prose (recipe.meta.times.total)
          // when there is one, which doesn't always imply a present totalMinutes
          // count, so the server composes the text; sorting and the range filter
          // stay on the minute count.
          display: {
            columnGroup: "Per recipe",
            columnBar: true,
            detail: false,
            columnLabel: "Minutes",
            readPath: "meta.times.totalMinutes",
            labelPath: "totalMinutesLabel",
            width: "sm",
            mobile: { slot: "meta", priority: 25 },
          },
          explanation: {
            ruleId: "recipe.total-time",
            description:
              "The time cell shows the recipe source's time text together with its normalized total-minute value when available.",
            projections: { list: "meta.times", summary: "meta.times" },
            sourceDependencies: [
              { path: "meta.times", label: "Recipe time metadata" },
            ],
          },
        },
        // Server-composed text for the computed columns above (`display.labelPath`).
        { ...labelField("costTotalLabel", "Recipe cost total"), output: false },
        {
          ...labelField("caloriesTotalLabel", "Recipe calorie total"),
          output: false,
        },
        {
          ...labelField("totalMinutesLabel", "Recipe time metadata"),
          output: false,
        },
        // The same, for the structured detail fields (`display.detailLabelPath`).
        {
          ...labelField("compositionLabel", "Recipe sections"),
          display: { detail: false },
        },
        {
          ...labelField("totalsLabel", "Computed recipe totals"),
          display: { detail: false },
        },
      ],

      // Stored derived values that are not list fields (ADR 0021).
      stored: {
        totals: {
          compute: "recipe.totals",
          recordSource: {
            value: "totals",
            computedAt: "totalsPublishedAt",
            freshAt: "totalsComputedAt",
          },
          inputs: [
            {
              table: "EntityExternalId",
              match: { entityId: "id" },
              paths: ingredientRecipePaths.map((path) => [
                { table: "Product", from: "id", to: "ingredientId" },
                ...path,
              ]),
              where: { entityKind: "product" },
            },
            {
              table: "EntityExternalId",
              match: { entityId: "id" },
              paths: ingredientRecipePaths.map((path) => [
                { table: "Product", from: "id", to: "ingredientId" },
                {
                  table: "Ingredient",
                  from: "derivedFromIngredientId",
                  to: "id",
                },
                ...path,
              ]),
              where: { entityKind: "product" },
            },
            {
              table: "EntityExternalId",
              match: { entityId: "id" },
              path: [
                { table: "Product", from: "id", to: "ingredientId" },
                {
                  table: "Recipe",
                  from: "defaultSubstituteIngredientId",
                  to: "id",
                },
                {
                  table: "RecipeSectionIngredient",
                  from: "subRecipeId",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
              where: { entityKind: "product" },
            },
            {
              table: "EntityExternalId",
              match: { entityId: "id" },
              path: [
                { table: "Product", from: "id", to: "ingredientId" },
                {
                  table: "Recipe",
                  from: "defaultSubstituteIngredientId",
                  to: "id",
                },
                {
                  table: "RecipeSectionIngredientOption",
                  from: "subRecipeId",
                  to: "recipeSectionIngredientId",
                },
                {
                  table: "RecipeSectionIngredient",
                  from: "id",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
              where: { entityKind: "product" },
            },
            {
              table: "Ingredient",
              match: { id: "id" },
              paths: ingredientRecipePaths,
            },
            {
              table: "Ingredient",
              match: { id: "id" },
              paths: ingredientRecipePaths.map((path) => [
                {
                  table: "Ingredient",
                  from: "derivedFromIngredientId",
                  to: "id",
                },
                ...path,
              ]),
            },
            {
              table: "Ingredient",
              match: { id: "id" },
              path: [
                {
                  table: "Recipe",
                  from: "defaultSubstituteIngredientId",
                  to: "id",
                },
                {
                  table: "RecipeSectionIngredient",
                  from: "subRecipeId",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },
            {
              table: "Ingredient",
              match: { id: "id" },
              path: [
                {
                  table: "Recipe",
                  from: "defaultSubstituteIngredientId",
                  to: "id",
                },
                {
                  table: "RecipeSectionIngredientOption",
                  from: "subRecipeId",
                  to: "recipeSectionIngredientId",
                },
                {
                  table: "RecipeSectionIngredient",
                  from: "id",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },
            {
              table: "Product",
              match: { ingredientId: "id" },
              columns: [
                "name",
                "shortcode",
                "ingredientId",
                "categoryId",
                "fdc_id",
                "labelNutrition",
                "usdaUnavailable",
                "price",
                "deletedAt",
              ],
              paths: ingredientRecipePaths,
            },
            {
              table: "Product",
              match: { ingredientId: "id" },
              columns: [
                "name",
                "shortcode",
                "ingredientId",
                "categoryId",
                "fdc_id",
                "labelNutrition",
                "usdaUnavailable",
                "price",
                "deletedAt",
              ],
              paths: ingredientRecipePaths.map((path) => [
                {
                  table: "Ingredient",
                  from: "derivedFromIngredientId",
                  to: "id",
                },
                ...path,
              ]),
            },
            {
              table: "Product",
              match: { ingredientId: "id" },
              columns: [
                "name",
                "shortcode",
                "ingredientId",
                "categoryId",
                "fdc_id",
                "labelNutrition",
                "usdaUnavailable",
                "price",
                "deletedAt",
              ],
              path: [
                {
                  table: "Recipe",
                  from: "defaultSubstituteIngredientId",
                  to: "id",
                },
                {
                  table: "RecipeSectionIngredient",
                  from: "subRecipeId",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },
            {
              table: "Product",
              match: { ingredientId: "id" },
              columns: [
                "name",
                "shortcode",
                "ingredientId",
                "categoryId",
                "fdc_id",
                "labelNutrition",
                "usdaUnavailable",
                "price",
                "deletedAt",
              ],
              path: [
                {
                  table: "Recipe",
                  from: "defaultSubstituteIngredientId",
                  to: "id",
                },
                {
                  table: "RecipeSectionIngredientOption",
                  from: "subRecipeId",
                  to: "recipeSectionIngredientId",
                },
                {
                  table: "RecipeSectionIngredient",
                  from: "id",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },

            {
              table: "Recipe",
              match: { id: "id" },
              // Its own output: publishing totals must not re-mark them.
              except: ["totals", "totalsComputedAt", "totalsPublishedAt"],
            },
            // A deleted sub-recipe publishes no totals, and changing a sub-recipe's
            // defaultSubstituteIngredientId leaves its own totals unchanged while
            // changing every parent's default costing — mark parents from the source row.
            {
              table: "Recipe",
              match: { id: "id" },
              columns: ["deletedAt", "defaultSubstituteIngredientId"],
              path: [
                {
                  table: "RecipeSectionIngredient",
                  from: "subRecipeId",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },
            {
              table: "Recipe",
              match: { id: "id" },
              columns: ["deletedAt", "defaultSubstituteIngredientId"],
              path: [
                {
                  table: "RecipeSectionIngredientOption",
                  from: "subRecipeId",
                  to: "recipeSectionIngredientId",
                },
                {
                  table: "RecipeSectionIngredient",
                  from: "id",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },
            { table: "RecipeSection", match: { recipeId: "id" } },
            {
              table: "RecipeSectionIngredient",
              match: { recipeSectionId: "id" },
              path: [{ table: "RecipeSection", from: "id", to: "recipeId" }],
            },
            {
              table: "RecipeSectionIngredientOption",
              match: { recipeSectionIngredientId: "id" },
              path: [
                {
                  table: "RecipeSectionIngredient",
                  from: "id",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },
            {
              table: "ProductUnitMapping",
              match: { productId: "id" },
              paths: ingredientRecipePaths.map((path) => [
                { table: "Product", from: "id", to: "ingredientId" },
                ...path,
              ]),
            },
            {
              table: "ProductUnitMapping",
              match: { productId: "id" },
              paths: ingredientRecipePaths.map((path) => [
                { table: "Product", from: "id", to: "ingredientId" },
                {
                  table: "Ingredient",
                  from: "derivedFromIngredientId",
                  to: "id",
                },
                ...path,
              ]),
            },
            {
              table: "ProductUnitMapping",
              match: { productId: "id" },
              path: [
                { table: "Product", from: "id", to: "ingredientId" },
                {
                  table: "Recipe",
                  from: "defaultSubstituteIngredientId",
                  to: "id",
                },
                {
                  table: "RecipeSectionIngredient",
                  from: "subRecipeId",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },
            {
              table: "ProductUnitMapping",
              match: { productId: "id" },
              path: [
                { table: "Product", from: "id", to: "ingredientId" },
                {
                  table: "Recipe",
                  from: "defaultSubstituteIngredientId",
                  to: "id",
                },
                {
                  table: "RecipeSectionIngredientOption",
                  from: "subRecipeId",
                  to: "recipeSectionIngredientId",
                },
                {
                  table: "RecipeSectionIngredient",
                  from: "id",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },
          ],
          dependsOn: [
            ...ingredientRecipePaths.map((path) => ({
              entity: "product",
              key: "price",
              path: [
                { table: "Product", from: "id", to: "ingredientId" },
                ...path,
              ],
            })),
            ...ingredientRecipePaths.map((path) => ({
              entity: "product",
              key: "price",
              path: [
                { table: "Product", from: "id", to: "ingredientId" },
                {
                  table: "Ingredient",
                  from: "derivedFromIngredientId",
                  to: "id",
                },
                ...path,
              ],
            })),
            {
              entity: "product",
              key: "price",
              path: [
                { table: "Product", from: "id", to: "ingredientId" },
                {
                  table: "Recipe",
                  from: "defaultSubstituteIngredientId",
                  to: "id",
                },
                {
                  table: "RecipeSectionIngredient",
                  from: "subRecipeId",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },
            {
              entity: "product",
              key: "price",
              path: [
                { table: "Product", from: "id", to: "ingredientId" },
                {
                  table: "Recipe",
                  from: "defaultSubstituteIngredientId",
                  to: "id",
                },
                {
                  table: "RecipeSectionIngredientOption",
                  from: "subRecipeId",
                  to: "recipeSectionIngredientId",
                },
                {
                  table: "RecipeSectionIngredient",
                  from: "id",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },
            {
              entity: "recipe",
              key: "totals",
              path: [
                {
                  table: "RecipeSectionIngredient",
                  from: "subRecipeId",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },
            {
              entity: "recipe",
              key: "totals",
              path: [
                {
                  table: "RecipeSectionIngredientOption",
                  from: "subRecipeId",
                  to: "recipeSectionIngredientId",
                },
                {
                  table: "RecipeSectionIngredient",
                  from: "id",
                  to: "recipeSectionId",
                },
                { table: "RecipeSection", from: "id", to: "recipeId" },
              ],
            },
          ],
        },
      },
      derived: {
        cookbook: { via: "cookbook" },
        // Totals order only once computed; until then they read as absent.
        costTotal: { type: "number" },
        caloriesTotal: { type: "number" },
        // Source kind, then its URL, then its label.
        source: { type: "text" },
        // Stored servings, else a yield measured in servings.
        servings: { type: "number" },
        // The first tag.
        tags: { type: "text" },
        // Planned on a live meal.
        meals: { type: "boolean" },
        // A displayable image (PDFs don't count).
        image: { type: "boolean" },
        // A live section with written instructions.
        instructions: { type: "boolean" },
        // Used as an ingredient line of another live recipe.
        subRecipe: { type: "boolean" },
      },
      sort: {
        fields: [
          "createdAt",
          "updatedAt",
          "name",
          "cookbook",
          "costTotal",
          "caloriesTotal",
          "source",
          "servings",
          "tags",
          "totalMinutes",
        ],
      },
      grouping: ["cookbook", "tags"],
      intents: {
        fields: {
          capture: ["name"],
          full: [
            "name",
            "cookbookId",
            "tags",
            "notes",
            "isStaple",
            "sections",
            "forkedFromRecipeId",
            "defaultSubstituteIngredientId",
          ],
          identity: ["name", "cookbookId", "tags"],
        },
        create: ["capture", "full"],
        update: ["full", "identity"],
      },
    },
    fields: {
      embedded: [
        {
          path: ["images"],
          entity: "image",
          projections: ["output", "detail", "mcpOutput", "mcpDetail"],
        },
        {
          path: ["sections", "ingredients", "recipe"],
          entity: "recipe",
          projections: ["output", "detail", "mcpOutput", "mcpDetail"],
        },
      ],

      output: {
        module: "@cubby/schemas/recipe-raw-read",
        export: "rawRecipeOutput",
      },

      mcpOutput: {
        module: "@cubby/schemas/recipe-raw-read",
        export: "rawRecipeMcpOutput",
      },
    },
    storage: {
      indexes: [
        // Non-cookbook recipes keep a globally-unique name. Cookbook (Book)
        // recipes are excluded — they're keyed by (cookbook, name) — so the
        // same title can appear across a cookbook and a web recipe. `IS DISTINCT FROM`
        // (not NOT IN) keeps NULL-sourceType legacy rows inside the index.
        {
          on: ["name"],
          unique: true,
          where: "{deletedAt} IS NULL AND {sourceType} IS DISTINCT FROM 'Book'",
        },
        // A cookbook recipe's identity is (cookbook, title): unique per book, but
        // the same title may recur across books.
        {
          on: ["cookbookId", "name"],
          unique: true,
          where: "{cookbookId} IS NOT NULL AND {deletedAt} IS NULL",
        },
        {
          name: "Recipe_cookbookId_sourceRecipeId_idx",
          on: ["cookbookId", "cookbookSourceRecipeId"],
          where:
            "{cookbookId} IS NOT NULL AND {cookbookSourceRecipeId} IS NOT NULL AND {deletedAt} IS NULL",
        },
        { on: ["sourceType"] },
        {
          name: "Recipe_created_at_desc_idx",
          on: [{ column: "createdAt", desc: true }],
        },
        {
          name: "Recipe_name_active_idx",
          on: ["name"],
          where: "{deletedAt} IS NULL",
        },
        {
          name: "Recipe_totals_stale_idx",
          on: ["totalsComputedAt"],
          where: "{totalsComputedAt} IS NULL",
        },
      ],
      checks: [
        {
          column: "sourceType",
          values: [...recipeSourceValues],
          nullClause: true,
          bare: true,
        },
      ],
      relations: {
        sections: { many: "recipeSection" },
        forkedFrom: {
          field: "forkedFromRecipeId",
          relationName: "RecipeForkedFrom",
        },
        forks: { many: "recipe", relationName: "RecipeForkedFrom" },
        defaultSubstituteIngredient: {
          field: "defaultSubstituteIngredientId",
          relationName: "RecipeDefaultSubstitute",
        },
        images: { many: "entityAttachment" },
        mealRecipes: { many: "mealRecipe" },
      },
    },
    filters: {
      audit: true,
      schema: { module: "@cubby/schemas/recipe", export: "recipeFilterFields" },
      descriptors: [
        {
          columnId: "forkedFromRecipeId",
          kind: "idMulti",
          deriveSchema: true,
          brandRef: { entity: "recipe" },
          placeholder: "Filter by forked-from recipe...",
        },
        {
          columnId: "isStaple",
          field: "isStaple",
          kind: "boolean",
          deriveSchema: true,
          placeholder: "Filter staple recipes...",
          schemaDescription: "Filter by batch-cooked staple recipes",
          options: booleanOptions("Staple", "Not staple"),
        },
        {
          columnId: "name",
          field: "nameFilter",
          kind: "text",
          placeholder: "Filter by recipe name...",
          deriveSchema: true,
          anyOf: ["name", "notes"],
        },
        {
          columnId: "tags",
          field: "tagFilters",
          kind: "multiselect",
          placeholder: "Filter by tag...",
          optionsKey: "tags",
          deriveSchema: true,
          stored: { array: true },
        },
        {
          columnId: "source",
          field: "cookbookId",
          kind: "idMulti",
          placeholder: "Filter by cookbook...",
          brandRef: { entity: "cookbook" },
          deriveSchema: true,
          stored: { columns: ["cookbookId"] },
        },
        {
          // "What can I make?" drops sub-recipes: a component, not a meal.
          columnId: "subRecipe",
          kind: "boolean",
          placeholder: "Filter sub-recipes...",
          deriveSchema: true,
        },
        {
          columnId: "meals",
          field: "mealPresenceFilter",
          kind: "presence",
          placeholder: "Filter meals...",
          options: presenceOptions("Has meals"),
        },
        {
          columnId: "image",
          field: "imagePresenceFilter",
          kind: "presence",
          placeholder: "Filter images...",
          options: presenceOptions("Has image"),
        },
        {
          columnId: "instructions",
          field: "instructionsPresenceFilter",
          kind: "presence",
          placeholder: "Filter instructions...",
          options: presenceOptions("Has instructions"),
        },
        {
          columnId: "sourceType",
          field: "sourceTypeFilter",
          kind: "multiselect",
          placeholder: "Filter by source...",
          options: [
            { value: "Book", label: "Book" },
            { value: "Website", label: "Website" },
            { value: "Other", label: "Other" },
          ],
          deriveSchema: true,
        },
        {
          columnId: "costTotal",
          kind: "range",
          // The hand-written request schema rejects negative bounds.
          range: { kind: "number", nonnegative: true },
          derived: true,
          placeholder: "Filter recipe cost...",
          options: [
            {
              value: "under10",
              label: "Under $10",
              expand: { costTotalMax: 10 },
            },
            {
              value: "10to25",
              label: "$10–$25",
              expand: { costTotalMin: 10, costTotalMax: 25 },
            },
            {
              value: "25plus",
              label: "$25 and up",
              expand: { costTotalMin: 25 },
            },
          ],
        },
        {
          columnId: "caloriesTotal",
          kind: "range",
          // The hand-written request schema rejects negative bounds.
          range: { kind: "number", nonnegative: true },
          derived: true,
          placeholder: "Filter calories...",
          options: [
            {
              value: "under500",
              label: "Under 500 cal",
              expand: { caloriesTotalMax: 500 },
            },
            {
              value: "500to1000",
              label: "500–1,000 cal",
              expand: { caloriesTotalMin: 500, caloriesTotalMax: 1000 },
            },
            {
              value: "1000plus",
              label: "1,000+ cal",
              expand: { caloriesTotalMin: 1000 },
            },
          ],
        },
        {
          columnId: "totalMinutes",
          kind: "range",
          placeholder: "Filter total time...",
          deriveSchema: true,
          stored: true,
          options: [
            {
              value: "under30",
              label: "Under 30 min",
              expand: { totalMinutesMax: 30 },
            },
            {
              value: "30to60",
              label: "30–60 min",
              expand: { totalMinutesMin: 30, totalMinutesMax: 60 },
            },
            {
              value: "60plus",
              label: "Over an hour",
              expand: { totalMinutesMin: 60 },
            },
          ],
        },
        {
          columnId: "related:recipe.ingredients",
          field: "ingredientId",
          urlKey: "related-ingredient",
          kind: "idMulti",
          placeholder: "Filter by ingredient...",
          optionSource: { kind: "relation", relationKey: "recipe.ingredients" },
          brandRef: { entity: "ingredient" },
          nullable: { field: "ingredientPresenceFilter", label: "ingredient" },
        },
        ...relatedFilterTriplet({
          columnId: "related:recipe.meals",
          field: "mealSearch",
          urlKey: "related-meal",
          entity: "meal",
          label: "related meals",
          idColumnId: "mealId",
          presenceColumnId: "mealPresenceFilter",
        }),
      ],
    },

    search: {
      mode: "semantic",
      inputs: [
        ...imageDescriptionInputs("recipe"),

        {
          table: "RecipeSection",
          match: { recipeId: "id" },
          columns: ["deletedAt", "instructions"],
        },
        {
          table: "RecipeSectionIngredient",
          match: { recipeSectionId: "id" },
          path: [{ table: "RecipeSection", from: "id", to: "recipeId" }],
        },
        {
          table: "Ingredient",
          match: { id: "id" },
          columns: ["name", "deletedAt"],
          path: [
            {
              table: "RecipeSectionIngredient",
              from: "ingredientId",
              to: "recipeSectionId",
            },
            { table: "RecipeSection", from: "id", to: "recipeId" },
          ],
        },
        {
          table: "Recipe",
          match: { id: "id" },
          columns: ["name", "deletedAt"],
          path: [
            {
              table: "RecipeSectionIngredient",
              from: "subRecipeId",
              to: "recipeSectionId",
            },
            { table: "RecipeSection", from: "id", to: "recipeId" },
          ],
        },
      ],
    },
    capabilities: {
      images: {
        storage: "gallery",
        displaySources: [
          {
            relationPath: ["meals"],
            sourceClass: "subject-evidence",
            ordering: "newest",
            orderByField: "date",
            galleryEligible: true,
          },
        ],
        ingress: [
          { kind: "self", routeId: "recipe-self", choice: "primary" },
          {
            kind: "existingRelated",
            routeId: "recipe-meal",
            relationPath: ["meals"],
            choice: "alternate",
          },
          {
            kind: "createRelated",
            routeId: "recipe-new-meal",
            relationPath: ["meals"],
            choice: "alternate",
            bindings: [
              { field: "date", from: "capture-date" },
              {
                field: "recipes",
                from: "relation-items",
                item: { field: "recipeId", from: "source-id" },
              },
            ],
          },
          { kind: "createSelf", routeId: "recipe-new", enabled: true },
        ],
        routing: {
          category: "food",
          candidateFields: ["name"],
          temporalFields: [],
          lifecycleFilters: [],
          signals: { ocrFields: ["name"], classifierLabels: ["food"] },
          visualEvidence: [
            {
              relationPath: ["meals"],
              priority: 1,
              ordering: "newest",
            },
          ],
          abstention: { minimumScore: 0.74, minimumMargin: 0.14 },
        },
      },
      delete: { mode: "soft", bulk: true },
      merge: false,
      dataQuality: {
        // Rows the stored evaluator reads beyond its own row (ADR 0021).
        inputs: [
          {
            table: "MealRecipe",
            match: { recipeId: "id" },
            columns: ["deletedAt", "mealId"],
            path: [{ table: "Recipe", from: "id", to: "id" }],
          },
          {
            table: "Meal",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [
              { table: "MealRecipe", from: "mealId", to: "recipeId" },
              { table: "Recipe", from: "id", to: "id" },
            ],
          },
          ...attachedImageInputs([
            { table: "Meal", from: "id", to: "id" },
            { table: "MealRecipe", from: "mealId", to: "recipeId" },
            { table: "Recipe", from: "id", to: "id" },
          ]),
          {
            table: "RecipeSection",
            match: { recipeId: "id" },
            columns: ["deletedAt", "instructions"],
          },
          {
            table: "RecipeSectionIngredient",
            match: { recipeSectionId: "id" },
            path: [{ table: "RecipeSection", from: "id", to: "recipeId" }],
          },
          {
            table: "Ingredient",
            match: { id: "id" },
            columns: ["name", "deletedAt"],
            path: [
              {
                table: "RecipeSectionIngredient",
                from: "ingredientId",
                to: "recipeSectionId",
              },
              { table: "RecipeSection", from: "id", to: "recipeId" },
            ],
          },
          {
            table: "Recipe",
            match: { id: "id" },
            columns: ["name", "deletedAt"],
            path: [
              {
                table: "RecipeSectionIngredient",
                from: "subRecipeId",
                to: "recipeSectionId",
              },
              { table: "RecipeSection", from: "id", to: "recipeId" },
            ],
          },
          { table: "RecipeSection", match: { recipeId: "id" } },
        ],
        checks: [
          {
            id: "recipe_ingredients",
            satisfiedLabel: "Ingredients recorded",
            placement: { section: "workflow" },
            facet: "content",
            label: "Ingredients",
            message: "No ingredient line names a live ingredient.",
          },
          {
            id: "recipe_instructions",
            satisfiedLabel: "Instructions recorded",
            placement: { section: "workflow" },
            facet: "content",
            label: "Instructions",
            message: "No written instructions are recorded.",
          },
          {
            id: "recipe_source",
            satisfiedLabel: "Source recorded",
            placement: { field: "source" },
            facet: "provenance",
            label: "Source",
            message: "No recipe source is recorded.",
          },
          {
            id: "recipe_servings",
            satisfiedLabel: "Servings recorded",
            placement: { field: "servings" },
            facet: "content",
            tier: "polish",
            label: "Servings",
            message: "No serving count or serving yield is recorded.",
          },
          {
            id: "recipe_cost_complete",
            satisfiedLabel: "Ingredient costs complete",
            placement: { section: "workflow" },
            facet: "content",
            tier: "polish",
            label: "Cost coverage",
            message:
              "Some ingredient lines are missing price or unit conversion data for costing.",
          },
        ],
      },
    },
    extensions: {
      relatednessSignals: [
        { kind: "semantic", label: "Similar meaning", weight: 1, limit: 8 },
        {
          kind: "scalarOverlap",
          label: "Shared tag",
          field: "tags",
          popularityCap: 24,
          scoring: "displayOnly",
        },
      ],
      ports: {
        reports: true,
        repository: "~/domains/recipe/server/repo/repository",
      },
    },
  },
  recipeReadSchemas,
);

export default defineEntity(
  definition,
  (r) => [
    r.field("forkedFromRecipeId").named("forkedFrom", "Forked from", {
      inverseOmit:
        "The recipe page is custom; its detail read lists a recipe's forks as `variants`.",
    }),
    r
      .field("defaultSubstituteIngredientId")
      .named("defaultSubstituteIngredient", "Default substitute", {
        inverseOmit:
          "Recipes that default to a store-bought substitute are configured on each sub-recipe.",
      }),
    r.images(),
    r
      .path("ingredient", "many", [
        { edge: "RecipeSection.recipeId", direction: "incoming" },
        {
          edge: "RecipeSectionIngredient.recipeSectionId",
          direction: "incoming",
        },
        {
          edge: "RecipeSectionIngredient.ingredientId",
          direction: "outgoing",
        },
      ])
      .named("ingredients", "Ingredients", {
        view: { columnGroup: "Recipe" },
      }),
    r
      .path("recipe", "many", [
        { edge: "RecipeSection.recipeId", direction: "incoming" },
        {
          edge: "RecipeSectionIngredient.recipeSectionId",
          direction: "incoming",
        },
        {
          edge: "RecipeSectionIngredient.subRecipeId",
          direction: "outgoing",
        },
      ])
      .named("sub-recipes", "Sub-recipes"),
    r
      .path("meal", "many", [
        { edge: "MealRecipe.recipeId", direction: "incoming" },
        { edge: "MealRecipe.mealId", direction: "outgoing" },
      ])
      .named("meals", "Meals", {
        view: {
          columnGroup: "Source & use",
          order: "newest",
          inverseKey: "meal.recipes",
        },
        sources: [
          r
            .path("meal", "many", [
              { edge: "MealRecipe.recipeId", direction: "incoming" },
              {
                edge: "MealRecipePortion.mealRecipeId",
                direction: "incoming",
              },
              { edge: "MealRecipePortion.mealId", direction: "outgoing" },
            ])
            .source("served-portions", "Served portions"),
        ],
      }),
  ],
  readSchemas,
);

export { readSchemas };
