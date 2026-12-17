import type { MealNutritionFood } from "@cubby/schemas/meal";
import {
  hasKnownEstimate,
  type MeasureEstimate,
} from "@cubby/schemas/nutrition";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useId, useState, type ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailLink } from "~/entity/entities";
import { formatCurrency } from "~/lib/number-format";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { diaryFoodKey, type computeBudgetImpact } from "./diary-model";
import {
  foodNutritionFix,
  FoodNutritionFixLink,
  formatFoodAmount,
} from "./food-amount-editor";
import {
  alternativeCoverage,
  estimateQualification,
  hasMissingAlternatives,
  headroomText,
  MEAL_MEASURES,
  mealEstimateText,
  mealMeasureEstimate,
  mealMeasureNotes,
  mealMeasureText,
  type MealMeasure,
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

export function MealFoodSource({ food }: { food: MealNutritionFood }) {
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
  measure,
}: {
  estimate: MeasureEstimate;
  unit: string;
  measure?: MealMeasure;
}) {
  const value = (amount: number) =>
    measure === "cost" ? formatCurrency(amount) : `${amount} ${unit}`;
  const coverage = alternativeCoverage(estimate);
  return (
    <div className="text-xs leading-relaxed text-muted-foreground">
      {hasKnownEstimate(estimate) ? (
        <div>
          {estimate.upper != null && estimate.upper !== estimate.lower
            ? `Low ${value(estimate.lower)} · High ${value(estimate.upper)}`
            : value(estimate.lower)}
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
          {coverage.supplementFdcIds?.length
            ? ` · USDA estimate from FDC ${coverage.supplementFdcIds.join(", ")}`
            : ""}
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
        <div>Mean across known formulations {value(coverage.mean)}</div>
      ) : null}
    </div>
  );
}

/** Food whose intake counts now: logged, or assumed eaten once its mealtime passed. */
export const isEatenFood = (food: MealNutritionFood): boolean =>
  food.intakeState === "logged" || food.intakeState === "assumed_eaten";

const productCode = (id: string | undefined) => {
  const parsed = id ? parseShortcode(id) : null;
  return parsed?.type === "product" ? parsed.shortcode : null;
};

/** The product standing in for a figure, or the two that set its ends. */
function SourceProducts({
  food,
  estimate,
}: {
  food: MealNutritionFood;
  estimate: MeasureEstimate;
}) {
  if (food.sourceKind === "product") return null;
  const coverage = alternativeCoverage(estimate);
  const low = productCode(coverage?.lowerProductId);
  const high = productCode(coverage?.upperProductId);
  const single = low ?? high;
  if (!single) return null;
  if (low && high && low !== high)
    return (
      <span>
        Low from <EntityRefLink entity="product" id={low} bare />, high from{" "}
        <EntityRefLink entity="product" id={high} bare />
      </span>
    );
  return (
    <span>
      {hasMissingAlternatives(estimate) && coverage?.alternativesCovered === 1
        ? "Proxy source: "
        : "Source: "}
      <EntityRefLink entity="product" id={single} bare />
    </span>
  );
}

/** Links to what a figure rests on, and to the record that would settle a gap. */
export function FoodEvidence({
  food,
  measure,
}: {
  food: MealNutritionFood;
  measure: MealMeasure;
}) {
  const estimate = mealMeasureEstimate(food.totals, measure);
  const known = hasKnownEstimate(estimate);
  const incomplete =
    estimate.status === "partial" || hasMissingAlternatives(estimate);
  const missing =
    estimate.status === "unavailable" && estimate.reason !== "not_applicable";
  const fix = foodNutritionFix(food);
  const linkClass = "text-link underline";
  const usda = food.nutritionProvenance?.usda;
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground empty:hidden">
      <SourceProducts food={food} estimate={estimate} />
      {food.sourceKind === "manual" && food.usda?.portionDescription && (
        <span>{food.usda.portionDescription}</span>
      )}
      {food.sourceKind === "recipe" && incomplete ? (
        <Link
          {...entityDetailLink("recipe", food.recipeId)}
          className={linkClass}
        >
          Review recipe ingredients
        </Link>
      ) : null}
      {food.sourceKind === "ingredient" && incomplete ? (
        <Link
          {...entityDetailLink("ingredient", food.ingredientId)}
          className={linkClass}
        >
          Review ingredient products
        </Link>
      ) : null}
      {fix && missing ? <FoodNutritionFixLink fix={fix} /> : null}
      {food.sourceKind === "recipe" && food.sourceMealId !== food.meal.id ? (
        <Link
          {...entityDetailLink("meal", food.sourceMealId)}
          className={linkClass}
        >
          Source batch
        </Link>
      ) : null}
      {usda && known && measure !== "cost" ? (
        <a
          className={linkClass}
          href={`https://fdc.nal.usda.gov/food-details/${usda.fdcId}/nutrients`}
        >
          FoodData Central
        </a>
      ) : null}
    </span>
  );
}

