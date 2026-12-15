import type { MealNutritionFood } from "@cubby/schemas/meal";
import {
  hasKnownEstimate,
  type MeasureEstimate,
} from "@cubby/schemas/nutrition";
import type { NutrientKey } from "@cubby/usda";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { diaryFoodKey, type computeBudgetImpact } from "./diary-model";
import {
  alternativeCoverage,
  estimateQualification,
  hasMissingAlternatives,
  headroomText,
  mealEstimateText,
} from "./meal-measurement";

export function SpokenMeasure({
  text,
  spoken,
}: {
  text: string;
  spoken: string;
}) {
  return (
    <>
      <span aria-hidden="true">{text}</span>
      <span className="sr-only">{spoken}</span>
    </>
  );
}

function MealFoodSource({ food }: { food: MealNutritionFood }) {
  switch (food.sourceKind) {
    case "manual":
      return food.name;
    case "recipe":
      return (
        <EntityRefLink
          entity="recipe"
          id={food.recipeId}
          name={food.name}
          bare
        />
      );
    case "product":
      return (
        <EntityRefLink
          entity="product"
          id={food.productId}
          name={food.name}
          bare
        />
      );
    case "ingredient":
      return (
        <EntityRefLink
          entity="ingredient"
          id={food.ingredientId}
          name={food.name}
          bare
        />
      );
  }
}

export function EstimateEvidence({
  estimate,
  unit,
}: {
  estimate: MeasureEstimate;
  unit: string;
}) {
  const coverage = alternativeCoverage(estimate);
  return (
    <div className="text-xs leading-relaxed text-muted-foreground">
      {hasKnownEstimate(estimate) ? (
        <div>
          {estimate.upper != null && estimate.upper !== estimate.lower
            ? `Low ${estimate.lower} ${unit} · High ${estimate.upper} ${unit}`
            : `${estimate.lower} ${unit}`}
          {estimateQualification(estimate)
            ? ` · ${estimateQualification(estimate)}`
            : ""}
        </div>
      ) : (
        <div>{estimateQualification(estimate)}</div>
      )}
      {coverage ? (
        <div>
          {coverage.covered} of {coverage.total} contributions covered
          {(coverage.inferredZero ?? 0) > 0
            ? ` · ${coverage.inferredZero} inferred zero`
            : ""}
        </div>
      ) : null}
      {coverage?.alternativesCovered != null &&
      coverage.alternativesTotal != null ? (
        <div>
          {coverage.alternativesCovered} of {coverage.alternativesTotal}{" "}
          eligible formulations with data
        </div>
      ) : null}
      {coverage?.mean != null ? (
        <div>
          Mean across known formulations {coverage.mean} {unit}
        </div>
      ) : null}
    </div>
  );
}

export function MealContributions({
  foods,
  estimate,
  nutrient,
  label,
  unit,
  summary,
  target,
}: {
  foods: readonly MealNutritionFood[];
  estimate: MeasureEstimate;
  nutrient: NutrientKey;
  label: string;
  unit: string;
  summary?: string;
  target?: number | null;
}) {
  if (foods.length === 0) return null;
  return (
    <Disclosure
      summary={summary ?? `Explain ${label.toLowerCase()}`}
      keepFolded
    >
      <ContributionDetails
        foods={foods}
        estimate={estimate}
        nutrient={nutrient}
        unit={unit}
        target={target}
      />
    </Disclosure>
  );
}

