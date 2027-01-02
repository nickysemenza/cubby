import type { ActorContext } from "@cubby/schemas/context";
import type {
  IngredientId,
  ProductId,
  RecipeId,
} from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray } from "drizzle-orm";
import { isEqual } from "es-toolkit";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ingredient,
  product,
  productUnitMappings,
  recipe,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
  writeReceipt,
  writeReceiptEntry,
} from "~/server/db/schema";

import {
  FOOD_EDIT_UNDO_SECTION,
  FOOD_EDIT_UNDO_TABLE,
  FOOD_EDIT_UNDO_VERSION,
  formatIngredientEditSummary,
  formatProductEditSummary,
  formatRecipeEditSummary,
  INGREDIENT_FOOD_UNDO_FIELDS,
  pickRecipeLineColumns,
  PRODUCT_FOOD_UNDO_FIELDS,
  type FoodEditUndoEntryPayload,
  type IngredientFoodFieldsSnapshot,
  type IngredientFoodUndoField,
  type ProductFoodFieldsSnapshot,
  type ProductFoodUndoField,
  type RecipeLineUndoSnapshot,
  type RecipeOptionUndoSnapshot,
  type RecipeScalarUndoSnapshot,
  type RecipeSectionUndoSnapshot,
  type RecipeUndoSnapshot,
  type StoredUnitMappingSnapshot,
} from "./food-edit-undo-types";

