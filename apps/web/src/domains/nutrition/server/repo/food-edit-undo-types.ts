import type {
  Amount,
  DerivedNutritionMode,
  DerivedPart,
  IngredientApplicabilityKey,
} from "@cubby/schemas/codec";
import { FOOD_EDIT_UNDO_SECTION } from "@cubby/schemas/food-edit-undo";
import type {
  CookbookId,
  IngredientId,
  ProductId,
  RecipeId,
} from "@cubby/schemas/identifiers";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import type {
  DensityQualifier,
  IngredientUsage,
  ItemsRelation,
  RecipeDecisions,
  RecipeStoredMeta,
  RecipeYield,
  StoredIngredientQuantity,
  StoredParseQuality,
  StoredRecipeInstruction,
} from "@cubby/schemas/recipe-shared";
import { z } from "zod";

export { FOOD_EDIT_UNDO_SECTION };
export const FOOD_EDIT_UNDO_TABLE = "FoodEditUndoReceipt" as const;
export const FOOD_EDIT_UNDO_VERSION = 1 as const;
export const FOOD_EDIT_UNDO_AUDIT_FIELD = "undoneFoodEditReceiptId" as const;

export type FoodEditEntityKind = "product" | "ingredient" | "recipe";

export const PRODUCT_FOOD_UNDO_FIELDS = [
  "labelNutrition",
  "fdc_id",
  "ingredientId",
  "unitMappings",
] as const;
export type ProductFoodUndoField = (typeof PRODUCT_FOOD_UNDO_FIELDS)[number];

export const INGREDIENT_FOOD_UNDO_FIELDS = [
  "derivedFromIngredientId",
  "yieldFactor",
  "nutritionMode",
  "derivedPart",
  "naKinds",
] as const;
export type IngredientFoodUndoField =
  (typeof INGREDIENT_FOOD_UNDO_FIELDS)[number];

export type StoredUnitMappingSnapshot = {
  id: string;
  aValue: number;
  aUnit: string;
  bValue: number;
  bUnit: string;
  source: string | null;
};

export type ProductFoodFieldsSnapshot = {
  labelNutrition?: ProductLabelNutrition | null;
  fdc_id?: number | null;
  ingredientId?: IngredientId | null;
  unitMappings?: StoredUnitMappingSnapshot[];
};

export type IngredientFoodFieldsSnapshot = {
  derivedFromIngredientId?: IngredientId | null;
  yieldFactor?: number | null;
  nutritionMode?: DerivedNutritionMode | null;
  derivedPart?: DerivedPart | null;
  naKinds?: IngredientApplicabilityKey[];
};

export type RecipeOptionUndoSnapshot = {
  id: string;
  sortOrder: number;
  ingredientId: IngredientId | null;
  subRecipeId: RecipeId | null;
  amounts: Amount[];
  quantity: StoredIngredientQuantity | null;
  modifier: string | null;
  createdAt?: string;
};

export type RecipeLineUndoSnapshot = {
  id: string;
  ingredientId: IngredientId | null;
  subRecipeId: RecipeId | null;
  amounts: Amount[];
  rawLine: string | null;
  modifier: string | null;
  parserVersion: string | null;
  optional: boolean;
  usage: IngredientUsage | null;
  form: string | null;
  densityQualifier: DensityQualifier | null;
  itemsRelation: ItemsRelation | null;
  quantity: StoredIngredientQuantity | null;
  parseQuality: StoredParseQuality | null;
  retainedFraction: number | null;
  sortOrder: number | null;
  createdAt?: string;
  options: RecipeOptionUndoSnapshot[];
};

export function pickRecipeLineColumns<
  T extends Omit<RecipeLineUndoSnapshot, "id" | "options" | "createdAt">,
>(line: T): Omit<RecipeLineUndoSnapshot, "id" | "options" | "createdAt"> {
  return {
    ingredientId: line.ingredientId,
    subRecipeId: line.subRecipeId,
    amounts: line.amounts,
    rawLine: line.rawLine,
    modifier: line.modifier,
    parserVersion: line.parserVersion,
    optional: line.optional,
    usage: line.usage,
    form: line.form,
    densityQualifier: line.densityQualifier,
    itemsRelation: line.itemsRelation,
    quantity: line.quantity,
    parseQuality: line.parseQuality,
    retainedFraction: line.retainedFraction,
    sortOrder: line.sortOrder,
  };
}