export function MealContributions({
  foods,
  estimate,
  nutrient,
  label,
  summary,
  target,
}: {
  foods: readonly MealNutritionFood[];
  estimate: MeasureEstimate;
  nutrient: MealMeasure;
  label: string;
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
        measure={nutrient}
        target={target}
      />
    </Disclosure>
  );
}

function ContributionList({
  heading,
  rows,
}: {
  heading: string;
  rows: readonly {
    food: MealNutritionFood;
    value: ReactNode;
    measure: MealMeasure;
  }[];
}) {
  if (rows.length === 0) return null;
  return (
    <div>
      <h4 className="font-medium text-foreground">{heading}</h4>
      <ul className="m-0 list-none divide-y divide-border p-0">
        {rows.map(({ food, value, measure }) => (
          <li key={diaryFoodKey(food)} className="py-1.5">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="min-w-0 break-words">
                <MealFoodSource food={food} />
              </span>
              <span className="text-right tabular-nums">{value}</span>
            </div>
            <FoodEvidence food={food} measure={measure} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What makes up one figure: its largest foods, its widest ranges, and its gaps. */
export function ContributionDetails({
  foods,
  estimate,
  measure,
  target,
}: {
  foods: readonly MealNutritionFood[];
  estimate: MeasureEstimate;
  measure: MealMeasure;
  target?: number | null;
}) {
  const { unit } = MEAL_MEASURES[measure];
  const entries = foods.map((food) => ({
    food,
    estimate: mealMeasureEstimate(food.totals, measure),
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
      (food.isEstimate && measure !== "cost"),
  );
  return (
    <div className="space-y-3 pb-1 text-xs">
      <ContributionList
        heading="Largest contributions by lower value"
        rows={largest
          .filter(({ estimate }) => estimate.lower >= thirdLargest)
          .map(({ food, estimate }) => ({
            food,
            measure,
            value: <SpokenMeasure {...mealMeasureText(estimate, measure)} />,
          }))}
      />
      {widest > 0 ? (
        <ContributionList
          heading="Widest individual ranges"
          rows={byWidth
            .filter(({ width }) => width === widest)
            .map(({ food, width }) => ({
              food,
              measure,
              value:
                measure === "cost"
                  ? `${formatCurrency(width)} spread`
                  : `${Number(width.toPrecision(12))} ${unit} spread`,
            }))}
        />
      ) : null}
      <ContributionList
        heading="Gaps and estimates"
        rows={gaps.map(({ food, estimate }) => ({
          food,
          measure,
          value:
            mealMeasureNotes(
              [{ measure, estimate }],
              food.isEstimate && measure !== "cost",
            ).join(" · ") || mealMeasureText(estimate, measure).text,
        }))}
      />
      <EstimateEvidence estimate={estimate} unit={unit} measure={measure} />
      <Disclosure summary="Inputs and calculation" keepFolded>
        <ul className="m-0 list-none divide-y divide-border p-0">
          {[
            ...byContribution,
            ...entries.filter(({ estimate }) => !hasKnownEstimate(estimate)),
          ].map(({ food, estimate }) => (
            <li key={diaryFoodKey(food)} className="py-1.5">
              <MealFoodSource food={food} />
              {food.amount ? (
                <span> · {formatFoodAmount(food.amount)}</span>
              ) : null}
              {food.nutritionProvenance?.detail && measure !== "cost" ? (
                <span> · {food.nutritionProvenance.detail}</span>
              ) : null}
              <EstimateEvidence
                estimate={estimate}
                unit={unit}
                measure={measure}
              />
              <FoodEvidence food={food} measure={measure} />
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

const INLINE_MEASURES = [
  { measure: "kcal", short: "" },
  { measure: "protein", short: "P" },
  { measure: "carbs", short: "C" },
  { measure: "fat", short: "F" },
] as const;

const measureRows = (
  totals: MealNutritionFood["totals"],
  measures: readonly MealMeasure[],
  foods?: readonly MealNutritionFood[],
) =>
  measures.map((measure) => ({
    measure,
    estimate: mealMeasureEstimate(totals, measure),
    incompleteAlternatives: foods?.some((food) =>
      hasMissingAlternatives(mealMeasureEstimate(food.totals, measure)),
    ),
  }));

/** Macros on one line, with their shared qualifiers said once at the end. */
export function MealMacroInline({
  nutrition,
  cost,
  foods,
  rough,
}: {
  nutrition: MealNutritionFood["totals"]["nutrition"];
  /** Adds what the portion cost after the macros. */
  cost?: MeasureEstimate;
  foods?: readonly MealNutritionFood[];
  rough?: boolean;
}) {
  const rows = INLINE_MEASURES.map(({ measure, short }) => ({
    measure: measure as MealMeasure,
    short,
    estimate: nutrition[measure],
    incompleteAlternatives: foods?.some((food) =>
      hasMissingAlternatives(food.totals.nutrition[measure]),
    ),
  }));
  const labels = new Set(
    rows.map(({ estimate }) =>
      hasKnownEstimate(estimate) ? null : estimateQualification(estimate),
    ),
  );
  const [shared] = labels;
  const notes = mealMeasureNotes(rows, rough);
  const parts =
    labels.size === 1 && shared
      ? [
          {
            key: "none",
            text: shared === "No data" ? "No nutrition data" : shared,
            spoken: shared === "No data" ? "No nutrition data" : shared,
          },
        ]
      : rows.map(({ measure, short, estimate }) => {
          const { text, spoken } = mealMeasureText(estimate, measure);
          return {
            key: measure as string,
            text: short ? `${short} ${text}` : text,
            spoken: `${MEAL_MEASURES[measure].label}. ${spoken}.`,
          };
        });
  if (cost && hasKnownEstimate(cost)) {
    const { text, spoken } = mealMeasureText(cost, "cost");
    parts.push({ key: "cost", text, spoken: `Cost. ${spoken}.` });
  }
  return (
    <>
      {parts.map(({ key, text, spoken }, index) => (
        <span key={key}>
          {index > 0 ? <span aria-hidden="true"> · </span> : null}
          <SpokenMeasure text={text} spoken={spoken} />
        </span>
      ))}
      {notes.length > 0 ? (
        <span className="block font-sans">{notes.join(" · ")}</span>
      ) : null}
    </>
  );
}

const FIGURE_MEASURES = ["kcal", "protein", "carbs", "fat", "cost"] as const;

const FIGURE_SIZES = {
  compact: {
    grid: "grid-cols-[repeat(auto-fit,minmax(5.5rem,1fr))]",
    value: "text-sm",
  },
  prominent: {
    grid: "grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))]",
    value: "text-lg/6 font-semibold text-foreground-strong",
  },
} as const;

/**
 * One group of totals as figures that each open what they are made of. The
 * tiles wrap to their own width, so a narrow column never overlaps, and the
 * group's coverage and proxy notes print once below.
 */
export function MeasureFigures({
  label,
  totals,
  foods,
  rough = false,
  measures = FIGURE_MEASURES,
  size = "compact",
}: {
  /** Names whose figures these are for assistive technology. */
  label: string;
  totals: MealNutritionFood["totals"];
  /** The foods behind the totals; the figures are plain text without any. */
  foods: readonly MealNutritionFood[];
  rough?: boolean;
  measures?: readonly MealMeasure[];
  size?: keyof typeof FIGURE_SIZES;
}) {
  const panelId = useId();
  const [open, setOpen] = useState<MealMeasure | null>(null);
  const rows = measureRows(totals, measures, foods);
  const notes = mealMeasureNotes(rows, rough);
  if (totals.stale) notes.unshift("Stale · linked food totals may change");
  const selected = foods.length > 0 ? open : null;
  return (
    <div className="min-w-0">
      <dl className={cn("m-0 grid gap-x-4 gap-y-1", FIGURE_SIZES[size].grid)}>
        {rows.map(({ measure, estimate }) => {
          const text = mealMeasureText(estimate, measure);
          const name = MEAL_MEASURES[measure].label;
          const className = cn(
            "break-words tabular-nums",
            FIGURE_SIZES[size].value,
          );
          return (
            <div key={measure} className="min-w-0">
              <dt className="text-2xs text-muted-foreground">{name}</dt>
              <dd className="m-0">
                {foods.length > 0 ? (
                  <button
                    type="button"
                    aria-label={`${name} for ${label}: ${text.spoken}. Show sources`}
                    aria-expanded={selected === measure}
                    aria-controls={selected === measure ? panelId : undefined}
                    onClick={() =>
                      setOpen((current) =>
                        current === measure ? null : measure,
                      )
                    }
                    className={cn(
                      className,
                      "min-h-11 w-full rounded-sm text-left underline decoration-border decoration-dotted underline-offset-4 outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-ring aria-expanded:decoration-primary aria-expanded:decoration-solid sm:min-h-7",
                    )}
                  >
                    <SpokenMeasure {...text} />
                  </button>
                ) : (
                  <span className={className}>
                    <SpokenMeasure {...text} />
                  </span>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
      {notes.length > 0 ? (
        <p className="m-0 mt-0.5 text-2xs text-muted-foreground">
          {notes.join(" · ")}
        </p>
      ) : null}
      {selected ? (
        <section
          id={panelId}
          aria-label={`${MEAL_MEASURES[selected].label} sources for ${label}`}
          className="mt-2 border-t border-border pt-2"
        >
          <ContributionDetails
            foods={foods}
            estimate={mealMeasureEstimate(totals, selected)}
            measure={selected}
          />
        </section>
      ) : null}
    </div>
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
