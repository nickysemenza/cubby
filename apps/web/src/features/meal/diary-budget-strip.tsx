import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import { cn } from "cn";

import { formatCount } from "~/lib/number-format";
import { Disclosure } from "~/ui/surfaces/disclosure";

import type {
  DiaryMacroBudgetRow,
  DiaryMacroKey,
  DiaryPersonBudget,
} from "./diary-model";
import { MealContributions, SpokenMeasure } from "./meal-contributions";
import {
  amountRange,
  headroomText,
  mealEstimateText,
} from "./meal-measurement";

const MACROS = ["kcal", "protein", "carbs", "fat", "fiber"] as const;

const FILLS: Record<DiaryMacroKey, string> = {
  kcal: "bg-primary",
  protein: "bg-domain-cook",
  carbs: "bg-domain-garden",
  fat: "bg-domain-plan",
  fiber: "bg-domain-pantry",
};

function BudgetMacro({
  row,
  hasPlans,
}: {
  row: DiaryMacroBudgetRow;
  hasPlans: boolean;
}) {
  const kind = row.key === "kcal" ? "kcal" : "macro";
  const target = row.target;
  const actual = mealEstimateText(row.actual, kind, row.unit, {
    ...row.actualEvidence,
    target,
  });
  const projected = mealEstimateText(row.projected, kind, row.unit, {
    ...row.projectedEvidence,
    target,
  });
  const progress = (value: number | null | undefined) =>
    target != null && target > 0
      ? Math.min(100, Math.max(0, ((value ?? 0) / target) * 100))
      : 0;
  const signed = row.actualGoal?.headroom;
  return (
    <div className="min-w-0">
      <dt className="text-2xs font-medium text-muted-foreground">
        {row.label}
      </dt>
      <dd className="mt-0.5 text-xs break-words tabular-nums">
        <span className="font-semibold text-foreground-strong">
          <SpokenMeasure {...actual} />
        </span>
        {target != null ? (
          <span className="text-muted-foreground">
            {" · "}
            {
              amountRange(target, target, kind === "kcal" ? 0 : 1, target).text
            }{" "}
            {row.unit} target
          </span>
        ) : null}
      </dd>
      {target != null && target > 0 ? (
        <div
          aria-hidden="true"
          className="relative my-1 h-1 overflow-hidden rounded-full bg-well"
        >
          {hasPlans && hasKnownEstimate(row.projected) ? (
            <div
              className={cn(
                "absolute inset-y-0 left-0 opacity-25",
                FILLS[row.key],
              )}
              style={{
                width:
                  progress(
                    row.projectedEvidence.fullySupported
                      ? (row.projected.upper ?? row.projected.lower)
                      : row.projectedEvidence.supportedLower,
                  ) + "%",
              }}
            />
          ) : null}
          {row.actualEvidence.fullySupported &&
          hasKnownEstimate(row.actual) &&
          row.actual.upper != null ? (
            <div
              className={cn(
                "absolute inset-y-0 left-0 opacity-50",
                FILLS[row.key],
              )}
              style={{ width: progress(row.actual.upper) + "%" }}
            />
          ) : null}
          <div
            className={cn("absolute inset-y-0 left-0", FILLS[row.key])}
            style={{ width: progress(row.actualEvidence.supportedLower) + "%" }}
          />
        </div>
      ) : null}
      {row.actualGoal ? (
        <dd
          className={cn(
            "text-2xs tabular-nums",
            signed && signed.upper < 0
              ? "text-warning-ink"
              : "text-muted-foreground",
          )}
        >
          {signed ? (
            <span className="block">
              {headroomText(signed, kind, row.unit)}
            </span>
          ) : null}
          {row.actualGoal.status}
        </dd>
      ) : null}
      {hasPlans ? (
        <dd className="mt-0.5 text-2xs text-muted-foreground tabular-nums">
          <SpokenMeasure
            text={`With plans · ${projected.text}`}
            spoken={`With plans. ${projected.spoken}`}
          />
          {row.projectedGoal?.headroom ? (
            <span className="block">
              {headroomText(row.projectedGoal.headroom, kind, row.unit)}
            </span>
          ) : null}
          {row.projectedGoal ? (
            <span className="block">{row.projectedGoal.status}</span>
          ) : null}
        </dd>
      ) : null}
    </div>
  );
}

const COMPLETENESS = {
  empty: "Nothing logged",
  planned_only: "Plans only",
  in_progress: "Plans remaining",
  partial_nutrients: "Some nutrition missing",
  complete: "Food logged",
} satisfies Record<DiaryPersonBudget["completeness"], string>;

export function DiaryBudgetStrip({
  budgets,
  showMembers,
}: {
  budgets: readonly DiaryPersonBudget[];
  showMembers: boolean;
}) {
  if (budgets.length === 0) return null;
  return (
    <section
      aria-label="Day nutrition"
      className="grid gap-x-8 divide-y divide-border border-y border-border bg-canvas py-1 lg:auto-cols-fr lg:grid-flow-col lg:divide-y-0"
    >
      {budgets.map((budget) => (
        <div key={budget.eater.id} className="min-w-0 py-2">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <h3 className="text-xs font-semibold text-foreground-strong">
              {showMembers ? budget.eater.name : "Day nutrition"}
            </h3>
            <p className="text-2xs text-muted-foreground">
              {COMPLETENESS[budget.completeness]}
              {budget.counts.assumed > 0
                ? ` · ${formatCount(budget.counts.assumed)} assumed eaten`
                : ""}
              {budget.counts.planned > 0
                ? ` · ${formatCount(budget.counts.planned)} planned`
                : ""}
              {budget.hasEstimates ? " · includes estimates" : ""}
            </p>
          </div>
          {budget.completeness !== "empty" || budget.targetSource != null ? (
            <dl className="mt-1.5 grid grid-cols-2 gap-2 sm:grid-cols-5">
              {MACROS.map((key) => (
                <BudgetMacro
                  key={key}
                  row={budget.macros[key]}
                  hasPlans={budget.counts.planned > 0}
                />
              ))}
            </dl>
          ) : null}
          {budget.projectedFoods.length > 0 ? (
            <Disclosure
              summary={
                showMembers
                  ? `Explain totals for ${budget.eater.name}`
                  : "Explain day totals"
              }
              keepFolded
              className="mt-2"
            >
              {MACROS.map((key) => {
                const row = budget.macros[key];
                return (
                  <div key={key} className="my-1">
                    <MealContributions
                      foods={budget.actualFoods}
                      estimate={row.actual}
                      nutrient={key}
                      label={row.label}
                      unit={row.unit}
                      target={row.target}
                    />
                    {budget.counts.planned > 0 ? (
                      <MealContributions
                        foods={budget.projectedFoods}
                        estimate={row.projected}
                        nutrient={key}
                        label={row.label}
                        unit={row.unit}
                        target={row.target}
                        summary={`Explain ${row.label.toLowerCase()} with plans`}
                      />
                    ) : null}
                  </div>
                );
              })}
            </Disclosure>
          ) : null}
        </div>
      ))}
    </section>
  );
}