function ContributionDetails({
  foods,
  estimate,
  nutrient,
  unit,
  target,
}: {
  foods: readonly MealNutritionFood[];
  estimate: MeasureEstimate;
  nutrient: NutrientKey;
  unit: string;
  target?: number | null;
}) {
  const kind = nutrient === "kcal" ? "kcal" : "macro";
  const entries = foods.map((food) => ({
    food,
    estimate: food.totals.nutrition[nutrient],
  }));
  const known = entries.flatMap(({ food, estimate }) =>
    hasKnownEstimate(estimate)
      ? [
          {
            food,
            estimate,
            width: (estimate.upper ?? estimate.lower) - estimate.lower,
          },
        ]
      : [],
  );
  const byContribution = known.toSorted(
    (a, b) => b.estimate.lower - a.estimate.lower,
  );
  const byWidth = known.toSorted((a, b) => b.width - a.width);
  const largest = byContribution.filter(({ estimate }) => estimate.lower > 0);
  const thirdLargest = largest[2]?.estimate.lower ?? 0;
  const widest = byWidth[0]?.width ?? 0;
  const gaps = entries.filter(
    ({ food, estimate }) =>
      estimate.status === "pending" ||
      (estimate.status === "unavailable" &&
        estimate.reason !== "not_applicable") ||
      estimate.status === "partial" ||
      hasMissingAlternatives(estimate) ||
      food.isEstimate,
  );
  return (
    <div className="space-y-2 pb-1 text-xs">
      {largest.length > 0 ? (
        <div>
          <span className="font-medium">
            Largest contributions by lower value
          </span>
          <ul className="list-disc pl-4">
            {largest
              .filter(({ estimate }) => estimate.lower >= thirdLargest)
              .map(({ food, estimate }) => (
                <li key={diaryFoodKey(food)}>
                  <MealFoodSource food={food} />
                  {" · "}
                  <SpokenMeasure
                    {...mealEstimateText(estimate, kind, unit, {
                      rough: food.isEstimate,
                    })}
                  />
                </li>
              ))}
          </ul>
        </div>
      ) : null}
      {widest > 0 ? (
        <div>
          <span className="font-medium">Widest individual ranges</span>
          <ul className="list-disc pl-4">
            {byWidth
              .filter(({ width }) => width === widest)
              .map(({ food, width }) => (
                <li key={diaryFoodKey(food)}>
                  <MealFoodSource food={food} />
                  {" · "}
                  {String(Number(width.toPrecision(12)))} {unit} spread
                </li>
              ))}
          </ul>
        </div>
      ) : null}
      {gaps.length > 0 ? (
        <div>
          <span className="font-medium">Gaps and estimates</span>
          <ul className="list-disc pl-4">
            {gaps.map(({ food, estimate }) => (
              <li key={diaryFoodKey(food)}>
                <MealFoodSource food={food} />
                {" · "}
                <SpokenMeasure
                  {...mealEstimateText(estimate, kind, unit, {
                    rough: food.isEstimate,
                  })}
                />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <EstimateEvidence estimate={estimate} unit={unit} />
      <Disclosure summary="Inputs and calculation" keepFolded>
        <ul className="space-y-1">
          {[
            ...byContribution,
            ...entries.filter(({ estimate }) => !hasKnownEstimate(estimate)),
          ].map(({ food, estimate }) => (
            <li key={diaryFoodKey(food)}>
              <MealFoodSource food={food} />
              {food.amount ? ` · ${food.amount.value} ${food.amount.unit}` : ""}
              {food.nutritionProvenance?.detail
                ? ` · ${food.nutritionProvenance.detail}`
                : ""}
              {food.nutritionProvenance?.usda ? (
                <a
                  className="ml-1 underline"
                  href={`https://fdc.nal.usda.gov/food-details/${food.nutritionProvenance.usda.fdcId}/nutrients`}
                >
                  FoodData Central
                </a>
              ) : null}
              <EstimateEvidence estimate={estimate} unit={unit} />
            </li>
          ))}
        </ul>
        {known.length > 0 ? (
          <p className="mt-1">
            The total adds the known low values and the known high values
            separately. A point contributes the same value to both sums.
          </p>
        ) : null}
        {target != null ? (
          <p className="mt-1">
            Headroom uses the target minus intake. The high intake gives the low
            headroom whenever both ends are supported.
          </p>
        ) : null}
      </Disclosure>
    </div>
  );
}

export function MealMacroInline({
  nutrition,
  foods,
  rough,
}: {
  nutrition: MealNutritionFood["totals"]["nutrition"];
  foods?: readonly MealNutritionFood[];
  rough?: boolean;
}) {
  const macros = [
    { key: "kcal", label: "Calories", short: "", unit: "kcal" },
    { key: "protein", label: "Protein", short: "P", unit: "g" },
    { key: "carbs", label: "Carbs", short: "C", unit: "g" },
    { key: "fat", label: "Fat", short: "F", unit: "g" },
  ] as const;
  return (
    <>
      {macros.map(({ key, label, short, unit }, index) => {
        const text = mealEstimateText(
          nutrition[key],
          key === "kcal" ? "kcal" : "macro",
          unit,
          {
            rough: key === "kcal" && rough,
            incompleteAlternatives: foods?.some((food) =>
              hasMissingAlternatives(food.totals.nutrition[key]),
            ),
          },
        );
        return (
          <span key={key}>
            {index > 0 ? <span aria-hidden="true"> · </span> : null}
            <SpokenMeasure
              text={short ? `${short} ${text.text}` : text.text}
              spoken={`${label}. ${text.spoken}.`}
            />
          </span>
        );
      })}
    </>
  );
}

export function MealTotalDisclosure({
  totals,
  foods,
  projected = false,
}: {
  totals: MealNutritionFood["totals"];
  foods: readonly MealNutritionFood[];
  projected?: boolean;
}) {
  if (foods.length === 0) return null;
  return (
    <Disclosure
      summary={
        projected ? "Explain meal totals with plans" : "Explain meal totals"
      }
      keepFolded
    >
      {(
        [
          ["kcal", "Calories", "kcal"],
          ["protein", "Protein", "g"],
          ["carbs", "Carbs", "g"],
          ["fat", "Fat", "g"],
          ["fiber", "Fiber", "g"],
        ] as const
      ).map(([key, label, unit]) => (
        <MealContributions
          key={key}
          foods={foods}
          estimate={totals.nutrition[key]}
          nutrient={key}
          label={label}
          unit={unit}
        />
      ))}
    </Disclosure>
  );
}

export function BudgetImpactValue({
  value,
  nutrient,
}: {
  value: ReturnType<typeof computeBudgetImpact>["kcal"];
  nutrient: "kcal" | "protein";
}) {
  const kind = nutrient === "kcal" ? "kcal" : "macro";
  const unit = nutrient === "kcal" ? "kcal" : "g";
  const intake = mealEstimateText(value.estimate, kind, unit, value.evidence);
  const headroom = value.goal?.headroom;
  return (
    <span
      className={
        headroom && headroom.upper < 0 ? "text-warning-ink" : undefined
      }
    >
      <SpokenMeasure {...intake} />
      {headroom ? ` · ${headroomText(headroom, kind, unit)}` : null}
      {value.goal ? ` · ${value.goal.status}` : null}
    </span>
  );
}
