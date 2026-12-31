import { presenceOptions, relatedFilterTriplet } from "./filter-helpers";
import { fkEdge } from "./edges";
import { galleryImagesField, galleryWriteFields } from "./image-fields";
import {
  entitySelect,
  idField,
  optionalVal,
  readField,
  readOnly,
  requiredVal,
  timestampField,
} from "./field-policy";
import {
  attachedImageInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import { mealReadSchemas } from "../meal-fields";
import { defineEntity, defineEntityModel } from "./definition.js";
import { selectControlOptions } from "./select-control-options.js";
import { mealShortcode, placeShortcode } from "../identifier-fields.js";
import { plainDate } from "../base-entity";
import { restaurantPlaceInput } from "../values/meal-restaurant";
import {
  MEAL_KIND_LABELS,
  MEAL_TYPE_LABELS,
  mealKindSchema,
  mealKindValues,
  mealTypeSchema,
  mealTypeValues,
  type MealKind,
} from "@cubby/schemas/meal-classification";
import {
  mealRecipeInput,
  rawMealFoodEntryOut,
  rawMealRecipeOut,
  mealTotals,
} from "@cubby/schemas/meal-fields";
import { mealDate } from "@cubby/schemas/meal-shared";
import { imageOut } from "./field-primitives.js";
import { labelField } from "./label-field.js";
import { z } from "zod";
import { sourceTransactionRecordShortcode } from "@cubby/schemas/values/shortcode";
const mealTypeWriteSchema = mealTypeSchema
  .describe(
    "Which eating occasion of the day this is. Null when unslotted; the planning calendar orders a day's meals by it.",
  )
  .nullable()
  .optional();

const mealKindWriteSchema = mealKindSchema
  .describe(
    "How the meal is eaten. Defaults to `cooked`. Use `eating_out`/`takeout` for a placeholder meal that intentionally has no recipes; only `cooked` meals feed the shopping list.",
  )
  .optional();

const MEAL_KIND_FILTER_COLORS = {
  cooked: "var(--slate)",
  leftovers: "var(--slate)",
  eating_out: "var(--primary)",
  takeout: "var(--primary)",
  other: "var(--slate)",
} as const satisfies Record<MealKind, string>;

const { definition, readSchemas } = defineEntityModel(
  {
    key: "meal",
    edges: [
      fkEdge({
        column: "MealFoodEntry.mealId",
        from: "row:MealFoodEntry",
        to: "meal",
        ownership: { kind: "column", column: "MealFoodEntry.mealId" },
        toEnd: {
          role: "composition",
          label: "food entries",
          description:
            "A product or manual food amount assigned to an eater at this meal; the entry has no meaning outside the meal that owns it.",
        },
        order: 0,
        onDelete: {
          code: "soft-delete-food-entries",
          effect: "soft-delete",
          description:
            "Deleting a meal soft-deletes its product and manual food entries.",
        },
      }),
      fkEdge({
        column: "MealRecipe.mealId",
        from: "row:MealRecipe",
        to: "meal",
        ownership: { kind: "column", column: "MealRecipe.mealId" },
        toEnd: {
          role: "composition",
          label: "planned recipes",
          description:
            "A recipe assigned to this meal; the pairing is part of what the meal consists of, not an independent association.",
        },
        order: 1,
        onDelete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "Deleting a meal soft-deletes its planned recipes; the recipes themselves are untouched.",
          before: {
            module: "~/domains/meal/server/repo/crud",
            export: "removeSourcedPortions",
          },
        },
      }),
      fkEdge({
        column: "MealRecipePortion.mealId",
        from: "row:MealRecipePortion",
        to: "meal",
        ownership: { kind: "column", column: "MealRecipePortion.mealId" },
        toEnd: {
          role: "association",
          label: "served portions",
          description:
            "A recorded portion from a recipe preparation assigned for consumption at this meal, including portions from an earlier leftovers source.",
        },
        order: 2,
        onDelete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "Deleting a meal soft-deletes portions served at it; their source preparations are untouched.",
        },
      }),
      fkEdge({
        column: "EntityAttachment.entityId",
        from: "row:EntityAttachment",
        to: "meal",
        partitioned: true,
        toEnd: {
          role: "media",
          label: "meal photos",
          description: "A photo attached to this meal.",
        },
        order: 3,
        onDelete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "Image associations are soft-deleted with the meal. Each file is deleted when nothing else references it.",
        },
      }),
    ],

    names: { singular: "Meal", plural: "Meals" },
    route: {
      listColumns: {
        module: "~/domains/meal/ui/list-columns",
        export: "mealListOverride",
      },
      listReadProjection: {
        module: "~/domains/meal/ui/list-read",
        export: "mealListReadProjection",
      },
      basePath: "meals",
    },
    table: "Meal",
    identifiers: { brand: "MealId", shortcode: "MEL-" },
    presentation: {
      searchFacts: ["date", "mealType"],
      titleField: "displayName",
      domain: "plan",
      description: "Dated meal plans and preparation records.",
      emptyState: {
        title: "No meals planned",
        description:
          "Plan recipes onto your calendar to see costs add up and build a shopping list.",
        actionLabel: "Plan a Meal",
      },
      sections: [
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            // The known kilocalories; Who ate what holds the full breakdown.
            { title: "Calories", show: "field:calories" },
            { title: "Estimated cost", show: "field:cost" },
            { title: "People", show: "relation:eaters", jump: "nutrition" },
          ],
        },
        {
          kind: "custom",
          id: "composition",
          title: "Dishes",
          weight: "answer",
          draws: ["view:composition", "relation:recipes"],
          reads: ["field:mealKind"],
          explains: "recipes",
        },
        {
          kind: "custom",
          id: "nutrition",
          title: "Who ate what",
          draws: [
            "view:nutrition",
            "relation:eaters",
            "relation:food-products",
            "relation:food-ingredients",
          ],
          explains: "totals",
        },
        {
          kind: "facts",
          id: "about",
          title: "Meal",
          fields: [
            "mealType",
            "mealKind",
            "placeId",
            "sourceTransactionRecordId",
            "chargeAmount",
            "chargeDate",
          ],
        },
      ],
      sameOutput: [["relation:recipes", "report:meal.composition"]],
      detail: {
        quickFields: ["mealType"],
        activityRelations: [{ relation: "images", dateField: "capturedAt" }],
        hero: {
          when: { field: "date", label: "Eaten", futureLabel: "Planned" },
        },
      },
      list: {
        embeddedColumns: ["date", "mealType", "mealKind", "recipes", "cost"],
        rail: [{ field: "costTotal" }],
        savedViews: [
          {
            id: "empty-cooked",
            label: "No linked recipes",
            description: "Cooked meals with no recipe recorded",
            filters: [
              { id: "mealKind", value: ["cooked"] },
              { id: "related:meal.recipes", value: "none" },
            ],
            sort: [{ id: "date", desc: false }],
            // The Recipes column is defaultVisible:false, so reveal the signal this
            // view selects on.
            layout: {
              columnVisibility: { "related:meal.recipes": true },
            },
          },
        ],
        views: [
          {
            kind: "slot",
            id: "calendar",
            label: "Calendar",
            searchKeys: ["period", "calendarDate"],
          },
          {
            kind: "slot",
            id: "nutrition",
            label: "Nutrition",
            searchKeys: ["date"],
          },
          "table",
        ],
        links: [{ label: "Shopping list", path: "/meals/shopping-list" }],
      },
    },
    model: {
      fields: [
        {
          audit: false,
          key: "date",
          column: true,
          kind: "date",
          control: {
            kind: "date",
            initial: "today",
          },
          display: {
            columnGroup: "Meal",
            format: "plainDate",
            mobile: { slot: "subtitle", priority: 10 },
          },
          validation: requiredVal(mealDate),
        },
        {
          audit: false,
          key: "name",
          column: true,
          kind: "text",
          nullable: true,
          control: { kind: "text", placeholder: "Meal name (optional)" },
          display: { list: false, detail: false },
          validation: optionalVal(z.string().nullable()),
        },
        {
          audit: false,
          key: "sortOrder",
          column: true,
          kind: "number",
          nullable: true,
          control: { kind: "number" },
          display: { columnGroup: "Meal", listHidden: true, detail: false },
          validation: optionalVal(z.number().int().nullable()),
        },
        {
          audit: false,
          key: "mealType",
          column: { specialized: "enum:mealType" },
          kind: "enum",
          nullable: true,
          control: {
            kind: "select",
            width: "half",
            placeholder: "Which meal of the day?",
            options: selectControlOptions.mealType,
            suggest: {
              basis: ["name"],
              rules: [
                `You are a meal-planning classification assistant. Given a meal name, determine which eating occasion of the day it is.

Rules:
1. Use the name's timing and dish cues (e.g., "pancakes" suggests breakfast, "birthday cake" suggests dessert).
2. Salads, sandwiches, and wraps suggest "lunch" when there is no stronger timing or dish cue.
3. When the name gives no timing or dish cue, prefer "dinner" — the most common unslotted meal.`,
              ],
            },
          },
          display: {
            columnGroup: "Meal",
            mobile: { slot: "meta", priority: 30 },
          },
          validation: {
            read: mealTypeSchema.nullable(),
            create: mealTypeWriteSchema,
            update: mealTypeWriteSchema,
          },
        },
        {
          audit: false,
          key: "mealKind",
          column: {
            defaultValue: "'cooked'",
            specialized: "enum:mealKind",
          },
          kind: "enum",
          control: {
            kind: "select",
            width: "half",
            options: selectControlOptions.mealKind,
            suggest: {
              basis: ["name"],
              rules: [
                `You are a meal-planning classification assistant. Given a meal name, determine how the meal is eaten.

Rules:
1. A named dish with no restaurant/delivery cue is "cooked".
2. "leftovers" only when the name says so explicitly.
3. Restaurant or delivery-service names indicate "eating_out" or "takeout" respectively.`,
              ],
            },
            // The storage default is a DB literal, so the create schema stays
            // optional with no Zod default to read.
            initial: { value: "cooked" },
          },
          display: {
            columnGroup: "Meal",
            width: "sm",
            mobile: { slot: "meta", priority: 40 },
          },
          validation: {
            read: mealKindSchema,
            create: mealKindWriteSchema,
            update: mealKindWriteSchema,
          },
        },
        {
          audit: false,
          key: "recipes",
          kind: "json",
          control: { kind: "specialized", renderer: "structured-field" },
          display: {
            columnGroup: "Food",
            detail: false,
            labelPath: "recipes[].recipe.name",
            renderer: { list: "recipe-links" },
          },
          provenance: {
            kind: "relation",
            sources: [{ entity: "recipe", relation: "recipes" }],
          },
          explanation: {
            ruleId: "meal.recipe-composition",
            description:
              "Meal composition is the current ordered set of recipe servings recorded for this meal.",
            readPath: "recipes",
            sourceDependencies: [{ path: "recipes", label: "Recipe servings" }],
          },
          // Rendered by the `composition` detail slot.
          validation: {
            read: z.array(rawMealRecipeOut),
            create: z.array(mealRecipeInput).optional(),
            update: null,
          },
        },
        {
          audit: false,
          key: "foodEntries",
          kind: "json",
          display: { detail: false, list: false },
          provenance: {
            kind: "relation",
            sources: [
              { entity: "product", relation: "food-products" },
              { entity: "ingredient", relation: "food-ingredients" },
            ],
          },
          explanation: {
            ruleId: "meal.food-entries",
            description:
              "Direct product, ingredient, and manual food entries recorded for eaters at this meal.",
            readPath: "foodEntries",
            sourceDependencies: [
              { path: "foodEntries", label: "Direct food entries" },
            ],
          },
          validation: readOnly(z.array(rawMealFoodEntryOut)),
        },
        ...galleryWriteFields(),
        galleryImagesField("meal", "Meal", z.array(imageOut)),
        {
          // `name` is nullable, so this is the canonical non-null title: the
          // name, else the recipe names, else the slot, else the date.
          key: "displayName",
          kind: "text",
          display: { detail: false, list: false, width: "lg" },
          validation: readOnly(z.string()),
        },
        idField(mealShortcode),
        {
          display: { detail: false, list: false },
          key: "totals",
          kind: "json",
          // Rendered by the `nutrition` detail slot.
          explanation: {
            ruleId: "meal.totals",
            description:
              "Meal totals combine the current recipe servings and their available cost and nutrition totals.",
            readPath: "totals",
            sourceDependencies: [{ path: "recipes", label: "Recipe servings" }],
          },
          validation: readOnly(mealTotals),
        },
        // Flat preview projections of `totals` (`totalsPreview`): a partial
        // estimate shows what is known, anything else reads as absent.
        readField(
          "cost",
          "number",
          z
            .number()
            .nullable()
            .default(null)
            .describe("Known cost of the totals, in dollars"),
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
            .describe("Known kilocalories of the totals"),
          {
            nullable: true,
            display: { detail: false, list: false, preview: true },
          },
        ),
        {
          output: false,
          key: "costTotal",
          kind: "json",
          nullable: true,
          label: "Cost",
          // Not sortable: a read-time rollup of `recipe.totals x scale` through
          // the estimate engine, which a SQL ORDER BY cannot reproduce for
          // partial/pending/unavailable results. The server composes the text.
          display: {
            columnGroup: "Food",
            columnId: "cost",
            labelPath: "costTotalLabel",
            width: "xs",
            mobile: { slot: "trailing", priority: 10 },
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "recipe", relation: "recipes" }],
          },
          explanation: {
            ruleId: "meal.cost-total",
            description:
              "Meal cost combines the current serving count with each recipe's available computed cost range.",
            resolver: "recipeTotals",
            projections: {
              list: "totals.cost",
              summary: "totals.cost",
            },
            sourceDependencies: [
              { path: "recipes", label: "Recipe servings" },
              { path: "totals.cost", label: "Computed meal cost" },
            ],
          },
        },
        { ...labelField("costTotalLabel", "Meal cost total"), output: false },
        {
          // The names of `recipes[].recipe`, so a generic row or facts list can
          // show what the meal is without decoding the composition.
          key: "recipeNames",
          kind: "text-array",
          display: { list: false, detail: false },
          provenance: {
            kind: "derived",
            sources: [{ entity: "recipe", relation: "recipes" }],
          },
          explanation: {
            ruleId: "meal.recipe-names",
            description:
              "Recipe names are projected from the meal's current recipe composition.",
            readPath: "recipeNames",
            sourceDependencies: [
              { path: "recipes", label: "Recipe composition" },
            ],
          },
          validation: readOnly(z.array(z.string())),
        },
        {
          key: "placeId",
          label: "Restaurant",
          column: true,
          kind: "identifier",
          nullable: true,
          reference: { entity: "place" },
          control: entitySelect(),
          display: { labelPath: "placeName", listHidden: true },
          validation: optionalVal(placeShortcode.nullable()),
        },
        readField("placeName", "text", z.string().nullable(), {
          nullable: true,
          provenance: { kind: "derived", sources: [{ label: "Restaurant" }] },
        }),
        {
          key: "sourceTransactionRecordId",
          label: "Card charge",
          column: true,
          kind: "identifier",
          nullable: true,
          reference: { entity: "sourceTransactionRecord" },
          control: entitySelect(),
          display: { listHidden: true },
          validation: optionalVal(sourceTransactionRecordShortcode.nullable()),
        },
        readField("chargeAmount", "number", z.number().nullable(), {
          nullable: true,
          provenance: { kind: "derived", sources: [{ label: "Card charge" }] },
          display: { format: "currency", listHidden: true },
        }),
        readField("chargeDate", "date", plainDate.nullable(), {
          nullable: true,
          provenance: { kind: "derived", sources: [{ label: "Card charge" }] },
          display: { format: "plainDate", listHidden: true },
        }),
        {
          key: "restaurantPlace",
          kind: "json",
          output: false,
          validation: {
            read: null,
            create: restaurantPlaceInput.optional(),
            update: null,
          },
        },
        timestampField("createdAt"),
        timestampField("updatedAt"),
        { output: false, key: "shortcode", kind: "text" },
        { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
      ],

      // Slot order (`mealTypeValues` is clock order), not slug order.
      derived: {
        mealType: { type: "enum", options: [...mealTypeValues] },
        // A live recipe whose priced ingredients are incomplete.
        recipeCostCoverage: { type: "boolean" },
      },
      sort: {
        fields: ["date", "name", "mealType", "createdAt", "updatedAt"],
      },
      intents: {
        fields: {
          // `recipes` is create-only (an existing meal's recipes change through the composition
          // workflow), so it joins the create-only `capture` intent, not `full`.
          capture: [
            "date",
            "name",
            "mealType",
            "mealKind",
            "placeId",
            "sourceTransactionRecordId",
            "restaurantPlace",
            "recipes",
            "pendingImageIds",
          ],
          full: [
            "date",
            "name",
            "mealType",
            "mealKind",
            "placeId",
            "sourceTransactionRecordId",
            "sortOrder",
            "pendingImageIds",
            "removeImageIds",
            "imageOrder",
          ],
          calendar: ["date", "name", "mealType", "mealKind"],
        },
        create: ["capture", "full"],
        update: ["full", "calendar"],
      },
    },
    fields: {
      embedded: [
        {
          path: ["recipes", "recipe"],
          entity: "recipe",
          projections: [
            "output",
            "list",
            "detail",
            "mcpOutput",
            "mcpList",
            "mcpDetail",
          ],
        },
      ],
    },
    storage: {
      indexes: [
        { on: ["placeId"], where: "{placeId} IS NOT NULL" },
        {
          on: ["sourceTransactionRecordId"],
          where: "{sourceTransactionRecordId} IS NOT NULL",
        },
        {
          name: "Meal_date_active_idx",
          on: ["date"],
          where: "{deletedAt} IS NULL",
        },
      ],
      relations: {
        place: { one: "place", field: "placeId", references: "id" },
        sourceTransactionRecord: {
          one: "sourceTransactionRecord",
          field: "sourceTransactionRecordId",
          references: "id",
        },
        recipes: { many: "mealRecipe" },
        recipePortions: { many: "mealRecipePortion" },
        foodEntries: { many: "mealFoodEntry" },
        images: { many: "entityAttachment" },
      },
    },
    filters: {
      audit: true,
      schema: { module: "@cubby/schemas/meal", export: "mealFilterFields" },
      descriptors: [
        {
          columnId: "placeId",
          kind: "idMulti",
          placeholder: "Filter by restaurant...",
          optionsKey: "place",
          brandRef: { entity: "place" },
          deriveSchema: true,
        },
        {
          columnId: "date",
          urlKey: "mealDate",
          kind: "range",
          wire: { kind: "range", from: "from", to: "to" },
          deriveSchema: true,
          stored: true,
          placeholder: "Filter by meal date...",
        },
        {
          columnId: "mealType",
          kind: "multiselect",
          placeholder: "Filter by meal type...",
          deriveSchema: true,
          schemaRef: {
            module: "@cubby/schemas/meal-classification",
            export: "mealTypeSchema",
          },
          options: mealTypeValues.map((value) => ({
            value,
            label: MEAL_TYPE_LABELS[value],
          })),
        },
        {
          columnId: "mealKind",
          kind: "multiselect",
          placeholder: "Filter by kind...",
          deriveSchema: true,
          schemaRef: {
            module: "@cubby/schemas/meal-classification",
            export: "mealKindSchema",
          },
          options: mealKindValues.map((value) => ({
            value,
            label: MEAL_KIND_LABELS[value],
            color: MEAL_KIND_FILTER_COLORS[value],
          })),
        },
        {
          columnId: "recipeCostCoverage",
          field: "recipeCostCoverage",
          kind: "boolean",
          placeholder: "Filter recipe cost coverage...",
          options: [{ value: "true", label: "Understated" }],
        },
        {
          columnId: "related:meal.recipes",
          field: "recipePresenceFilter",
          urlKey: "related-recipe",
          kind: "presence",
          placeholder: "Filter recipes...",
          options: presenceOptions("Has recipes"),
        },
        {
          columnId: "recipeId",
          kind: "idMulti",
          placeholder: "Filter by related recipe id...",
          brandRef: { entity: "recipe" },
        },
        ...relatedFilterTriplet({
          columnId: "related:meal.foodProducts",
          field: "foodProductSearch",
          urlKey: "related-foodProduct",
          entity: "product",
          label: "related food products",
          idColumnId: "foodProductId",
          presenceColumnId: "foodProductPresenceFilter",
        }),
        ...relatedFilterTriplet({
          columnId: "related:meal.foodIngredients",
          field: "foodIngredientSearch",
          urlKey: "related-foodIngredient",
          entity: "ingredient",
          label: "related food ingredients",
          idColumnId: "foodIngredientId",
          presenceColumnId: "foodIngredientPresenceFilter",
        }),
        {
          columnId: "related:meal.eaters",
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
        ...imageDescriptionInputs("meal"),

        { table: "MealRecipe", match: { mealId: "id" } },
        {
          table: "Recipe",
          match: { id: "id" },
          columns: ["name", "totals", "deletedAt"],
          path: [{ table: "MealRecipe", from: "recipeId", to: "mealId" }],
        },
      ],
    },
    capabilities: {
      images: {
        storage: "gallery",
        displaySources: [
          {
            relationPath: ["sourceMeals"],
            sourceClass: "subject-evidence",
            ordering: "newest",
            orderByField: "date",
            galleryEligible: true,
          },
          {
            relationPath: ["recipes"],
            sourceClass: "catalog-reference",
          },
          {
            relationPath: ["sourceMeals", "recipes"],
            sourceClass: "catalog-reference",
          },
        ],
        ingress: [
          { kind: "self", routeId: "meal-self" },
          {
            kind: "createSelf",
            routeId: "meal-new",
            enabled: true,
            bindings: [{ field: "date", from: "capture-date" }],
          },
        ],
        routing: {
          category: "food",
          candidateFields: ["name"],
          temporalFields: ["date"],
          lifecycleFilters: [],
          signals: { ocrFields: ["name"], classifierLabels: ["food"] },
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
            match: { mealId: "id" },
            columns: ["deletedAt", "recipeId"],
            path: [{ table: "Meal", from: "id", to: "id" }],
          },
          {
            table: "Recipe",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [
              { table: "MealRecipe", from: "recipeId", to: "mealId" },
              { table: "Meal", from: "id", to: "id" },
            ],
          },
          ...attachedImageInputs([
            { table: "Recipe", from: "id", to: "id" },
            { table: "MealRecipe", from: "recipeId", to: "mealId" },
            { table: "Meal", from: "id", to: "id" },
          ]),
          {
            table: "MealRecipePortion",
            match: { mealId: "id" },
            columns: ["deletedAt", "mealRecipeId"],
            path: [{ table: "Meal", from: "id", to: "id" }],
          },
          {
            table: "MealRecipe",
            match: { id: "id" },
            columns: ["deletedAt", "mealId", "recipeId"],
            path: [
              {
                table: "MealRecipePortion",
                from: "mealRecipeId",
                to: "mealId",
              },
              { table: "Meal", from: "id", to: "id" },
            ],
          },
          {
            table: "Meal",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [
              { table: "MealRecipe", from: "mealId", to: "id" },
              {
                table: "MealRecipePortion",
                from: "mealRecipeId",
                to: "mealId",
              },
              { table: "Meal", from: "id", to: "id" },
            ],
          },
          ...attachedImageInputs([
            { table: "Meal", from: "id", to: "id" },
            { table: "MealRecipe", from: "mealId", to: "id" },
            { table: "MealRecipePortion", from: "mealRecipeId", to: "mealId" },
            { table: "Meal", from: "id", to: "id" },
          ]),
          {
            table: "Recipe",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [
              { table: "MealRecipe", from: "recipeId", to: "id" },
              {
                table: "MealRecipePortion",
                from: "mealRecipeId",
                to: "mealId",
              },
              { table: "Meal", from: "id", to: "id" },
            ],
          },
          ...attachedImageInputs([
            { table: "Recipe", from: "id", to: "id" },
            { table: "MealRecipe", from: "recipeId", to: "id" },
            { table: "MealRecipePortion", from: "mealRecipeId", to: "mealId" },
            { table: "Meal", from: "id", to: "id" },
          ]),
          { table: "MealRecipe", match: { mealId: "id" } },
          {
            table: "Recipe",
            match: { id: "id" },
            columns: ["name", "totals", "deletedAt"],
            path: [{ table: "MealRecipe", from: "recipeId", to: "mealId" }],
          },
          {
            table: "MealFoodEntry",
            match: { mealId: "id" },
            columns: [
              "deletedAt",
              "amountValue",
              "amountUnit",
              "nutrients",
              "intakeIntent",
            ],
          },
        ],
        checks: [
          {
            id: "meal_food_nutrition_conflict",
            satisfiedLabel: "Food amounts and nutrients agree",
            placement: { section: "nutrition" },
            facet: "integrity",
            kind: "defect",
            scoring: "unscored",
            label: "Check food nutrition",
            message:
              "Check the serving size and units. A food lists more sodium than its weight, more fiber than total carbs, or zero calories despite recorded fat or protein.",
          },
          {
            id: "meal_food_calories_missing",
            satisfiedLabel: "Manual foods include calories",
            placement: { section: "nutrition" },
            facet: "content",
            tier: "polish",
            label: "Missing calories",
            message:
              "A manual food has nutrients but no calorie value. The daily total may be incomplete.",
          },
          {
            id: "meal_recipe_cost_incomplete",
            satisfiedLabel: "Recipe costs complete",
            placement: { section: "composition" },
            facet: "integrity",
            kind: "defect",
            scoring: "unscored",
            exceptions: "forbidden",
            label: "Incomplete recipe cost",
            message:
              "A live linked recipe has incomplete priced ingredient coverage.",
          },
          {
            id: "meal_contents",
            satisfiedLabel: "Contents recorded",
            placement: { section: "composition" },
            facet: "content",
            tier: "essential",
            label: "Contents",
            message:
              "No live recipes or food entries are recorded for this meal.",
          },
        ],
      },
    },
    extensions: {
      ports: {
        reports: true,
        repository: "~/domains/meal/server/repo/repository",
      },
    },
    analytics: {
      measures: [
        {
          id: "count",
          label: "Meals logged",
          shortLabel: "Meals",
          domain: "kitchen",
          description: "Planned and cooked meals per bucket.",
          dateField: "date",
          value: "count",
          defaultChart: "bar",
          countNoun: ["meal", "meals"],
          supportsCompare: true,
        },
      ],
    },
  },
  mealReadSchemas,
);

