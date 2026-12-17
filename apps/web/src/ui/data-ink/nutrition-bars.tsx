import {
  hasKnownEstimate,
  type MeasureEstimate,
  type NutritionEstimate,
} from "@cubby/schemas/nutrition";
import { useMemo, useState } from "react";

import { formatCount } from "~/lib/number-format";
import { aggregateEstimates, scaleNutrition } from "~/lib/nutrition-estimates";
import { estimateStatusText, formatEstimate } from "~/lib/nutrition-format";
import type { IngredientDataItem } from "~/lib/recipe-costing";
import { Visualization } from "~/ui/data-ink/visualization";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { CarbsIcon } from "~/ui/icons/carbs.gen";
import { FatIcon } from "~/ui/icons/fat.gen";
import { ProteinIcon } from "~/ui/icons/protein.gen";
import { NoneValue } from "~/ui/primitives/none-value";

const SEGMENT_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
];

/** Series hues match the diary budget bars: protein, carbs, fat take category 1–3. */
const MACROS = [
  { key: "fat", label: "Fat", icon: FatIcon, color: "var(--chart-3)" },
  { key: "carbs", label: "Carbs", icon: CarbsIcon, color: "var(--chart-2)" },
  {
    key: "protein",
    label: "Protein",
    icon: ProteinIcon,
    color: "var(--chart-1)",
  },
] as const;

const ingredientName = (ingredient: IngredientDataItem): string =>
  ingredient.type === "ingredient"
    ? ingredient.ingredient.name
    : ingredient.recipe.name;

const formatKcal = (estimate: MeasureEstimate): string =>
  formatEstimate(estimate, "kcal", "kcal");

const formatGrams = (estimate: MeasureEstimate): string =>
  formatEstimate(estimate, "macro", "g");

const estimateUsesKnownGeometry = (estimate: MeasureEstimate): boolean =>
  hasKnownEstimate(estimate) &&
  (estimate.status === "partial" ||
    (estimate.upper != null && estimate.upper !== estimate.lower));

const noCalorieGeometryMessage = (estimate: MeasureEstimate): string => {
  if (!hasKnownEstimate(estimate)) {
    return estimateStatusText(estimate) ?? "No calorie data available";
  }
  return estimate.lower === 0 &&
    (estimate.upper == null || estimate.upper === 0)
    ? "Known calorie total is 0 kcal"
    : "No ingredient-level calorie contributions available";
};

/**
 * Nutrition breakdown in Cubby's ruled chart style. Text keeps the canonical
 * estimate, including ranges and partial coverage. Bar geometry uses only the
 * known subtotal or lower range bound and says so whenever that differs from a
 * complete point estimate.
 */
