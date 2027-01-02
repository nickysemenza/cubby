import { needRowLabel, type StockRange } from "@cubby/schemas/availability";
import type {
  MealStockItem,
  MealStockOut,
  ShoppingListContribution,
  ShoppingListItem,
  ShoppingListOut,
} from "@cubby/schemas/meal";

const statusOrder = { missing: 0, unknown: 1, staple: 2, covered: 3 };

const sum = (ranges: StockRange[]): StockRange =>
  ranges.reduce(
    (total, range) => ({
      least: total.least + range.least,
      most: total.most + range.most,
    }),
    { least: 0, most: 0 },
  );

function knownDemand(line: ShoppingListContribution): StockRange | null {
  if (line.allocation) return line.allocation.demand;
  if (line.needValue == null) return null;
  return { least: line.needValue, most: line.needUpperValue ?? line.needValue };
}

function earlierDraws(
  lines: ShoppingListContribution[],
): MealStockItem["earlierMeals"] {
  const meals = new Map<
    MealStockOut["mealId"],
    MealStockItem["earlierMeals"][number]
  >();
  for (const { mealId, mealName, date, allocation } of lines) {
    if (!allocation || allocation.used.most === 0) continue;
    const earlier = meals.get(mealId);
    meals.set(mealId, {
      mealId,
      mealName,
      date,
      used: earlier ? sum([earlier.used, allocation.used]) : allocation.used,
    });
  }
  return [...meals.values()];
}

function stockForItem(
  item: ShoppingListItem,
  mealId: MealStockOut["mealId"],
): MealStockItem[] {
  const first = item.perMeal.findIndex((line) => line.mealId === mealId);
  if (first < 0) return [];
  const contributions = item.perMeal.filter(
    (line) => line.mealId === mealId && line.unallocatedReason !== "optional",
  );
  if (!contributions.length) return [];

  const demands = contributions.map(knownDemand);
  const measuredDemands = demands.filter(
    (range): range is StockRange => range != null,
  );
  const turns = contributions.flatMap((line) => line.allocation ?? []);
  const fullyAllocated = turns.length === contributions.length;
  const hasUnmeasuredNeed = !fullyAllocated && turns.length > 0;
  const unmet = sum(turns.map((turn) => turn.unmet));
  const isStaple = item.membership === "usuallyOnHand";
  const status = isStaple
    ? "staple"
    : unmet.most > 0
      ? "missing"
      : !fullyAllocated
        ? "unknown"
        : "covered";

  return [
    {
      key: item.key ?? item.ingredientId ?? item.name,
      name: needRowLabel(item),
      basisUnit: item.basisUnit,
      presentation: item.presentation,
      status,
      need: measuredDemands.length > 0 ? sum(measuredDemands) : null,
      available: isStaple ? null : (turns[0]?.opening ?? null),
      missing: !isStaple && (fullyAllocated || unmet.most > 0) ? unmet : null,
      hasUnmeasuredNeed: !isStaple && hasUnmeasuredNeed,
      earlierMeals:
        status === "missing" ? earlierDraws(item.perMeal.slice(0, first)) : [],
    },
  ];
}

/** Read the target meal's own turns from the shared stock ledger. */
export function presentMealStock(
  plan: Pick<ShoppingListOut, "from" | "to" | "items" | "unexpanded">,
  mealId: MealStockOut["mealId"],
): MealStockOut {
  const items = plan.items
    .flatMap((item) => stockForItem(item, mealId))
    .sort(
      (a, b) =>
        statusOrder[a.status] - statusOrder[b.status] ||
        a.name.localeCompare(b.name),
    );
  return {
    mealId,
    from: plan.from,
    date: plan.to,
    toBuy: items.filter((item) => (item.missing?.least ?? 0) > 0).length,
    items,
    unexpanded: plan.unexpanded.flatMap(
      ({ mealRecipeId: _occurrence, ...gap }) =>
        gap.mealId === mealId ? [gap] : [],
    ),
  };
}
