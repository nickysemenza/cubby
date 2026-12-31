import {
  type ProductId,
  parseShortcodeFor,
  productShortcode,
} from "@cubby/schemas/identifiers";
import { mealIntakeIntent } from "@cubby/schemas/meal-shared";
import { fdcId } from "@cubby/schemas/usda-food";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNull,
  or,
  gte,
  lt,
  notExists,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { loadStoredNutritionProducts } from "~/domains/product/server/repo/nutrition-facts";
import { shiftPlainDate } from "~/lib/household-date";
import { productServingGrams } from "~/lib/meal-food-nutrition";
import { createIntakeClock } from "~/lib/meal-intake";
import { formatServingSize } from "~/lib/number-format";
import { toWFoodInput } from "~/lib/unit-mapping-utils";
import type { Database } from "~/server/db";
import { isRecurringProduct } from "~/server/db/computed/product-recurrence";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  ingredient,
  inventoryEntry,
  entityAttachment,
  meal,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  needsYouQuestion,
  product,
  productUnitMappings,
  recipe,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { wasm } from "~/server/wasm";

import { catalogEvidence } from "./catalog-visibility";
import { nutritionImpact } from "./nutrition-impact";
import { labelEvidence } from "./nutrition-label-evidence";
import {
  stageNutritionRepair,
  COUNT_UNITS,
  hasPackageWeight,
  type Repair,
} from "./nutrition-repair";
import {
  BRANDED_REVIEW_PREFIX,
  discoverFoods,
  reviewBrandedFood,
  servingText,
  type FoodLookup,
  type SuggestForProduct,
} from "./nutrition-usda";

type PackageAmount = { value: number; unit: "oz" | "g" | "lb" | "kg" };

/** A conservative proposal from a stored single-container retail title. */
export function singlePackageAmount(name: string): PackageAmount | null {
  if (
    !/\b(?:bag|pouch|box|bottle|jar|can|tin|tub|carton|sack|packet|container|net wt|net weight)\b/iu.test(
      name,
    ) &&
    !/[,–-]\s*(?:\d+(?:\.\d+)?|\.\d+)\s*(?:oz|lbs?|g|kg)\s*$/iu.test(name)
  )
    return null;
  if (
    /\b(?:multipack|multi[- ]pack|pack|packs|bundle|case|variety|count|ct)\b|\d\s*[x×]\s*\.?\d|\bfl\.?\s*oz\b|\bfluid\b/iu.test(
      name,
    )
  )
    return null;
  // A range, fraction or nutrient claim is not a net package weight.
  if (
    /\d\s*(?:[-–—/,]|to)\s*\.?\d|[¼½¾⅐-⅞]|\d\s*(?:g|grams?)\s*(?:of\s+)?(?:protein|sugars?|fiber|carbs?|fat|per\b)/iu.test(
      name,
    )
  )
    return null;
  if (/\bservings?\b/iu.test(name)) return null;
  const matches = [
    ...name.matchAll(
      /(?<![\w.])(\d+(?:\.\d+)?|\.\d+)\s*(kg|kilograms?|g|grams?|oz|ounces?|lbs?|pounds?)\b/giu,
    ),
  ];
  if (matches.length !== 1) return null;
  const [, amountText, rawUnit] = matches[0]!;
  const value = Number(amountText);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unitText = rawUnit!.toLowerCase();
  const unit =
    unitText === "kg" || unitText.startsWith("kilo")
      ? "kg"
      : unitText === "g" || unitText.startsWith("gram")
        ? "g"
        : unitText.startsWith("lb") || unitText.startsWith("pound")
          ? "lb"
          : "oz";
  return { value, unit };
}

const MAX_PRODUCTS_PER_PASS = 100;
export const NUTRITION_NEXT_ITEM_RULE = `Scans up to ${MAX_PRODUCTS_PER_PASS} food products per pass; recipe nutrition updates as linked food products complete.`;
const MAX_PRODUCTS_PER_BATCH = 20;
const MAX_GROUPS_PER_PASS = 3;

type CatalogCursor = { priority: number; id: string; today: string };
const MAX_CATALOG_PAGE = 20;
type CatalogFoodLookup = FoodLookup & { suggestForProduct: SuggestForProduct };