export default function NutritionBars({
  ingredients,
  nutrition,
  basisLabel,
  factor = 1,
}: {
  ingredients: IngredientDataItem[];
  nutrition: NutritionEstimate | null;
  basisLabel: string;
  factor?: number;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const {
    remainingRows,
    calorieRows,
    geometryKcal,
    macroTotals,
    maxMacro,
    usesKnownGeometry,
  } = useMemo(() => {
    const knownRows = ingredients
      .map((ingredient) => ({
        key: ingredient.id,
        name: ingredientName(ingredient),
        estimate: scaleNutrition(ingredient.nutrition, factor).kcal,
      }))
      .filter((row) => hasKnownEstimate(row.estimate) && row.estimate.lower > 0)
      .sort((a, b) =>
        hasKnownEstimate(a.estimate) && hasKnownEstimate(b.estimate)
          ? b.estimate.lower - a.estimate.lower
          : 0,
      );

    const topRows = knownRows.slice(0, 5);
    const remainingRows = knownRows.slice(5);
    const calorieRows =
      remainingRows.length === 0
        ? topRows
        : [
            ...topRows,
            {
              key: "other",
              name: "Other",
              estimate: aggregateEstimates(
                remainingRows.map((row) => row.estimate),
              ),
            },
          ];
    const geometryKcal = calorieRows.reduce(
      (total, row) =>
        total + (hasKnownEstimate(row.estimate) ? row.estimate.lower : 0),
      0,
    );
    const macroTotals = MACROS.map((macro) => ({
      ...macro,
      estimate: nutrition?.[macro.key] ?? null,
    }));
    const maxMacro = Math.max(
      ...macroTotals.map((row) =>
        row.estimate != null && hasKnownEstimate(row.estimate)
          ? row.estimate.lower
          : 0,
      ),
      1,
    );
    const usesKnownGeometry =
      calorieRows.some((row) => estimateUsesKnownGeometry(row.estimate)) ||
      (nutrition != null && estimateUsesKnownGeometry(nutrition.kcal));

    return {
      remainingRows,
      calorieRows,
      geometryKcal,
      macroTotals,
      maxMacro,
      usesKnownGeometry,
    };
  }, [factor, ingredients, nutrition]);

  if (nutrition == null) {
    return (
      <Visualization
        state={{ status: "empty" }}
        message="Nutrition totals are not available"
        subMessage="Calculate recipe totals to see the breakdown"
        height={300}
      />
    );
  }

  const active = calorieRows.find((row) => row.key === selected);
  const select = (key: string) =>
    setSelected((current) => (current === key ? null : key));
  const calorieTotal = nutrition.kcal;
  const macroUsesKnownGeometry = macroTotals.some(
    (macro) =>
      macro.estimate != null && estimateUsesKnownGeometry(macro.estimate),
  );

  return (
    <div className="space-y-4 p-1">
      <div>
        <KeyNumbers
          layout="strip"
          label="Calories"
          items={[
            {
              label: `Calories by ingredient, ${basisLabel}`,
              icon: CaloriesIcon,
              value: (
                <span title={estimateStatusText(calorieTotal) ?? undefined}>
                  {formatKcal(calorieTotal)}
                </span>
              ),
            },
          ]}
        />

        {geometryKcal > 0 ? (
          <>
            <fieldset
              className="mt-2 flex h-7 overflow-hidden rounded-well border border-border bg-card"
              aria-label="Known calorie contributions by ingredient"
            >
              {calorieRows.map((row, index) => {
                const amount = hasKnownEstimate(row.estimate)
                  ? row.estimate.lower
                  : 0;
                const label = `${row.name}: ${formatKcal(row.estimate)}`;
                const share = Math.round((amount / geometryKcal) * 100);
                return (
                  <button
                    type="button"
                    key={row.key}
                    aria-label={label + ", " + share + "% of known calories"}
                    onKeyDown={(event) => {
                      if (event.key === "Escape" && active) {
                        event.stopPropagation();
                        setSelected(null);
                      }
                    }}
                    aria-pressed={selected === row.key}
                    onClick={() => select(row.key)}
                    title={label + " · " + share + "%"}
                    className="h-full cursor-pointer border-r border-card last:border-r-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-safe:transition-opacity"
                    style={{
                      opacity: active && active.key !== row.key ? 0.5 : 1,
                      width: `${(amount / geometryKcal) * 100}%`,
                      backgroundColor:
                        SEGMENT_COLORS[index % SEGMENT_COLORS.length],
                    }}
                  />
                );
              })}
            </fieldset>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
              {calorieRows.map((row, index) => (
                <button
                  type="button"
                  aria-pressed={row.key === selected}
                  onClick={() => select(row.key)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && active) {
                      event.stopPropagation();
                      setSelected(null);
                    }
                  }}
                  key={row.key}
                  className="inline-flex min-h-7 items-center gap-2 font-sans text-xs text-muted-foreground hover:underline aria-pressed:text-foreground aria-pressed:underline pointer-coarse:min-h-11"
                >
                  <span
                    aria-hidden="true"
                    className="size-2 rounded-full border border-border"
                    style={{
                      backgroundColor:
                        SEGMENT_COLORS[index % SEGMENT_COLORS.length],
                    }}
                  />
                  {row.name} · {formatKcal(row.estimate)}
                </button>
              ))}
            </div>
            {active && hasKnownEstimate(active.estimate) && (
              <output className="mt-1 block border-t border-border pt-2 text-xs tabular-nums">
                {active.name} · {formatKcal(active.estimate)} ·{" "}
                {Math.round((active.estimate.lower / geometryKcal) * 100)}% of{" "}
                {formatCount(geometryKcal, 1)} known kcal
                {active.key === "other" &&
                  remainingRows.map((row) => (
                    <span
                      className="mt-1 flex justify-between gap-2"
                      key={row.key}
                    >
                      {row.name}
                      <span>{formatKcal(row.estimate)}</span>
                    </span>
                  ))}
              </output>
            )}
            {usesKnownGeometry && (
              <p className="mt-2 font-sans text-2xs text-muted-foreground">
                Bar widths use known subtotals and lower range bounds; labels
                preserve coverage and ranges.
              </p>
            )}
          </>
        ) : (
          <div className="mt-2 flex min-h-16 items-center rounded-well border border-border px-3 font-sans text-xs text-muted-foreground">
            {noCalorieGeometryMessage(calorieTotal)}
          </div>
        )}
      </div>

      <div>
        <div className="mb-2 eyebrow">Macros, {basisLabel}</div>
        <div className="space-y-2">
          {macroTotals.map((macro) => {
            const estimate = macro.estimate;
            const MacroIcon = macro.icon;
            const knownAmount =
              estimate != null && hasKnownEstimate(estimate)
                ? estimate.lower
                : null;
            const macroShare =
              knownAmount == null
                ? 0
                : Math.round(Math.min(100, (knownAmount / maxMacro) * 100));
            return (
              <section key={macro.key} aria-label={macro.label}>
                <div className="mb-1 flex justify-between text-xs font-medium text-muted-foreground">
                  <span className="inline-flex items-center gap-1">
                    <MacroIcon className="size-3.5 shrink-0" aria-hidden />
                    {macro.label}
                  </span>
                  <span
                    className="tabular-nums"
                    title={
                      estimate == null
                        ? "Nutrition totals are not available"
                        : (estimateStatusText(estimate) ?? undefined)
                    }
                  >
                    {estimate == null ? <NoneValue /> : formatGrams(estimate)}
                  </span>
                </div>
                <div
                  // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- A native <meter> cannot carry the macro's series fill across browsers.
                  role="meter"
                  aria-label={`${macro.label}, relative to the largest macro`}
                  aria-valuenow={macroShare}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuetext={
                    estimate == null ? "Not available" : formatGrams(estimate)
                  }
                  className="h-3.5 overflow-hidden rounded-well border border-border bg-card"
                >
                  <div
                    className="h-full origin-left motion-safe:transition-transform motion-safe:duration-150 rtl:origin-right"
                    style={{
                      transform: `scaleX(${macroShare / 100})`,
                      backgroundColor: macro.color,
                    }}
                  />
                </div>
              </section>
            );
          })}
        </div>
        {macroUsesKnownGeometry && (
          <p className="mt-2 font-sans text-2xs text-muted-foreground">
            Bar lengths use known subtotals and lower range bounds.
          </p>
        )}
      </div>
    </div>
  );
}
