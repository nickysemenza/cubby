import {
  booleanOptions,
  presenceOptions,
  relatedFilterTriplet,
} from "./filter-helpers";
import { fkEdge } from "./edges";
import { borrowedImagesField } from "./image-fields";
import { aliasList, idField, readOnly, timestampField } from "./field-policy";
import {
  attachedImageInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import { ingredientReadSchemas } from "../ingredient-read-fields";
import { defineEntity, defineEntityModel } from "./definition.js";
import { ingredientShortcode, productShortcode } from "../identifier-fields.js";
import { ingredientApplicabilityKey } from "../codec.js";
import { z } from "zod";

export const { definition, readSchemas } = defineEntityModel(
  {
    key: "ingredient",
    edges: [
      fkEdge({
        column: "Product.ingredientId",
        from: "product",
        to: "ingredient",
        toEnd: {
          role: "reference",
          label: "products",
          description:
            "A purchasable product mapped to this ingredient — the one hop nutrition and costing resolve through (ingredient → product → fdc_id), never a direct link.",
        },
        order: 0,
        onDelete: {
          code: "block-live-product",
          effect: "block",
          description:
            "An ingredient linked to a product can't be deleted — unlink or delete the product first.",
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "A merged ingredient's linked products are re-pointed onto the surviving ingredient.",
        },
      }),
      fkEdge({
        column: "Plant.ingredientId",
        from: "plant",
        to: "ingredient",
        toEnd: {
          role: "reference",
          label: "plants",
          description:
            "A plant can name the cooking ingredient its harvest usually becomes; informational only.",
        },
        order: 1,
        onDelete: {
          code: "clearFk",
          effect: "detach",
          description:
            "A plant's ingredient link is informational; deleting the ingredient clears it.",
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "Plants linked to a merged ingredient move to the survivor.",
        },
      }),
      fkEdge({
        column: "MealFoodEntry.ingredientId",
        from: "row:MealFoodEntry",
        to: "ingredient",
        ownership: { kind: "column", column: "MealFoodEntry.mealId" },
        toEnd: {
          role: "usage",
          label: "meal food entries",
          description:
            "A recorded ingredient quantity assigned to an eater at a meal, retaining the ingredient as its authored source.",
        },
        order: 2,
        onDelete: {
          code: "block-live-meal-food-entry",
          effect: "block",
          description:
            "An ingredient recorded in a live meal food entry cannot be deleted.",
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "Meal food entries retain their entered amounts while moving to the surviving ingredient.",
        },
      }),
      fkEdge({
        column: "RecipeSectionIngredient.ingredientId",
        from: "row:RecipeSectionIngredient",
        to: "ingredient",
        ownership: {
          kind: "via",
          column: "RecipeSectionIngredient.recipeSectionId",
          table: "RecipeSection",
          owner: "RecipeSection.recipeId",
        },
        toEnd: {
          role: "usage",
          label: "recipe ingredient lines",
          description:
            "A line in a recipe section that calls for this ingredient with its own amount, unit, and note — a recipe reference, never an inventory decrement (nothing consumes stock as a side effect).",
        },
        order: 3,
        onDelete: {
          code: "block-live-recipe-usage",
          effect: "block",
          description:
            "An ingredient still used in a live recipe can't be deleted — remove it from every recipe first.",
          handler: {
            module: "~/server/domains/ingredient/repo/deletion",
            export: "refuseLiveRecipeUsage",
          },
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "A merged ingredient's recipe lines are re-pointed onto the surviving ingredient.",
        },
      }),
      fkEdge({
        column: "Recipe.defaultSubstituteIngredientId",
        from: "recipe",
        to: "ingredient",
        toEnd: {
          role: "reference",
          label: "default substitute for recipes",
          description:
            "A sub-recipe that defaults to using this store-bought ingredient instead of expanding its own ingredients.",
        },
        order: 4,
        onDelete: {
          code: "clearFk",
          effect: "detach",
          description:
            "Deleting an ingredient clears any recipe's defaultSubstituteIngredientId pointing to it.",
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "Recipes whose default substitute was a merged ingredient move to the surviving ingredient.",
        },
      }),
      fkEdge({
        column: "RecipeSectionIngredientOption.ingredientId",
        from: "row:RecipeSectionIngredientOption",
        to: "ingredient",
        ownership: {
          kind: "excluded",
          reason:
            "Option rows belong to their parent RecipeSectionIngredient line.",
        },
        toEnd: {
          role: "usage",
          label: "recipe line options",
          description:
            "An alternative ingredient or sub-recipe option attached to a recipe section line.",
        },
        order: 5,
        onDelete: {
          code: "hard-delete-option",
          effect: "hard-delete",
          description:
            "Deleting an ingredient removes option rows that point to it so parent lines stay clean.",
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "Option rows pointing to a merged ingredient move to the surviving ingredient, deduplicating collisions.",
        },
      }),
    ],

    names: { singular: "Ingredient", plural: "Ingredients" },
    route: {
      listColumns: {
        module: "~/features/ingredient/list-columns",
        export: "ingredientListOverride",
      },
      listReadProjection: {
        module: "~/features/ingredient/list-read",
        export: "ingredientListReadProjection",
      },
      basePath: "ingredients",
    },
    table: "Ingredient",
    identifiers: { brand: "IngredientId", shortcode: "ING-" },
    presentation: {
      searchFacts: ["usuallyOnHand"],
      titleField: "name",
      domain: "cook",
      description: "Canonical cooking ingredients and aliases.",
      emptyState: {
        title: "Your pantry list is empty",
        description:
          "Build a list of ingredients to connect your recipes with what's in stock.",
        actionLabel: "Add Ingredient",
      },
      icons: { phosphor: "Carrot", sfSymbol: "leaf", emoji: "🥕" },
      detail: {
        quickFields: ["usuallyOnHand"],
        summary: [
          {
            kind: "records",
            id: "products",
            title: "Products",
            viewKey: "relation:products",
          },
          {
            kind: "records",
            id: "stocked-locations",
            title: "Stocked locations",
            viewKey: "locations",
          },
          {
            kind: "records",
            id: "recipe-uses",
            title: "Recipe uses",
            viewKey: "relation:recipes",
          },
          {
            kind: "fields",
            id: "nutrition-source",
            title: "Nutrition source",
            fields: ["nutritionSourceProductId"],
          },
          {
            kind: "report",
            id: "bought-from",
            title: "Bought from",
            slot: "ingredient.sellers",
          },
          {
            kind: "records",
            id: "meals",
            title: "Meals",
            viewKey: "relation:meals",
          },
        ],

        activityRelations: [{ relation: "meals", dateField: "date" }],
        omitRelations: {
          eaters:
            "Who ate it is per-portion meal data; the Meals table on this page shows each meal and its eaters.",
        },
        sections: [
          {
            kind: "fields",
            id: "overview",
            title: "Record",
            fields: ["name", "aliases", "usuallyOnHand"],
          },
          {
            kind: "fields",
            id: "coverage",
            title: "Coverage and summaries",
            fields: ["nutritionSourceProductId", "createdAt", "updatedAt"],
          },
          { kind: "slot", id: "recipe-usages", title: "Recipe lines" },
          { kind: "slot", id: "nutrition-product", title: "Nutrition" },
        ],
      },
      list: {
        // A recipe's own ingredient rows (a recipe used as an ingredient) are
        // never listed or counted.
        scope: ["recipeId"],
        savedViews: [
          {
            id: "needs-a-product",
            label: "Needs a product",
            description:
              "Used by one of your own recipes, with nothing to cost it",
            // `ingredient_product`'s own `expected` is "not a sub-recipe, used by
            // one of the household's own recipes" (checks/ingredient.ts) — the
            // cookbook import supplies the overwhelming majority of ingredient
            // usages on this database, and counting them turns ~24 actionable rows
            // into ~1000. A cookbook recipe you can't cost is not a gap in your own
            // data.
            filters: [{ id: "dataGaps", value: ["ingredient_product"] }],
            layout: {
              columnVisibility: { ownRecipes: true },
            },
          },
          {
            id: "unused-with-product",
            label: "Unused (has product)",
            description: "Used in no recipe, but still linked to a product",
            // `appearsInRecipes: none` already excludes recipe-as-ingredient pointer
            // rows — `ingredientList` applies `isNull(ingredient.recipeId)`
            // unconditionally — so a hit really is an ingredient no live recipe
            // references, which is what the detector's own NOT EXISTS meant.
            filters: [
              { id: "appearsInRecipes", value: "none" },
              { id: "product", value: "has" },
            ],
          },
          {
            id: "unused-no-product",
            label: "Unused",
            description: "Used in no recipe and linked to no product",
            filters: [
              { id: "appearsInRecipes", value: "none" },
              { id: "product", value: "none" },
            ],
          },
        ],
      },
    },
    model: {
      fields: [
        {
          output: false,
          key: "nutritionSourceProductId",
          label: "Nutrition source Product",
          kind: "identifier",
          readKey: null,
          nullable: true,
          reference: { entity: "product" },
          display: {
            readPath: "nutritionProduct.productId",
            detailLabelPath: "nutritionProduct.name",
          },
          validation: readOnly(productShortcode.nullable()),
        },
        {
          key: "name",
          kind: "text",
          control: { kind: "text" },
          display: { width: "lg" },
          validation: {
            read: z
              .string()
              .describe("Ingredient name")
              .meta({ mock: "food.ingredient" }),
            create: z
              .string()
              .trim()
              .min(1, "Ingredient name is required")
              .describe("Ingredient name")
              .meta({ mock: "food.ingredient" }),
            update: z
              .string()
              .trim()
              .min(1, "Ingredient name is required")
              .describe("New name")
              .meta({ mock: "food.ingredient" })
              .optional(),
          },
        },
        {
          key: "aliases",
          kind: "text-array",
          collection: { key: "value" },
          control: { kind: "specialized", renderer: "tag-list" },
          display: {
            columnGroup: "Ingredient",
            width: "md",
            mobile: { slot: "subtitle", priority: 20 },
          },
          validation: {
            read: z
              .array(z.string())
              .describe("Alternate names for this ingredient"),
            create: aliasList
              .describe("Alternate names for this ingredient")
              .default([]),
            update: aliasList
              .optional()
              .describe("New aliases (replaces existing list)"),
          },
        },
        {
          display: { detail: false, list: false },
          key: "naKinds",
          label: "Not applicable",
          description:
            "Measurement kinds or nutrient keys intentionally excluded from enrichment. Nutrient opt-outs remain unavailable rather than zero.",
          kind: "text-array",
          collection: { key: "value" },
          control: { kind: "specialized", renderer: "tag-list" },
          validation: {
            read: z.array(ingredientApplicabilityKey),
            create: z.array(ingredientApplicabilityKey).optional().default([]),
            update: z.array(ingredientApplicabilityKey).optional(),
          },
        },
        {
          key: "usuallyOnHand",
          kind: "boolean",
          description:
            "Assume I have enough for recipe planning. Recorded inventory stays separate.",
          control: { kind: "checkbox" },
          display: {
            columnGroup: "Ingredient",
            columnLabel: "On hand",
            mobile: { slot: "meta", priority: 25 },
          },
          validation: {
            read: z.boolean(),
            create: z.boolean().optional().default(false),
            update: z.boolean().optional(),
          },
        },
        idField(ingredientShortcode),
        timestampField("createdAt"),
        timestampField("updatedAt"),
        borrowedImagesField([{ entity: "product", relation: "products" }]),
        { output: false, key: "shortcode", kind: "text" },
        { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
        {
          output: false,
          display: { detail: false },
          key: "recipeId",
          kind: "identifier",
          nullable: true,
          reference: { entity: "recipe" },
        },
      ],
      storage: [
        {
          key: "id",
          specialized: "primary-key:IngredientId",
        },
        { key: "shortcode", specialized: "shortcode" },
        "name",
        {
          key: "aliases",
          defaultValue: "'{}'::text[]",
          specialized: "text-array",
        },
        {
          key: "naKinds",
          defaultValue: "'{}'::text[]",
          specialized: "text-array",
          type: {
            module: "@cubby/schemas/codec",
            export: "IngredientApplicabilityKey",
            array: true,
          },
        },
        { key: "usuallyOnHand", defaultValue: false },
        { key: "createdAt" },
        { key: "updatedAt", specialized: "updated-at" },
        "deletedAt",
        "recipeId",
      ],

      derived: {
        appearsInRecipes: { type: "number" },
        // The number of live Products mapped to the ingredient.
        product: { type: "number" },
        // A live Product is mapped to the ingredient.
        hasProduct: { type: "boolean" },
        // Used by a live recipe.
        inRecipes: { type: "boolean" },
        // Used by a live recipe of your own (not a cookbook import).
        ownRecipes: { type: "boolean" },
        // Used by a live recipe with no live Product whose conversion coverage
        // is complete.
        mappingGap: { type: "boolean" },
      },
      sort: {
        fields: [
          "createdAt",
          "updatedAt",
          "name",
          "appearsInRecipes",
          "product",
        ],
      },
      intents: {
        fields: {
          capture: ["name", "aliases", "usuallyOnHand"],
          full: ["name", "aliases", "naKinds", "usuallyOnHand"],
          identity: ["name", "aliases"],
        },
        create: ["capture", "full"],
        update: ["full", "identity"],
      },
    },
    fields: {
      embedded: [
        {
          path: ["productSummaries"],
          entity: "product",
          projections: ["list", "mcpList"],
        },
        {
          path: ["product"],
          entity: "product",
          projections: ["list", "detail", "mcpList", "mcpDetail"],
        },
        {
          path: ["recipe"],
          entity: "recipe",
          projections: ["detail", "mcpDetail"],
        },
      ],

      mcpList: {
        module: "@cubby/schemas/ingredient-raw-read",
        export: "rawIngredientMcpList",
      },
      mcpDetail: {
        module: "@cubby/schemas/ingredient-raw-read",
        export: "rawIngredientMcpDetail",
      },
    },
    storage: {
      indexes: [
        // Case-insensitive uniqueness must match the lower(name) matcher to
        // prevent concurrent duplicate ingredients.
        {
          name: "Ingredient_name_key",
          on: [{ sql: "lower({name})" }],
          unique: true,
          where: "{deletedAt} IS NULL AND {recipeId} IS NULL",
        },
        { on: ["recipeId"], unique: true, where: "{deletedAt} IS NULL" },
        { on: ["createdAt"] },
        { trigram: "name" },
        {
          name: "Ingredient_name_active_idx",
          on: ["name"],
          where: "{deletedAt} IS NULL",
        },
      ],
      relations: {
        recipe: "recipeId",
        recipeSectionIngredient: { many: "recipeSectionIngredient" },
        recipeSectionIngredientOptions: {
          many: "recipeSectionIngredientOption",
        },
        defaultSubstituteForRecipes: {
          many: "recipe",
          relationName: "RecipeDefaultSubstitute",
        },
        product: { many: "product", relationName: "ProductIngredient" },
        plants: { many: "plant" },
        mealFoodEntries: { many: "mealFoodEntry" },
      },
    },
    filters: {
      audit: true,
      schema: {
        module: "@cubby/schemas/ingredient",
        export: "ingredientFilterFields",
      },
      descriptors: [
        {
          columnId: "recipeId",
          kind: "idMulti",
          deriveSchema: true,
          brandRef: { entity: "recipe" },
          placeholder: "Filter by recipe...",
        },
        {
          columnId: "name",
          field: "nameFilter",
          kind: "text",
          placeholder: "Filter by ingredient name...",
          deriveSchema: true,
          anyOf: ["name", "aliases"],
          schemaDescription: "Filter by ingredient name or alias (substring)",
        },
        {
          columnId: "product",
          field: "productPresenceFilter",
          kind: "presence",
          derived: "hasProduct",
          placeholder: "Filter product...",
          options: presenceOptions("Has product"),
        },
        {
          columnId: "mappingGap",
          field: "mappingGap",
          kind: "boolean",
          placeholder: "Filter product mapping...",
          options: [{ value: "true", label: "Needs product mapping" }],
        },
        {
          columnId: "usuallyOnHand",
          field: "usuallyOnHand",
          kind: "boolean",
          placeholder: "Filter pantry staples...",
          deriveSchema: true,
          schemaDescription: "Filter by ingredients usually kept on hand",
          options: booleanOptions("Usually on hand", "Not usually on hand"),
        },
        {
          columnId: "ownRecipes",
          field: "ownRecipePresenceFilter",
          kind: "presence",
          placeholder: "Filter own recipes...",
          options: presenceOptions("Has own recipes"),
        },
        {
          columnId: "appearsInRecipes",
          field: "recipePresenceFilter",
          kind: "presence",
          derived: "inRecipes",
          placeholder: "Filter recipes...",
          options: presenceOptions("Has recipes"),
        },
        ...relatedFilterTriplet({
          columnId: "related:ingredient.meals",
          field: "mealSearch",
          urlKey: "related-meal",
          entity: "meal",
          label: "related meals",
          idColumnId: "mealId",
          presenceColumnId: "mealPresenceFilter",
        }),
        {
          columnId: "related:ingredient.eaters",
          field: "eaterSearch",
          urlKey: "related-eater",
          kind: "text",
          placeholder: "Search related eaters...",
        },
        {
          columnId: "eaterId",
          kind: "idMulti",
          placeholder: "Filter by related eaters id...",
          brandRef: { entity: "ledgerParty" },
          currentMember: true,
        },
        {
          columnId: "eaterPresenceFilter",
          kind: "presence",
          placeholder: "Filter related eaters presence...",
        },
      ],
    },

    search: {
      mode: "semantic",
      inputs: [...imageDescriptionInputs("ingredient")],
    },
    capabilities: {
      images: {
        storage: false,
        displaySources: [
          {
            relationPath: ["products"],
            sourceClass: "catalog-reference",
          },
          {
            relationPath: ["products", "brand"],
            sourceClass: "brand-mark",
          },
        ],
        ingress: [
          {
            kind: "existingRelated",
            routeId: "ingredient-product",
            relationPath: ["products"],
            choice: "primary",
          },
          {
            kind: "createSelf",
            routeId: "ingredient-new",
            enabled: false,
            disabledReason:
              "Ingredients have no image storage of their own; attach photos via a product instead",
          },
        ],
        routing: {
          category: "food",
          candidateFields: ["name"],
          temporalFields: [],
          lifecycleFilters: [],
          signals: {
            ocrFields: ["name"],
            classifierLabels: ["vegetable", "fruit"],
          },
          abstention: { minimumScore: 0.78, minimumMargin: 0.16 },
        },
      },
      delete: { mode: "soft", bulk: true },
      merge: true,
      // Web merges through `ingredient.merge`, which also reconciles aliases.
      mergeFlow: "specialized",
      // Standalone ingredients only: a recipe's own ingredient rows (`recipeId`
      // set) are never a resolve target.
      resolve: {
        match: ["name", "aliases"],
        createMissing: true,
        scope: ["recipeId"],
      },
      dataQuality: {
        // Rows the stored evaluator reads beyond its own row (ADR 0021).
        inputs: [
          {
            table: "Product",
            match: { ingredientId: "id" },
            columns: ["deletedAt", "id"],
            path: [{ table: "Ingredient", from: "id", to: "id" }],
          },
          ...attachedImageInputs([
            { table: "Product", from: "id", to: "ingredientId" },
            { table: "Ingredient", from: "id", to: "id" },
          ]),
          {
            table: "Product",
            match: { ingredientId: "id" },
            columns: ["deletedAt", "brandId"],
            path: [{ table: "Ingredient", from: "id", to: "id" }],
          },
          {
            table: "Vendor",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [
              { table: "Product", from: "brandId", to: "ingredientId" },
              { table: "Ingredient", from: "id", to: "id" },
            ],
          },
          ...attachedImageInputs([
            { table: "Vendor", from: "id", to: "id" },
            { table: "Product", from: "brandId", to: "ingredientId" },
            { table: "Ingredient", from: "id", to: "id" },
          ]),
          {
            table: "Recipe",
            match: { id: "recipeId" },
            columns: ["deletedAt"],
          },
          {
            table: "Recipe",
            match: { id: "id" },
            columns: ["cookbookId", "deletedAt"],
            path: [
              { table: "RecipeSection", from: "recipeId", to: "id" },
              {
                table: "RecipeSectionIngredient",
                from: "recipeSectionId",
                to: "ingredientId",
              },
            ],
          },
          {
            table: "RecipeSection",
            match: { id: "id" },
            columns: ["recipeId", "deletedAt"],
            path: [
              {
                table: "RecipeSectionIngredient",
                from: "recipeSectionId",
                to: "ingredientId",
              },
            ],
          },
          { table: "RecipeSectionIngredient", match: { ingredientId: "id" } },
          { table: "Product", match: { ingredientId: "id" } },
        ],
        checks: [
          {
            id: "ingredient_product",
            satisfiedLabel: "Product linked",
            placement: { section: "nutrition-product" },
            facet: "linkage",
            label: "Product link",
            message: "No product is linked to this ingredient.",
            coverage: "ingredientsWithoutProduct",
          },
          {
            id: "ingredient_recipe_deleted",
            satisfiedLabel: "Sub-recipe available",
            placement: { section: "recipe-usages" },
            facet: "integrity",
            kind: "defect",
            label: "Deleted sub-recipe",
            message: "This sub-recipe ingredient's recipe is deleted.",
          },
        ],
      },
    },
    extensions: {
      relatednessSignals: [
        { kind: "semantic", label: "Similar meaning", weight: 1, limit: 8 },
      ],
      ports: {
        reports: {
          module: "~/server/domains/ingredient/repo/report-bindings",
          export: "reportBindings",
        },
        repository: {
          module: "~/server/domains/ingredient/repo/repository",
          export: "ingredientRepository",
        },
        search: "document",
      },
    },
  },
  ingredientReadSchemas,
);

export default defineEntity(
  definition,
  (r) => ({
    edges: [
      r.declare(
        r
          .path("product", "many", [
            { edge: "Product.ingredientId", direction: "incoming" },
          ])
          .named("products", "Products"),
        "product.ingredient",
      ),
      r.declare(
        r
          .path("plant", "many", [
            { edge: "Plant.ingredientId", direction: "incoming" },
          ])
          .named("plants", "Plants"),
        "plant.ingredient",
      ),
      r.declare(
        r
          .path("recipe", "many", [
            {
              edge: "RecipeSectionIngredient.ingredientId",
              direction: "incoming",
            },
            {
              edge: "RecipeSectionIngredient.recipeSectionId",
              direction: "outgoing",
            },
            { edge: "RecipeSection.recipeId", direction: "outgoing" },
          ])
          .named("recipes", "Recipes"),
        "recipe.ingredients",
      ),
      r.declare(
        r.field("recipeId").named("recipe", "Recipe", {
          inverseOmit:
            "The recipe page is custom; its workflow slot shows where a recipe is used as an ingredient.",
        }),
        "recipe.ingredient.recipe",
      ),
      r.declare(
        r
          .path("meal", "many", [
            { edge: "MealFoodEntry.ingredientId", direction: "incoming" },
            { edge: "MealFoodEntry.mealId", direction: "outgoing" },
          ])
          .named("meals", "Eaten at meals", {
            view: {
              columnGroup: "Use",
              order: "newest",
              inverseKey: "meal.foodIngredients",
            },
          }),
        "meal.foodIngredients",
      ),
      r.declare(
        r
          .path("ledgerParty", "many", [
            { edge: "MealFoodEntry.ingredientId", direction: "incoming" },
            { edge: "MealFoodEntry.ledgerPartyId", direction: "outgoing" },
          ])
          .named("eaters", "Eaten by", {
            view: { columnGroup: "Use", filterPrefix: "eater" },
          }),
        "ledgerParty.ingredient.eaters",
      ),
    ],
  }),
  readSchemas,
);