async function candidateRows(
  db: Database,
  catalog?: { after?: CatalogCursor; limit: number; party?: string },
) {
  const database = getDb(db);
  const today = catalog?.after?.today ?? createIntakeClock().today;
  const recentLoggedWindow = (
    intentColumn:
      | typeof mealRecipePortion.intakeIntent
      | typeof mealFoodEntry.intakeIntent,
  ) =>
    and(
      gte(meal.date, shiftPlainDate(today, -89)),
      or(
        lt(meal.date, today),
        and(eq(meal.date, today), eq(intentColumn, "logged")),
      ),
      sql`${intentColumn} IS DISTINCT FROM ${mealIntakeIntent.enum.skipped}`,
    );
  const recentRecipeUse = database
    .select({ id: mealRecipePortion.id })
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
    .innerJoin(
      recipeSection,
      and(eq(recipeSection.recipeId, recipe.id), notDeleted(recipeSection)),
    )
    .innerJoin(
      recipeSectionIngredient,
      and(
        eq(recipeSectionIngredient.recipeSectionId, recipeSection.id),
        eq(recipeSectionIngredient.ingredientId, ingredient.id),
        notDeleted(recipeSectionIngredient),
      ),
    )
    .where(
      and(
        notDeleted(mealRecipePortion),
        recentLoggedWindow(mealRecipePortion.intakeIntent),
      ),
    );
  const recentEntry = (includeIngredient: boolean) =>
    database
      .select({ id: mealFoodEntry.id })
      .from(mealFoodEntry)
      .innerJoin(meal, and(eq(meal.id, mealFoodEntry.mealId), notDeleted(meal)))
      .where(
        and(
          notDeleted(mealFoodEntry),
          includeIngredient
            ? or(
                eq(mealFoodEntry.productId, product.id),
                eq(mealFoodEntry.ingredientId, ingredient.id),
              )
            : eq(mealFoodEntry.productId, product.id),
          recentLoggedWindow(mealFoodEntry.intakeIntent),
        ),
      );
  const packageMapping = database
    .select({ id: productUnitMappings.id })
    .from(productUnitMappings)
    .where(
      and(
        eq(productUnitMappings.productId, product.id),
        notDeleted(productUnitMappings),
        sql`${productUnitMappings.aValue} > 0 AND ${productUnitMappings.bValue} > 0`,
        sql`(lower(${productUnitMappings.aUnit}) IN (${sql.join(
          COUNT_UNITS.map((unit) => sql`${unit}`),
          sql`, `,
        )}) OR lower(${productUnitMappings.bUnit}) IN (${sql.join(
          COUNT_UNITS.map((unit) => sql`${unit}`),
          sql`, `,
        )}))`,
      ),
    );
  const hasLabel = exists(
    database
      .select({ id: entityAttachment.imageId })
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, product.id),
          eq(entityAttachment.purpose, "label"),
          notDeleted(entityAttachment),
        ),
      ),
  );
  const recentIngredientUse = or(
    exists(recentRecipeUse),
    exists(recentEntry(true)),
  )!;
  const stocked = database
    .select({ id: inventoryEntry.id })
    .from(inventoryEntry)
    .where(
      and(
        eq(inventoryEntry.productId, product.id),
        notDeleted(inventoryEntry),
        sql`${inventoryEntry.amountValue} > 0`,
      ),
    );
  const recipeUse = database
    .select({ id: recipeSectionIngredient.id })
    .from(recipeSectionIngredient)
    .innerJoin(
      recipeSection,
      and(
        eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
        notDeleted(recipeSection),
      ),
    )
    .innerJoin(
      recipe,
      and(eq(recipe.id, recipeSection.recipeId), notDeleted(recipe)),
    )
    .where(
      and(
        eq(recipeSectionIngredient.ingredientId, ingredient.id),
        notDeleted(recipeSectionIngredient),
      ),
    );
  // Ingredient use alone does not tell us which package was used.
  const recentProductUse = or(
    exists(recentEntry(false)),
    and(exists(stocked), recentIngredientUse),
  )!;
  // Count logged days, not entries or servings. A recipe or a related
  // ingredient alone never proves which package was eaten.
  const recurring = inArray(
    product.id,
    database
      .select({ id: mealFoodEntry.productId })
      .from(mealFoodEntry)
      .innerJoin(meal, and(eq(meal.id, mealFoodEntry.mealId), notDeleted(meal)))
      .where(
        and(
          notDeleted(mealFoodEntry),
          eq(mealFoodEntry.intakeIntent, "logged"),
          sql`${mealFoodEntry.productId} IS NOT NULL`,
          gte(meal.date, shiftPlainDate(today, -364)),
          lt(meal.date, today),
        ),
      )
      .groupBy(mealFoodEntry.productId)
      .having(sql`count(distinct ${meal.date}) >= 2`),
  );
  const visibility = catalogEvidence(catalog?.party);
  const acquiredAgain = catalog?.party
    ? sql`${product.id} in (with ${sql.join(
        visibility.ctes.map(
          (cte) => sql`${sql.identifier(cte.name)} AS (${cte.sql})`,
        ),
        sql`, `,
      )} select catalog.id from "Product" catalog where catalog."ingredientId" IS NOT NULL AND ${notDeleted("catalog")} AND ${isRecurringProduct(sql`catalog.id`, visibility.visiblePurchase)} )`
    : sql`false`;
  const priority = sql<number>`CAST(CASE
    WHEN ${recentProductUse} THEN 0 WHEN ${exists(stocked)} OR ${recurring} OR ${acquiredAgain} THEN 1
    WHEN ${exists(recipeUse)} THEN 2 ELSE 3 END AS integer)`;
  const cursor = catalog?.after;
  const rows = await database
    .select({
      ingredientId: ingredient.shortcode,
      ingredientName: ingredient.name,
      fdc: product.fdc_id,
      hasLabelNutrition: sql<boolean>`${product.labelNutrition} IS NOT NULL`,
      rowId: product.id,
      hasMapping: exists(packageMapping),
      needsLabel: sql<boolean>`${product.labelNutrition} IS NULL AND ${hasLabel}`,
      productId: product.shortcode,
      name: product.name,
      recurringMeals: catalog ? recurring : sql<boolean>`false`,
      stocked: catalog ? exists(stocked) : sql<boolean>`false`,
      priority: catalog ? priority : sql<number>`0`,
      ingredientRowId: ingredient.id,
    })
    .from(product)
    .innerJoin(
      ingredient,
      and(eq(ingredient.id, product.ingredientId), notDeleted(ingredient)),
    )
    .where(
      and(
        notDeleted(product),
        catalog
          ? cursor &&
              sql`(${priority}, ${product.shortcode}) > (${cursor.priority}, ${cursor.id})`
          : and(
              recentIngredientUse,
              or(
                and(notExists(packageMapping), sql`${product.name} ~ '[0-9]'`),
                isNull(product.labelNutrition),
              ),
            ),
      ),
    )
    .orderBy(
      ...(catalog
        ? [asc(priority), asc(product.shortcode)]
        : // Rotate the automatic window so ambiguous catalog rows cannot monopolize it.
          [
            sql`md5(${ingredient.shortcode} || ${today})`,
            asc(product.shortcode),
          ]),
    )
    .limit(catalog ? catalog.limit + 1 : MAX_PRODUCTS_PER_PASS);
  return { rows, today };
}