export type RecipeSectionUndoSnapshot = {
  id: string;
  name: string | null;
  sortOrder: number | null;
  createdAt?: string;
  instructions: StoredRecipeInstruction[];
  ingredients: RecipeLineUndoSnapshot[];
};

export type RecipeScalarUndoSnapshot = {
  name: string;
  sourceType: "Book" | "Website" | "Other" | null;
  sourceUrl: string | null;
  sourceLabel: string | null;
  cookbookId: CookbookId | null;
  cookbookSourceRecipeId: string | null;
  cookbookExtractionRevision: string | null;
  yield: RecipeYield | null;
  servings: number | null;
  tags: string[];
  notes: string | null;
  isStaple: boolean;
  forkedFromRecipeId: RecipeId | null;
  defaultSubstituteIngredientId: IngredientId | null;
  activeMinutes: number | null;
  totalMinutes: number | null;
  meta: RecipeStoredMeta | null;
};

export type RecipeUndoSnapshot = {
  recipe: RecipeScalarUndoSnapshot;
  sections: RecipeSectionUndoSnapshot[];
};

export type FoodEditUndoEntryPayload =
  | {
      version: typeof FOOD_EDIT_UNDO_VERSION;
      entityKind: "product";
      entityId: ProductId;
      changedFields: ProductFoodUndoField[];
      summary: string;
      auditLogId: string | null;
      before: ProductFoodFieldsSnapshot;
      after: ProductFoodFieldsSnapshot;
    }
  | {
      version: typeof FOOD_EDIT_UNDO_VERSION;
      entityKind: "ingredient";
      entityId: IngredientId;
      changedFields: IngredientFoodUndoField[];
      summary: string;
      auditLogId: string | null;
      before: IngredientFoodFieldsSnapshot;
      after: IngredientFoodFieldsSnapshot;
    }
  | {
      version: typeof FOOD_EDIT_UNDO_VERSION;
      entityKind: "recipe";
      entityId: RecipeId;
      changedFields: string[];
      summary: string;
      auditLogId: string | null;
      before: RecipeUndoSnapshot;
      after: RecipeUndoSnapshot;
    };

export const foodEditUndoReceiptMetaSchema = z.object({
  version: z.literal(FOOD_EDIT_UNDO_VERSION),
  entityKind: z.enum(["product", "ingredient", "recipe"]),
  entityId: z.uuid(),
  changedFields: z.array(z.string()),
  summary: z.string(),
  auditLogId: z.string().nullable().optional(),
});

function labelKcalPer100g(
  label: ProductLabelNutrition | null | undefined,
): number | null {
  if (!label) return null;
  const kcal = label.nutrients?.kcal;
  const grams = label.servingGrams;
  if (typeof kcal !== "number" || typeof grams !== "number" || grams <= 0)
    return null;
  return Math.round(((kcal / grams) * 100 + Number.EPSILON) * 10) / 10;
}

export function formatProductEditSummary(
  changedFields: readonly ProductFoodUndoField[],
  before: ProductFoodFieldsSnapshot,
  after: ProductFoodFieldsSnapshot,
): string {
  const parts: string[] = [];
  if (changedFields.includes("labelNutrition")) {
    const beforeKcal = labelKcalPer100g(before.labelNutrition);
    const afterKcal = labelKcalPer100g(after.labelNutrition);
    if (beforeKcal !== null && afterKcal !== null && beforeKcal !== afterKcal) {
      parts.push(`Nutrition label (${beforeKcal} → ${afterKcal} kcal / 100 g)`);
    } else if (before.labelNutrition && !after.labelNutrition) {
      parts.push("Nutrition label cleared");
    } else if (!before.labelNutrition && after.labelNutrition) {
      parts.push(
        afterKcal !== null
          ? `Nutrition label added (${afterKcal} kcal / 100 g)`
          : "Nutrition label added",
      );
    } else {
      parts.push("Nutrition label");
    }
  }
  if (changedFields.includes("fdc_id")) parts.push("USDA food link");
  if (changedFields.includes("unitMappings")) parts.push("Unit mappings");
  if (changedFields.includes("ingredientId")) parts.push("Linked ingredient");
  return parts.join(" · ") || "Nutrition edit";
}

export function formatIngredientEditSummary(
  changedFields: readonly IngredientFoodUndoField[],
): string {
  const parts: string[] = [];
  if (
    changedFields.includes("derivedFromIngredientId") ||
    changedFields.includes("yieldFactor") ||
    changedFields.includes("derivedPart")
  ) {
    parts.push("Derived preparation");
  }
  if (changedFields.includes("nutritionMode")) parts.push("Nutrition mode");
  if (changedFields.includes("naKinds")) parts.push("Excluded nutrients");
  return parts.join(" · ") || "Ingredient nutrition edit";
}

