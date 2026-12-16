import type {
  NutritionProvenance,
  ProductLabelNutrition,
  UsdaFoodSource,
} from "@cubby/schemas/nutrition";
import { dataTypeLabel, type FoodSummary } from "@cubby/schemas/usda-food";

type UsdaFoodIdentity = Pick<FoodSummary, "fdc_id" | "foodInfo">;

export const usdaFoodSourceOf = (
  food: UsdaFoodIdentity | null | undefined,
): UsdaFoodSource | null =>
  food
    ? {
        fdcId: food.fdc_id,
        dataType: food.foodInfo.data_type,
        dataTypeLabel: dataTypeLabel(food.foodInfo.data_type),
        description: food.foodInfo.description,
      }
    : null;

/** A package label supersedes a linked USDA food, as it does in the math. */
export function productNutritionProvenance(
  product:
    | {
        labelNutrition: ProductLabelNutrition | null;
        food: UsdaFoodIdentity | null;
        brandName?: string | null;
      }
    | null
    | undefined,
): NutritionProvenance | null {
  if (!product) return null;
  const usda = usdaFoodSourceOf(product.food);
  if (product.labelNutrition)
    return { source: "label", detail: product.brandName ?? null, usda };
  return usda && { source: "usda", detail: usda.dataTypeLabel, usda };
}

/** Words that change a food's calories per gram, as USDA descriptions state them. */
const PREPARATION_WORDS = [
  "raw",
  "uncooked",
  "cooked",
  "boiled",
  "steamed",
  "baked",
  "roasted",
  "grilled",
  "broiled",
  "braised",
  "fried",
  "dry",
  "dried",
  "dehydrated",
  "canned",
  "frozen",
  "drained",
];

/**
 * The preparation a food's nutrition describes, such as "cooked, boiled".
 * Raw and cooked versions of one food differ severalfold in calories per gram
 * while their names often match, so pickers show this beside the name.
 */
export function preparationCue(description: string): string | null {
  const words = description.toLowerCase().match(/[a-z]+/g) ?? [];
  // "cooked without salt" and "not cooked" would both read wrong past a negation.
  const found = words.filter(
    (word, index) =>
      PREPARATION_WORDS.includes(word) &&
      !["not", "without", "from"].includes(words[index - 1] ?? ""),
  );
  return found.length ? [...new Set(found)].slice(0, 2).join(", ") : null;
}