export default defineEntity(
  definition,
  (r) => [
    r
      .path("recipe", "many", [
        { edge: "MealRecipe.mealId", direction: "incoming" },
        { edge: "MealRecipe.recipeId", direction: "outgoing" },
      ])
      .named("recipes", "Recipes", {
        view: { columnGroup: "Food", inverseKey: "recipe.meals" },
        sources: [
          r
            .path("recipe", "many", [
              { edge: "MealRecipePortion.mealId", direction: "incoming" },
              {
                edge: "MealRecipePortion.mealRecipeId",
                direction: "outgoing",
              },
              { edge: "MealRecipe.recipeId", direction: "outgoing" },
            ])
            .source("served-portions", "Served portions"),
        ],
      }),
    r
      .path("product", "many", [
        { edge: "MealFoodEntry.mealId", direction: "incoming" },
        { edge: "MealFoodEntry.productId", direction: "outgoing" },
      ])
      .named("food-products", "Food products", {
        view: {
          key: "foodProducts",
          columnGroup: "Food",
          filterPrefix: "foodProduct",
          inverseKey: "product.meals",
        },
      }),
    r
      .path("ingredient", "many", [
        { edge: "MealFoodEntry.mealId", direction: "incoming" },
        { edge: "MealFoodEntry.ingredientId", direction: "outgoing" },
      ])
      .named("food-ingredients", "Food ingredients", {
        view: {
          key: "foodIngredients",
          columnGroup: "Food",
          filterPrefix: "foodIngredient",
          inverseKey: "ingredient.meals",
        },
      }),
    r
      .path("ledgerParty", "many", [
        { edge: "MealFoodEntry.mealId", direction: "incoming" },
        { edge: "MealFoodEntry.ledgerPartyId", direction: "outgoing" },
      ])
      .named("eaters", "Eaters", {
        view: {
          columnGroup: "People",
          filterPrefix: "eater",
          inverseKey: "ledgerParty.meals",
        },
        sourceKey: "food-entries",
        sources: [
          r
            .path("ledgerParty", "many", [
              { edge: "MealRecipePortion.mealId", direction: "incoming" },
              {
                edge: "MealRecipePortion.ledgerPartyId",
                direction: "outgoing",
              },
            ])
            .source("portions", "Served portions"),
        ],
      }),
    r.query("mealSourceMeals", "many").named("sourceMeals", "Source meals"),
    r
      .query("mealSourceMeals", "many", true)
      .named("leftoverMeals", "Leftover meals"),
    r.images(),
  ],
  readSchemas,
);

export { readSchemas };