type CandidateRow = Awaited<ReturnType<typeof candidateRows>>["rows"][number];

async function proposalsForRows(
  db: Database,
  rows: CandidateRow[],
  usda: FoodLookup,
  suggestForProduct?: SuggestForProduct,
) {
  const labels = await labelEvidence(
    db,
    rows.filter((r) => r.needsLabel).map((r) => r.rowId),
  );
  const suggestions = await discoverFoods(
    db,
    rows.filter(
      (row) =>
        !row.hasLabelNutrition && (suggestForProduct || !labels.has(row.rowId)),
    ),
    usda,
    { foundation: Boolean(suggestForProduct) },
  );
  const changes = new Map<ProductId, Repair["products"][number]>();
  const conflicts = new Map<ProductId, number[]>();
  const proposedServings = new Map<
    ProductId,
    { basis: string; source: "label" | "USDA link" | "standalone" }
  >();
  for (const row of rows) {
    const packageAmount = row.hasMapping ? null : singlePackageAmount(row.name);
    const photo = labels.get(row.rowId);
    let suggestion = suggestions.get(row.rowId);
    if (
      suggestForProduct &&
      !row.fdc &&
      !row.hasLabelNutrition &&
      !suggestion?.fdcId
    ) {
      const branded = await reviewBrandedFood(
        db,
        row,
        suggestForProduct,
        photo,
      );
      if (branded?.conflict) conflicts.set(row.rowId, branded.conflict);
      else if (branded?.fdcId) suggestion = branded;
    }
    // The package label takes precedence over a generic proxy. A verified
    // barcode or an evidence-backed branded link can be reviewed as a link.
    const label =
      suggestion?.source.startsWith("USDA barcode match") ||
      suggestion?.source.startsWith(BRANDED_REVIEW_PREFIX)
        ? undefined
        : photo;
    if (label) suggestion = undefined;
    if (!packageAmount && !label && !suggestion) continue;
    const servingGrams = label?.servingGrams ?? suggestion?.servingGrams;
    if (servingGrams)
      proposedServings.set(row.rowId, {
        basis: formatServingSize(servingGrams),
        source: label ? "label" : "standalone",
      });
    else if (suggestion?.servingFromLink)
      proposedServings.set(row.rowId, {
        basis: suggestion.servingFromLink,
        source: "USDA link",
      });
    changes.set(row.rowId, {
      id: parseShortcodeFor("product", row.productId),
      ...(suggestion?.fdcId ? { fdcId: suggestion.fdcId } : {}),
      ...(suggestion?.servingGrams
        ? { servingGrams: suggestion.servingGrams }
        : {}),
      source: [
        suggestion?.source,
        packageAmount
          ? `Stored product title: “${row.name}”. Verify the single package net weight before approving.`
          : null,
        label?.source,
      ]
        .filter(Boolean)
        .join(" · "),
      ...(packageAmount ? { packageAmount } : {}),
      ...(label ? { label } : {}),
    });
  }
  return { changes, conflicts, proposedServings };
}

