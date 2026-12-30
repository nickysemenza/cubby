import {
  booleanOptions,
  presenceOptions,
  relatedFilterTriplet,
} from "./filter-helpers";
import { fkEdge } from "./edges";
import { borrowedImagesField } from "./image-fields";
import {
  aliasList,
  entitySelect,
  idField,
  readOnly,
  timestampField,
} from "./field-policy";
import {
  attachedImageInputs,
  borrowedProductCoverInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import { ingredientReadSchemas } from "../ingredient-read-fields";
import { defineEntity, defineEntityModel } from "./definition.js";
import { ingredientShortcode, productShortcode } from "../identifier-fields.js";
import {
  derivedNutritionMode,
  derivedPart,
  ingredientApplicabilityKey,
} from "../codec.js";
import { z } from "zod";

const { definition, readSchemas } = defineEntityModel(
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
            module: "~/domains/ingredient/server/repo/deletion",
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
            "An alternative ingredient option attached to a recipe section line.",
        },
        order: 5,
        onDelete: {
          code: "block-live-recipe-option-usage",
          effect: "block",
          description:
            "An option on a live recipe blocks ingredient deletion. Archived option rows keep their positions for saved meal selections.",
          handler: {
            module: "~/domains/ingredient/server/repo/deletion",
            export: "refuseLiveRecipeOptionUsage",
          },
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "Option rows move to the surviving ingredient in place. A collision on the same recipe line blocks the merge to preserve saved meal selections.",
        },
      }),
      fkEdge({
        column: "Ingredient.derivedFromIngredientId",
        from: "ingredient",
        to: "ingredient",
        toEnd: {
          role: "hierarchy",
          label: "derived ingredients",
          description:
            "A cooked or prepared ingredient derived from this source ingredient via a mass yield factor.",
        },
        order: 6,
        onDelete: {
          code: "block-live-derived-ingredient",
          effect: "block",
          description:
            "An ingredient that other live ingredients derive from can't be deleted — clear or delete the derived ingredients first.",
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "Derived ingredients pointing to a merged source ingredient move to the surviving ingredient (or clear the derivation if merged into their own source).",
        },
      }),
    ],

    names: { singular: "Ingredient", plural: "Ingredients" },
    route: {
      listColumns: {
        module: "~/domains/ingredient/ui/list-columns",
        export: "ingredientListOverride",
      },
      listReadProjection: {
        module: "~/domains/ingredient/ui/list-read",
        export: "ingredientListReadProjection",
      },
      basePath: "ingredients",
    },
    table: "Ingredient",
    identifiers: { brand: "IngredientId", shortcode: "ING-" },
    presentation: {
      edit: {
        sections: [
          {
            id: "preparation",
            title: "Preparation",
            fields: ["derivedFromIngredientId", "derivedPart", "yieldFactor"],
          },
          {
            id: "nutrition",
            title: "Nutrition",
            fields: ["naKinds", "nutritionMode"],
          },
        ],
      },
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
      sections: [
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            { title: "Products", show: "relation:products", jump: "products" },
            {
              title: "Stocked locations",
              show: "records:locations",
              jump: "connected",
            },
            {
              title: "Recipes",
              show: "relation:recipes",
              jump: "recipe-usages",
            },
          ],
        },
        {
          kind: "relation",
          id: "products",
          title: "Products",
          relation: "products",
          weight: "answer",
          filter: { descriptor: "ingredient" },
          columns: [
            "name",
            "brandId",
            "price",
            "onHandUnits",
            "primaryPlacement",
            "food",
            "expenseTotal",
            "dataQuality",
          ],
        },
        {
          // One row per recipe line: amounts as saved, and what a fresh parse says.
          kind: "custom",
          id: "recipe-usages",
          title: "Recipes",
          weight: "answer",
          rows: 10,
          draws: ["relation:recipes"],
          reads: ["view:recipe-usages"],
          whenEmpty: "create:recipe",
        },
        {
          kind: "custom",
          id: "nutrition-product",
          title: "Nutrition",
          draws: ["view:nutrition-product"],
        },
        {
          kind: "report",
          id: "bought-from",
          title: "Bought from",
          report: "ingredient.sellers",
        },
        {
          kind: "report",
          id: "prices",
          title: "Prices",
          report: "ingredient.prices",
        },
        {
          kind: "facts",
          id: "about",
          title: "About",
          fields: ["usuallyOnHand", "aliases"],
        },
        {
          kind: "facts",
          id: "preparation",
          title: "Preparation",
          fields: ["derivedFromIngredientId", "derivedPart", "yieldFactor"],
        },
        {
          kind: "facts",
          id: "nutrition-source",
          title: "Nutrition source",
          fields: ["nutritionMode", "nutritionSourceProductId"],
        },
      ],
      sameOutput: [["relation:recipes", "report:ingredient.recipe-usages"]],
      detail: {
        quickFields: ["usuallyOnHand"],
        activityRelations: [{ relation: "meals", dateField: "date" }],
        omitRelations: {
          eaters:
            "Who ate it is per-portion meal data; the Meals table on this page shows each meal and its eaters.",
        },
      },
      list: {
        savedViews: [
          {
            id: "needs-a-product",
            label: "Needs a product",
            description:
              "Used by one of your own recipes, with nothing to cost it",
            // `ingredient_product`'s own `expected` is "used by one of the
            // household's own recipes" (checks/ingredient.ts) — the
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
          label: "Single nutrition source",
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
          column: true,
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
          column: {
            defaultValue: "'{}'::text[]",
            specialized: "text-array",
          },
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
          column: {
            defaultValue: "'{}'::text[]",
            specialized: "text-array",
            type: {
              module: "@cubby/schemas/codec",
              export: "IngredientApplicabilityKey",
              array: true,
            },
          },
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
          column: { defaultValue: false },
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
        {
          key: "derivedFromIngredientId",
          column: true,
          label: "Derived from",
          description:
            "Source raw/dry ingredient this cooked or prepared ingredient derives cost, inventory, and (in conserved mode) nutrition from.",
          kind: "identifier",
          nullable: true,
          reference: { entity: "ingredient" },
          control: entitySelect(),
          display: { list: false },
          validation: {
            read: ingredientShortcode.nullable(),
            create: ingredientShortcode.nullable().optional(),
            update: ingredientShortcode.nullable().optional(),
          },
        },
        {
          key: "yieldFactor",
          column: { specialized: "double-precision" },
          description:
            "Cooked-to-raw mass ratio (cooked grams / raw grams) when derived from another ingredient. E.g. 2.3 for cooked white rice, 0.30 for cooked crisp bacon.",
          kind: "number",
          nullable: true,
          control: { kind: "number" },
          display: { list: false },
          validation: {
            read: z.number().positive().nullable(),
            create: z.number().positive().finite().nullable().optional(),
            update: z.number().positive().finite().nullable().optional(),
          },
        },
        {
          key: "nutritionMode",
          column: {
            specialized: "enum:nutritionMode",
            enum: { values: [...derivedNutritionMode.options] },
          },
          description:
            "conserved: scale the source ingredient's nutrients by 1/yieldFactor (water-only hydration/evaporation). override: use this ingredient's own linked food for nutrients while keeping source cost/inventory.",
          kind: "enum",
          nullable: true,
          control: {
            kind: "select",
            options: [
              {
                value: "conserved",
                label: "Conserved from source",
                color: "info",
                glyph: "weight",
              },
              {
                value: "override",
                label: "Override with own food",
                color: "warning",
                glyph: "food",
              },
            ],
          },
          display: {
            list: false,
            optionRole: "category",
            optionColor: "neutral-status",
          },
          validation: {
            read: derivedNutritionMode.nullable(),
            create: derivedNutritionMode.nullable().optional(),
            update: derivedNutritionMode.nullable().optional(),
          },
        },
        {
          key: "derivedPart",
          column: {
            specialized: "enum:derivedPart",
            enum: { values: [...derivedPart.options] },
          },
          description:
            "Which part of the source ingredient this derived ingredient is. Different parts of one source (lime zest and lime juice) come from the same fruit, so shopping buys enough source for the largest part instead of adding them up. Leave empty (or whole) when it uses the source outright, like cooked rice.",
          kind: "enum",
          nullable: true,
          control: {
            kind: "select",
            options: derivedPart.options.map((value) => ({
              value,
              label: value.charAt(0).toUpperCase() + value.slice(1),
            })),
          },
          display: {
            list: false,
            optionRole: "category",
            optionColor: "neutral-status",
            optionGlyph: "breakdown",
          },
          validation: {
            read: derivedPart.nullable(),
            create: derivedPart.nullable().optional(),
            update: derivedPart.nullable().optional(),
          },
        },
        idField(ingredientShortcode),
        timestampField("createdAt"),
        timestampField("updatedAt"),
        borrowedImagesField([{ entity: "product", relation: "products" }]),
        { output: false, key: "shortcode", kind: "text" },
        { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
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
      stored: {
        readSnapshot: {
          compute: "ingredient.readSnapshot",
          publishes: "ownTable",
          rebuildPhase: "facts",
          inputs: [
            {
              table: "Ingredient",
              match: { id: "id" },
              columns: ["deletedAt"],
            },
            {
              table: "Product",
              match: { ingredientId: "id" },
              columns: ["ingredientId", "deletedAt"],
            },
            {
              table: "RecipeSectionIngredient",
              match: { ingredientId: "id" },
              columns: ["ingredientId", "recipeSectionId", "deletedAt"],
            },
            {
              table: "RecipeSectionIngredientOption",
              match: { ingredientId: "id" },
              columns: [
                "ingredientId",
                "recipeSectionIngredientId",
                "deletedAt",
              ],
            },
            {
              table: "RecipeSection",
              match: { id: "id" },
              columns: ["recipeId", "deletedAt"],
              paths: [
                [
                  {
                    table: "RecipeSectionIngredient",
                    from: "recipeSectionId",
                    to: "ingredientId",
                  },
                ],
                [
                  {
                    table: "RecipeSectionIngredient",
                    from: "recipeSectionId",
                    to: "id",
                  },
                  {
                    table: "RecipeSectionIngredientOption",
                    from: "recipeSectionIngredientId",
                    to: "ingredientId",
                  },
                ],
              ],
            },
            {
              table: "Recipe",
              match: { id: "id" },
              columns: ["name", "shortcode", "cookbookId", "deletedAt"],
              paths: [
                [
                  { table: "RecipeSection", from: "recipeId", to: "id" },
                  {
                    table: "RecipeSectionIngredient",
                    from: "recipeSectionId",
                    to: "ingredientId",
                  },
                ],
                [
                  { table: "RecipeSection", from: "recipeId", to: "id" },
                  {
                    table: "RecipeSectionIngredient",
                    from: "recipeSectionId",
                    to: "id",
                  },
                  {
                    table: "RecipeSectionIngredientOption",
                    from: "recipeSectionIngredientId",
                    to: "ingredientId",
                  },
                ],
              ],
            },
          ],
          dependsOn: [
            {
              entity: "product",
              key: "conversionCoverage",
              path: [{ table: "Product", from: "id", to: "ingredientId" }],
            },
          ],
        },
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
          full: "all-updates",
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
          where: "{deletedAt} IS NULL",
        },
        { on: ["createdAt"] },
        { trigram: "name" },
        {
          name: "Ingredient_name_active_idx",
          on: ["name"],
          where: "{deletedAt} IS NULL",
        },
      ],
      checks: [
        {
          name: "Ingredient_derived_transform_check",
          sql: "({derivedFromIngredientId} IS NULL AND {yieldFactor} IS NULL AND {nutritionMode} IS NULL AND {derivedPart} IS NULL) OR ({derivedFromIngredientId} IS NOT NULL AND {derivedFromIngredientId} <> {id} AND {yieldFactor} IS NOT NULL AND {yieldFactor} > 0 AND {yieldFactor} < 'Infinity'::double precision AND {nutritionMode} IS NOT NULL AND {nutritionMode} IN ('conserved', 'override') AND ({derivedPart} IS NULL OR {derivedPart} IN ('whole', 'zest', 'juice', 'flesh', 'peel', 'yolk', 'white', 'seed', 'leaf', 'stem', 'skin', 'bone')))",
        },
      ],
      relations: {
        derivedFrom: {
          field: "derivedFromIngredientId",
          relationName: "IngredientDerivedFrom",
        },
        derivedIngredients: {
          many: "ingredient",
          relationName: "IngredientDerivedFrom",
        },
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
      inputs: [
        ...imageDescriptionInputs("ingredient"),
        ...borrowedProductCoverInputs({
          path: [{ table: "Product", from: "id", to: "ingredientId" }],
          cutoutEligible: true,
        }),
        // Search facts show the calories its products give it, or its source's.
        {
          table: "Product",
          match: { ingredientId: "id" },
          columns: ["labelNutrition", "fdc_id", "price", "deletedAt"],
        },
        {
          table: "EntityExternalId",
          match: { entityId: "id" },
          where: { entityKind: "product" },
          path: [{ table: "Product", from: "id", to: "ingredientId" }],
        },
        {
          table: "Ingredient",
          match: { id: "id" },
          columns: ["name", "naKinds", "deletedAt"],
          path: [
            { table: "Ingredient", from: "derivedFromIngredientId", to: "id" },
          ],
        },
        {
          table: "Product",
          match: { ingredientId: "id" },
          columns: ["labelNutrition", "fdc_id", "price", "deletedAt"],
          path: [
            { table: "Ingredient", from: "derivedFromIngredientId", to: "id" },
          ],
        },
      ],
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
      resolve: { match: ["name", "aliases"], createMissing: true },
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
          // Sibling unit prices: a linked Product's mappings, the Expense lines
          // its derived price averages, and the Price saved when it has none.
          {
            table: "Price",
            match: { productId: "id" },
            path: [
              { table: "Product", from: "id", to: "ingredientId" },
              { table: "Ingredient", from: "id", to: "id" },
            ],
          },
          {
            table: "ProductUnitMapping",
            match: { productId: "id" },
            path: [
              { table: "Product", from: "id", to: "ingredientId" },
              { table: "Ingredient", from: "id", to: "id" },
            ],
          },
          {
            table: "Expense",
            match: { productId: "id" },
            path: [
              { table: "Product", from: "id", to: "ingredientId" },
              { table: "Ingredient", from: "id", to: "id" },
            ],
          },
          {
            table: "NeedsYouQuestion",
            match: { primaryEntityId: "id" },
            columns: ["status", "primaryEntity", "primaryEntityId"],
            where: { primaryEntity: "ingredient" },
          },
          {
            table: "NeedsYouQuestion",
            match: { secondaryEntityId: "id" },
            columns: ["status", "secondaryEntity", "secondaryEntityId"],
            where: { secondaryEntity: "ingredient" },
          },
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
            id: "ingredient_product_price_outlier",
            satisfiedLabel: "Linked product prices agree",
            placement: { section: "nutrition-product" },
            facet: "integrity",
            kind: "defect",
            scoring: "unscored",
            label: "Product price outlier",
            message:
              "Linked products' unit prices ($/100 g or $/100 ml) differ by more than 5x. One is usually mislinked, such as a prepared dip linked to fresh garlic, or has a wrong package size. Compare the linked products' unit prices and relink or fix the outlier.",
          },
          {
            id: "ingredient_needs_you",
            satisfiedLabel: "No open questions",
            placement: { section: "nutrition-product" },
            facet: "integrity",
            kind: "defect",
            exceptions: "forbidden",
            label: "Open question",
            message:
              "An open question for a household member needs a decision on this ingredient.",
          },
        ],
      },
    },
    extensions: {
      relatednessSignals: [
        { kind: "semantic", label: "Similar meaning", weight: 1, limit: 8 },
      ],
      ports: {
        reports: true,
        repository: "~/domains/ingredient/server/repo/repository",
      },
    },
  },
  ingredientReadSchemas,
);

export default defineEntity(
  definition,
  (r) => [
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
    r.field("derivedFromIngredientId").named("derivedFrom", "Derived from", {
      inverseOmit:
        "Derived cooked/prepared states are configured on each derived ingredient.",
    }),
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
    r
      .path("ledgerParty", "many", [
        { edge: "MealFoodEntry.ingredientId", direction: "incoming" },
        { edge: "MealFoodEntry.ledgerPartyId", direction: "outgoing" },
      ])
      .named("eaters", "Eaten by", {
        view: { columnGroup: "Use", filterPrefix: "eater" },
      }),
  ],
  readSchemas,
);

export { readSchemas };