export function formatRecipeEditSummary(
  changedFields: readonly string[],
  before: RecipeUndoSnapshot,
  after: RecipeUndoSnapshot,
): string {
  const parts: string[] = [];
  const hasIngredients = changedFields.includes("ingredients");
  const hasSteps = changedFields.includes("instructions");
  if (hasIngredients && hasSteps) parts.push("Ingredients and steps");
  else if (hasIngredients) parts.push("Ingredients");
  else if (hasSteps) parts.push("Steps");
  if (changedFields.includes("servings")) {
    parts.push(
      `Servings (${before.recipe.servings ?? "unset"} → ${after.recipe.servings ?? "unset"})`,
    );
  }
  if (changedFields.includes("yield")) parts.push("Yield");
  if (changedFields.includes("name")) parts.push("Title");
  if (changedFields.includes("notes")) parts.push("Notes");
  if (parts.length === 0) parts.push("Recipe details");
  return parts.join(" · ");
}

/**
 * Inspect `MealRecipe.decisions` keys against the lines and option targets that
 * restoring `before` would produce. Refuses if a referenced line disappears, if
 * an intermediate sub-recipe target changes, or if the leaf's selected option or
 * line target changes or disappears.
 */
export function findStrandedPreparationDecisionLines(
  decisions: RecipeDecisions | null | undefined,
  before: RecipeUndoSnapshot,
  after: RecipeUndoSnapshot,
): Array<{
  lineId: string;
  reason:
    | "line_removed"
    | "option_removed"
    | "option_changed"
    | "line_target_changed";
}> {
  if (!decisions) return [];
  const beforeLines = new Map<string, RecipeLineUndoSnapshot>();
  for (const section of before.sections) {
    for (const line of section.ingredients) {
      beforeLines.set(line.id, line);
    }
  }
  const afterLines = new Map<string, RecipeLineUndoSnapshot>();
  for (const section of after.sections) {
    for (const line of section.ingredients) {
      afterLines.set(line.id, line);
    }
  }

  const hits: Array<{
    lineId: string;
    reason:
      | "line_removed"
      | "option_removed"
      | "option_changed"
      | "line_target_changed";
  }> = [];
  const seen = new Set<string>();
  const addHit = (
    lineId: string,
    reason:
      | "line_removed"
      | "option_removed"
      | "option_changed"
      | "line_target_changed",
  ) => {
    const key = `${lineId}:${reason}`;
    if (!seen.has(key)) {
      seen.add(key);
      hits.push({ lineId, reason });
    }
  };

  for (const [path, entry] of Object.entries(decisions)) {
    const segments = path.split("/").filter(Boolean);
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index]!;
      const isLeaf = index === segments.length - 1;
      const afterLine = afterLines.get(segment);
      // Only lines that currently belong to this recipe (`afterLines`) are
      // checked; parent or sibling sub-recipe line IDs are unaffected.
      if (!afterLine) continue;
      const beforeLine = beforeLines.get(segment);
      if (!beforeLine) {
        addHit(segment, "line_removed");
        continue;
      }
      if (!isLeaf) {
        if (beforeLine.subRecipeId !== afterLine.subRecipeId) {
          addHit(segment, "line_target_changed");
        }
        continue;
      }
      // Option index 0 is the primary line; >= 1 indexes into `options` (1-based).
      if (typeof entry.optionIndex === "number" && entry.optionIndex > 0) {
        const beforeOpt = beforeLine.options[entry.optionIndex - 1];
        const afterOpt = afterLine.options[entry.optionIndex - 1];
        if (!beforeOpt) {
          addHit(segment, "option_removed");
        } else if (
          afterOpt &&
          (beforeOpt.ingredientId !== afterOpt.ingredientId ||
            beforeOpt.subRecipeId !== afterOpt.subRecipeId)
        ) {
          addHit(segment, "option_changed");
        }
      } else if (
        entry.optionIndex === 0 ||
        entry.productId !== undefined ||
        entry.substituteIngredientId !== undefined
      ) {
        if (
          beforeLine.ingredientId !== afterLine.ingredientId ||
          beforeLine.subRecipeId !== afterLine.subRecipeId
        ) {
          addHit(segment, "line_target_changed");
        }
      }
    }
  }
  return hits;
}