/** Stage bounded evidence-only proposals for recently eaten ingredients. */
export async function discoverNutritionRepairs(db: Database, usda: FoodLookup) {
  const { rows } = await candidateRows(db);
  const { changes } = await proposalsForRows(db, rows, usda);
  const groups = new Map<string, Repair["products"]>();
  for (const row of rows) {
    const change = changes.get(row.rowId);
    if (!change) continue;
    const group = groups.get(row.ingredientId) ?? [];
    group.push(change);
    groups.set(row.ingredientId, group);
  }
  let staged = 0;
  for (const [ingredientId, products] of groups) {
    let groupStaged = false;
    for (
      let offset = 0;
      offset < products.length;
      offset += MAX_PRODUCTS_PER_BATCH
    ) {
      const result = await stageNutritionRepair(
        db,
        {
          ingredientId: parseShortcodeFor("ingredient", ingredientId),
          products: products.slice(offset, offset + MAX_PRODUCTS_PER_BATCH),
        },
        usda,
      );
      groupStaged ||= result.staged;
    }
    if (groupStaged) staged += 1;
    if (staged >= MAX_GROUPS_PER_PASS) break;
  }
  return { considered: rows.length, staged };
}

/**
 * Read a bounded slice of every live ingredient-linked product. Feed nextBatch
 * into the next call to continue. Restart after changes to catalog membership
 * or use, since pages do not share a database snapshot.
 */