const canonicalizeUnitMappings = (
  rows: readonly StoredUnitMappingSnapshot[],
): StoredUnitMappingSnapshot[] =>
  [...rows]
    .map((row) => ({
      id: row.id,
      aValue: row.aValue,
      aUnit: row.aUnit,
      bValue: row.bValue,
      bUnit: row.bUnit,
      source: row.source ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

export async function readProductUnitMappingSnapshot(
  db: Database | DrizzleTransaction,
  productId: ProductId,
): Promise<StoredUnitMappingSnapshot[]> {
  const rows = await unwrapDb(db)
    .select({
      id: productUnitMappings.id,
      aValue: productUnitMappings.aValue,
      aUnit: productUnitMappings.aUnit,
      bValue: productUnitMappings.bValue,
      bUnit: productUnitMappings.bUnit,
      source: productUnitMappings.source,
    })
    .from(productUnitMappings)
    .where(
      and(
        eq(productUnitMappings.productId, productId),
        notDeleted(productUnitMappings),
      ),
    )
    .orderBy(asc(productUnitMappings.id));
  return canonicalizeUnitMappings(rows);
}

const pickRecipeScalar = (
  row: typeof recipe.$inferSelect,
): RecipeScalarUndoSnapshot => ({
  name: row.name,
  sourceType: row.sourceType,
  sourceUrl: row.sourceUrl,
  sourceLabel: row.sourceLabel,
  cookbookId: row.cookbookId,
  cookbookSourceRecipeId: row.cookbookSourceRecipeId,
  cookbookExtractionRevision: row.cookbookExtractionRevision,
  yield: row.yield,
  servings: row.servings,
  tags: [...row.tags],
  notes: row.notes,
  isStaple: row.isStaple,
  forkedFromRecipeId: row.forkedFromRecipeId,
  defaultSubstituteIngredientId: row.defaultSubstituteIngredientId,
  activeMinutes: row.activeMinutes,
  totalMinutes: row.totalMinutes,
  meta: row.meta,
});

export async function readRecipeUndoSnapshot(
  db: Database | DrizzleTransaction,
  recipeId: RecipeId,
): Promise<RecipeUndoSnapshot | null> {
  const client = unwrapDb(db);
  const [recipeRow] = await client
    .select()
    .from(recipe)
    .where(and(eq(recipe.id, recipeId), notDeleted(recipe)))
    .limit(1);
  if (!recipeRow) return null;

  const sections = await client
    .select()
    .from(recipeSection)
    .where(and(eq(recipeSection.recipeId, recipeId), notDeleted(recipeSection)))
    .orderBy(asc(recipeSection.sortOrder), asc(recipeSection.id));

  const sectionIds = sections.map((section) => section.id);
  const lines =
    sectionIds.length > 0
      ? await client
          .select()
          .from(recipeSectionIngredient)
          .where(
            and(
              inArray(recipeSectionIngredient.recipeSectionId, sectionIds),
              notDeleted(recipeSectionIngredient),
            ),
          )
          .orderBy(
            asc(recipeSectionIngredient.sortOrder),
            asc(recipeSectionIngredient.id),
          )
      : [];

  const options = lines.length
    ? await client
        .select()
        .from(recipeSectionIngredientOption)
        .where(
          and(
            inArray(
              recipeSectionIngredientOption.recipeSectionIngredientId,
              lines.map(({ id }) => id),
            ),
            notDeleted(recipeSectionIngredientOption),
          ),
        )
        .orderBy(
          asc(recipeSectionIngredientOption.sortOrder),
          asc(recipeSectionIngredientOption.id),
        )
    : [];

  const optionsByLine = new Map<string, RecipeOptionUndoSnapshot[]>();
  for (const opt of options) {
    const bucket = optionsByLine.get(opt.recipeSectionIngredientId) ?? [];
    bucket.push({
      id: opt.id,
      sortOrder: opt.sortOrder,
      ingredientId: opt.ingredientId,
      subRecipeId: opt.subRecipeId,
      amounts: opt.amounts,
      quantity: opt.quantity,
      modifier: opt.modifier,
      createdAt: opt.createdAt.toISOString(),
    });
    optionsByLine.set(opt.recipeSectionIngredientId, bucket);
  }

  const linesBySection = new Map<string, RecipeLineUndoSnapshot[]>();
  for (const line of lines) {
    const bucket = linesBySection.get(line.recipeSectionId) ?? [];
    bucket.push({
      id: line.id,
      ...pickRecipeLineColumns(line),
      createdAt: line.createdAt.toISOString(),
      options: optionsByLine.get(line.id) ?? [],
    });
    linesBySection.set(line.recipeSectionId, bucket);
  }

  const sectionSnapshots: RecipeSectionUndoSnapshot[] = sections.map(
    (section) => ({
      id: section.id,
      name: section.name,
      sortOrder: section.sortOrder,
      createdAt: section.createdAt.toISOString(),
      instructions: section.instructions,
      ingredients: linesBySection.get(section.id) ?? [],
    }),
  );

  return {
    recipe: pickRecipeScalar(recipeRow),
    sections: sectionSnapshots,
  };
}

async function insertFoodEditUndoReceipt(
  tx: DrizzleTransaction,
  actor: ActorContext,
  payload: FoodEditUndoEntryPayload,
): Promise<string> {
  const receiptId = crypto.randomUUID();
  const now = new Date();
  await unwrapDb(tx).insert(writeReceipt).values({
    id: receiptId,
    recorderVersion: FOOD_EDIT_UNDO_VERSION,
    createdAt: now,
    sealedAt: now,
    undoneAt: null,
    parentReceiptId: null,
    section: FOOD_EDIT_UNDO_SECTION,
    entityKind: payload.entityKind,
    survivorId: payload.entityId,
    donorIds: null,
    entryCount: 1,
    referenceDigest: null,
    sealedDecisions: null,
    undoDecisionLinks: null,
    actorKind: actor.channel,
    actorId: actor.userId,
  });

  const meta = {
    version: payload.version,
    entityKind: payload.entityKind,
    entityId: payload.entityId,
    changedFields: payload.changedFields,
    summary: payload.summary,
    auditLogId: payload.auditLogId,
  };

  await unwrapDb(tx)
    .insert(writeReceiptEntry)
    .values({
      receiptId,
      tableName: FOOD_EDIT_UNDO_TABLE,
      pk: {
        entityKind: payload.entityKind,
        entityId: payload.entityId,
        version: payload.version,
      },
      op: "UPDATE",
      before: { ...meta, snapshot: payload.before },
      after: { ...meta, snapshot: payload.after },
    });

  return receiptId;
}

export async function recordProductFoodEditReceipt(
  tx: DrizzleTransaction,
  actor: ActorContext,
  input: {
    productId: ProductId;
    beforeRow: Pick<
      typeof product.$inferSelect,
      "labelNutrition" | "fdc_id" | "ingredientId"
    >;
    afterRow: Pick<
      typeof product.$inferSelect,
      "labelNutrition" | "fdc_id" | "ingredientId"
    >;
    beforeUnitMappings?: StoredUnitMappingSnapshot[];
    afterUnitMappings?: StoredUnitMappingSnapshot[];
    auditLogId?: string | null;
  },
): Promise<string | null> {
  const before: ProductFoodFieldsSnapshot = {};
  const after: ProductFoodFieldsSnapshot = {};
  const changedFields: ProductFoodUndoField[] = [];

  for (const field of PRODUCT_FOOD_UNDO_FIELDS) {
    if (field === "unitMappings") {
      if (
        input.beforeUnitMappings !== undefined &&
        input.afterUnitMappings !== undefined
      ) {
        const beforeNorm = canonicalizeUnitMappings(input.beforeUnitMappings);
        const afterNorm = canonicalizeUnitMappings(input.afterUnitMappings);
        if (!isEqual(beforeNorm, afterNorm)) {
          before.unitMappings = beforeNorm;
          after.unitMappings = afterNorm;
          changedFields.push("unitMappings");
        }
      }
      continue;
    }
    const prev = input.beforeRow[field];
    const next = input.afterRow[field];
    if (!isEqual(prev, next)) {
      if (field === "labelNutrition") {
        before.labelNutrition = input.beforeRow.labelNutrition;
        after.labelNutrition = input.afterRow.labelNutrition;
      } else if (field === "fdc_id") {
        before.fdc_id = input.beforeRow.fdc_id;
        after.fdc_id = input.afterRow.fdc_id;
      } else {
        before.ingredientId = input.beforeRow.ingredientId;
        after.ingredientId = input.afterRow.ingredientId;
      }
      changedFields.push(field);
    }
  }

  if (changedFields.length === 0) return null;

  return insertFoodEditUndoReceipt(tx, actor, {
    version: FOOD_EDIT_UNDO_VERSION,
    entityKind: "product",
    entityId: input.productId,
    changedFields,
    summary: formatProductEditSummary(changedFields, before, after),
    auditLogId: input.auditLogId ?? null,
    before,
    after,
  });
}

export async function recordIngredientFoodEditReceipt(
  tx: DrizzleTransaction,
  actor: ActorContext,
  input: {
    ingredientId: IngredientId;
    beforeRow: Pick<
      typeof ingredient.$inferSelect,
      | "derivedFromIngredientId"
      | "yieldFactor"
      | "nutritionMode"
      | "derivedPart"
      | "naKinds"
    >;
    afterRow: Pick<
      typeof ingredient.$inferSelect,
      | "derivedFromIngredientId"
      | "yieldFactor"
      | "nutritionMode"
      | "derivedPart"
      | "naKinds"
    >;
    auditLogId?: string | null;
  },
): Promise<string | null> {
  const before: IngredientFoodFieldsSnapshot = {};
  const after: IngredientFoodFieldsSnapshot = {};
  const changedFields: IngredientFoodUndoField[] = [];

  for (const field of INGREDIENT_FOOD_UNDO_FIELDS) {
    const prev = input.beforeRow[field];
    const next = input.afterRow[field];
    if (!isEqual(prev, next)) {
      if (field === "derivedFromIngredientId") {
        before.derivedFromIngredientId =
          input.beforeRow.derivedFromIngredientId;
        after.derivedFromIngredientId = input.afterRow.derivedFromIngredientId;
      } else if (field === "yieldFactor") {
        before.yieldFactor = input.beforeRow.yieldFactor;
        after.yieldFactor = input.afterRow.yieldFactor;
      } else if (field === "nutritionMode") {
        before.nutritionMode = input.beforeRow.nutritionMode;
        after.nutritionMode = input.afterRow.nutritionMode;
      } else if (field === "derivedPart") {
        before.derivedPart = input.beforeRow.derivedPart;
        after.derivedPart = input.afterRow.derivedPart;
      } else {
        before.naKinds = [...input.beforeRow.naKinds];
        after.naKinds = [...input.afterRow.naKinds];
      }
      changedFields.push(field);
    }
  }

  if (changedFields.length === 0) return null;

  return insertFoodEditUndoReceipt(tx, actor, {
    version: FOOD_EDIT_UNDO_VERSION,
    entityKind: "ingredient",
    entityId: input.ingredientId,
    changedFields,
    summary: formatIngredientEditSummary(changedFields),
    auditLogId: input.auditLogId ?? null,
    before,
    after,
  });
}

function recipeChangedFields(
  before: RecipeUndoSnapshot,
  after: RecipeUndoSnapshot,
): string[] {
  const fields: string[] = [];
  for (const key of Object.keys(
    before.recipe,
  ) as (keyof RecipeScalarUndoSnapshot)[]) {
    if (!isEqual(before.recipe[key], after.recipe[key])) fields.push(key);
  }
  const beforeSteps = before.sections.map((section) => ({
    id: section.id,
    name: section.name,
    sortOrder: section.sortOrder,
    instructions: section.instructions,
  }));
  const afterSteps = after.sections.map((section) => ({
    id: section.id,
    name: section.name,
    sortOrder: section.sortOrder,
    instructions: section.instructions,
  }));
  if (!isEqual(beforeSteps, afterSteps)) fields.push("instructions");

  const beforeIngredients = before.sections.map((section) => ({
    id: section.id,
    ingredients: section.ingredients,
  }));
  const afterIngredients = after.sections.map((section) => ({
    id: section.id,
    ingredients: section.ingredients,
  }));
  if (!isEqual(beforeIngredients, afterIngredients)) fields.push("ingredients");

  return fields;
}

export async function recordRecipeFoodEditReceipt(
  tx: DrizzleTransaction,
  actor: ActorContext,
  input: {
    recipeId: RecipeId;
    before: RecipeUndoSnapshot;
    after: RecipeUndoSnapshot;
    auditLogId?: string | null;
  },
): Promise<string | null> {
  const changedFields = recipeChangedFields(input.before, input.after);
  if (changedFields.length === 0) return null;

  return insertFoodEditUndoReceipt(tx, actor, {
    version: FOOD_EDIT_UNDO_VERSION,
    entityKind: "recipe",
    entityId: input.recipeId,
    changedFields,
    summary: formatRecipeEditSummary(changedFields, input.before, input.after),
    auditLogId: input.auditLogId ?? null,
    before: input.before,
    after: input.after,
  });
}