export async function previewNutritionCatalogPage(
  db: Database,
  usda: CatalogFoodLookup,
  options: { after?: CatalogCursor; batchSize?: number; party?: string } = {},
) {
  const limit = options.batchSize ?? MAX_CATALOG_PAGE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CATALOG_PAGE)
    throw new RangeError(
      `Catalog page size must be between 1 and ${MAX_CATALOG_PAGE}`,
    );
  const { rows: window, today } = await candidateRows(db, {
    after: options.after,
    party: options.party,
    limit,
  });
  const rows = window.slice(0, limit);
  const { changes, conflicts, proposedServings } = await proposalsForRows(
    db,
    rows,
    usda,
    (productId) => usda.suggestForProduct(productId),
  );
  const stored = await loadStoredNutritionProducts(db, {
    productIds: rows.map((row) => row.rowId),
  });
  const foods = new Map(stored.map((food) => [food.rowId, food]));
  const groups = new Map<string, CandidateRow[]>();
  for (const row of rows) {
    const group = groups.get(row.ingredientId) ?? [];
    group.push(row);
    groups.set(row.ingredientId, group);
  }
  const ingredients = [];
  for (const group of groups.values()) {
    const first = group[0]!;
    const products = group.map((row) => {
      const food = foods.get(row.rowId);
      const grams = food && productServingGrams(food);
      const existingServing = grams
        ? formatServingSize(grams)
        : food?.food
          ? servingText(food.food)
          : null;
      const change = changes.get(row.rowId);
      const candidateFdcIds = conflicts.get(row.rowId) ?? [];
      const inUse = row.priority === 0;
      return {
        id: parseShortcodeFor("product", row.productId),
        rowId: row.rowId,
        name: row.name,
        use:
          (
            [
              "recent meals",
              row.stocked
                ? "in stock"
                : row.recurringMeals
                  ? "recurring meals"
                  : "repeat purchases",
              "used in recipes",
              "inactive",
            ] as const
          )[row.priority] ?? "inactive",
        existingServing,
        namedPortionCount: food?.food
          ? wasm.food_portion_options(toWFoodInput(food.food)).length
          : 0,
        proposedServing: proposedServings.get(row.rowId) ?? null,
        change,
        deliberateSelection: Boolean(
          change?.fdcId &&
          (row.fdc || change.source.startsWith(BRANDED_REVIEW_PREFIX)),
        ),
        candidateFdcIds,
        requestPackageLabel:
          inUse && !change?.label && candidateFdcIds.length > 0,
        gaps: [
          !food?.labelNutrition &&
          !Object.keys(food?.food?.nutritionInfo.nutrientsPer100 ?? {}).length
            ? row.fdc
              ? "Linked USDA nutrition unavailable"
              : "Missing nutrition source"
            : null,
          !existingServing ? "Missing confirmed serving conversion" : null,
          !food || !hasPackageWeight(food)
            ? "Missing package weight conversion"
            : null,
          candidateFdcIds.length > 0
            ? "Branded candidate needs matching package evidence"
            : null,
        ].filter((gap): gap is string => gap !== null),
      };
    });
    ingredients.push({
      ingredientId: parseShortcodeFor("ingredient", first.ingredientId),
      ingredientRowId: first.ingredientRowId,
      ingredientName: first.ingredientName,
      products,
      ...(products.some((entry) => entry.change || entry.requestPackageLabel)
        ? await nutritionImpact(
            db,
            first.ingredientRowId,
            group.map((row) => row.rowId),
          )
        : { recipes: [], portions: [] }),
    });
  }
  const last = rows.at(-1);
  return {
    revision: await sha256Hex(JSON.stringify(ingredients)),
    considered: rows.length,
    ingredients,
    nextBatch:
      window.length > limit && last
        ? {
            priority: last.priority,
            id: parseShortcodeFor("product", last.productId),
            today,
          }
        : null,
  };
}

type CatalogIngredient = Awaited<
  ReturnType<typeof previewNutritionCatalogPage>
>["ingredients"][number];

const labelQuestionProduct = z.object({
  id: productShortcode,
  name: z.string(),
  candidateFdcIds: z.array(fdcId).min(1),
});
const labelQuestionProducts = z.array(labelQuestionProduct);
const labelPrompt = "Add the current package label for ";

async function stagePackageLabelQuestion(
  db: Database,
  group: CatalogIngredient,
) {
  return withMoneyLock(db, async (tx) => {
    const clusterKey = `nutrition-label-conflict:${group.ingredientId}`;
    const existing = await repositoryQueries(tx)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.clusterKey, clusterKey));
    const grouped = existing.filter(
      (row) => row.primaryEntity === "ingredient",
    );
    const open = grouped.find((row) => row.status === "open");
    const reviewed = new Set<string>();
    const pending = new Map<string, z.infer<typeof labelQuestionProduct>>();
    const supersededKeys: string[] = [];
    for (const row of existing) {
      if (row.metadata?.superseded === true) continue;
      if (row.primaryEntity === "ingredient") {
        const products = labelQuestionProducts.safeParse(
          row.metadata?.products,
        );
        for (const entry of products.data ?? []) {
          if (row.status === "open") pending.set(entry.id, entry);
          else reviewed.add(entry.id);
        }
      } else if (row.status !== "open") {
        reviewed.add(row.primaryShortcode);
      } else {
        const entry = labelQuestionProduct.safeParse({
          id: row.primaryShortcode,
          name: row.prompt.replace(labelPrompt, ""),
          candidateFdcIds: row.metadata?.candidateFdcIds,
        });
        if (!entry.success) continue;
        pending.set(entry.data.id, entry.data);
        supersededKeys.push(row.dedupeKey);
      }
    }
    // Only the products on this page have fresh evidence. Keep other packages
    // in the question until a later page can confirm their status.
    for (const entry of group.products) {
      pending.delete(entry.id);
      if (entry.requestPackageLabel)
        pending.set(entry.id, {
          id: entry.id,
          name: entry.name,
          candidateFdcIds: entry.candidateFdcIds,
        });
    }
    for (const id of reviewed) pending.delete(id);
    const products = [...pending.values()].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    const prompt =
      (products.length === 1
        ? labelPrompt
        : "Add current package labels for ") +
      products.map((entry) => entry.name).join(", ");
    const openProducts = labelQuestionProducts.safeParse(
      open?.metadata?.products,
    );
    let created = false;
    if (!products.length) {
      if (open) supersededKeys.push(open.dedupeKey);
    } else if (
      !open ||
      open.prompt !== prompt ||
      JSON.stringify(openProducts.data) !== JSON.stringify(products)
    ) {
      const result = await upsertNeedsYouQuestion(tx, {
        clusterKey,
        dedupeKey: open?.dedupeKey ?? `${clusterKey}:${grouped.length}`,
        kind: "triage_decision",
        primaryEntity: "ingredient",
        primaryEntityId: group.ingredientRowId,
        primaryShortcode: group.ingredientId,
        prompt,
        metadata: { products },
        actions: [
          {
            kind: "dismiss",
            label: "Dismiss question",
            id:
              "dismiss-" +
              (await sha256Hex(JSON.stringify(products))).slice(0, 24),
            payload: {},
          },
        ],
      });
      created = !open && Boolean(result);
    }
    if (supersededKeys.length)
      await repositoryQueries(tx)
        .update(needsYouQuestion)
        .set({
          status: "dismissed",
          metadata: sql`coalesce(${needsYouQuestion.metadata}, '{}'::jsonb) || '{"superseded":true}'::jsonb`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(needsYouQuestion.status, "open"),
            inArray(needsYouQuestion.dedupeKey, supersededKeys),
          ),
        );
    return created;
  });
}

/** Explicitly open optional reviews from one freshly read catalog page. */
export async function stageNutritionCatalogPage(
  db: Database,
  usda: CatalogFoodLookup,
  options: NonNullable<Parameters<typeof previewNutritionCatalogPage>[2]> & {
    revision: string;
  },
) {
  const page = await previewNutritionCatalogPage(db, usda, options);
  if (page.revision !== options.revision)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Nutrition evidence changed. Preview the catalog page again.",
    );
  let staged = 0;
  let labelQuestions = 0;
  for (const group of page.ingredients) {
    const products = group.products.flatMap((entry) => entry.change ?? []);
    if (
      products.length &&
      (
        await stageNutritionRepair(
          db,
          {
            ingredientId: group.ingredientId,
            products,
          },
          usda,
        )
      ).staged
    )
      staged++;
    if (await stagePackageLabelQuestion(db, group)) labelQuestions++;
  }
  return {
    considered: page.considered,
    nextBatch: page.nextBatch,
    staged,
    labelQuestions,
  };
}
