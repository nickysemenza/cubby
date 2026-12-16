import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import { cn } from "cn";
import { useId, useState, type ReactNode } from "react";

import { formatCount } from "~/lib/number-format";

import type {
  DiaryMacroBudgetRow,
  DiaryMacroKey,
  DiaryPersonBudget,
} from "./diary-model";
import {
  ContributionDetails,
  MealContributions,
  SpokenMeasure,
} from "./meal-contributions";
import {
  amountRange,
  headroomText,
  MEAL_MEASURE_ICONS,
  MEAL_MEASURES,
  mealMeasureNotes,
  mealMeasureText,
  type GoalAssessment,
  type MealMeasure,
} from "./meal-measurement";

const MACROS = ["kcal", "protein", "carbs", "fat", "fiber"] as const;

const FILLS: Record<DiaryMacroKey, string> = {
  kcal: "bg-primary",
  protein: "bg-category-1",
  carbs: "bg-category-2",
  fat: "bg-category-3",
  fiber: "bg-category-4",
};

/** A goal's standing when the headroom beside it leaves it open; unknown goals share one note. */
const goalText = (goal: GoalAssessment | null) =>
  goal?.status === "May have reached goal" ? goal.status : null;

function BudgetTile({
  measure,
  who,
  actual,
  children,
  expanded,
  controls,
  onToggle,
}: {
  measure: MealMeasure;
  who: string;
  actual: { text: string; spoken: string };
  children?: ReactNode;
  expanded: boolean;
  controls: string;
  onToggle: () => void;
}) {
  const { label } = MEAL_MEASURES[measure];
  const MeasureIcon = MEAL_MEASURE_ICONS[measure];
  return (
    <div className="min-w-0">
      <dt className="flex items-center gap-1 text-2xs font-medium text-muted-foreground">
        <MeasureIcon className="size-3 shrink-0" aria-hidden />
        <span className="truncate">{label}</span>
      </dt>
      <dd className="m-0">
        <button
          type="button"
          aria-label={`${label} for ${who}: ${actual.spoken}. Show sources`}
          aria-expanded={expanded}
          aria-controls={expanded ? controls : undefined}
          onClick={onToggle}
          className="min-h-11 w-full rounded-sm text-left text-sm font-semibold break-words text-foreground-strong tabular-nums underline decoration-border decoration-dotted underline-offset-4 outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-ring aria-expanded:decoration-primary aria-expanded:decoration-solid sm:min-h-7"
        >
          <SpokenMeasure {...actual} />
        </button>
      </dd>
      {children}
    </div>
  );
}

function BudgetProgress({
  row,
  hasPlans,
}: {
  row: DiaryMacroBudgetRow;
  hasPlans: boolean;
}) {
  const target = row.target;
  if (target == null || target <= 0) return null;
  const progress = (value: number | null | undefined) =>
    Math.min(100, Math.max(0, ((value ?? 0) / target) * 100));
  return (
    <div
      aria-hidden="true"
      className="relative my-1 h-1 overflow-hidden rounded-full bg-well"
    >
      {hasPlans && hasKnownEstimate(row.projected) ? (
        <div
          className={cn("absolute inset-y-0 left-0 opacity-25", FILLS[row.key])}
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
          className={cn("absolute inset-y-0 left-0 opacity-50", FILLS[row.key])}
          style={{ width: progress(row.actual.upper) + "%" }}
        />
      ) : null}
      <div
        className={cn("absolute inset-y-0 left-0", FILLS[row.key])}
        style={{ width: progress(row.actualEvidence.supportedLower) + "%" }}
      />
    </div>
  );
}

function BudgetDetail({
  row,
  hasPlans,
}: {
  row: DiaryMacroBudgetRow;
  hasPlans: boolean;
}) {
  const kind = row.key === "kcal" ? "kcal" : "macro";
  const target = row.target;
  const headroom = row.actualGoal?.headroom;
  const projectedHeadroom = row.projectedGoal?.headroom;
  const lines = [
    headroom ? headroomText(headroom, kind, row.unit) : null,
    goalText(row.actualGoal),
  ].filter(Boolean);
  const planned = [
    projectedHeadroom ? headroomText(projectedHeadroom, kind, row.unit) : null,
    goalText(row.projectedGoal),
  ].filter(Boolean);
  return (
    <>
      <BudgetProgress row={row} hasPlans={hasPlans} />
      {target != null ? (
        <dd className="m-0 text-2xs text-muted-foreground tabular-nums">
          <span
            className={cn(
              "block",
              headroom && headroom.upper < 0 && "text-warning-ink",
            )}
          >
            {lines.join(" · ")}
          </span>
          <span className="block">
            Target{" "}
            {amountRange(target, target, kind === "kcal" ? 0 : 1, target).text}{" "}
            {row.unit}
          </span>
        </dd>
      ) : null}
      {hasPlans ? (
        <dd className="m-0 mt-0.5 text-2xs text-muted-foreground tabular-nums">
          With plans{" "}
          <SpokenMeasure {...mealMeasureText(row.projected, row.key, target)} />
          {planned.length > 0 ? (
            <span className="block">{planned.join(" · ")}</span>
          ) : null}
        </dd>
      ) : null}
    </>
  );
}

const COMPLETENESS = {
  empty: "Nothing logged",
  planned_only: "Plans only",
  in_progress: "Plans remaining",
  partial_nutrients: "Some nutrition missing",
  complete: "Food logged",
} satisfies Record<DiaryPersonBudget["completeness"], string>;

function PersonBudget({
  budget,
  showMember,
}: {
  budget: DiaryPersonBudget;
  showMember: boolean;
}) {
  const panelId = useId();
  const [open, setOpen] = useState<MealMeasure | null>(null);
  const hasPlans = budget.counts.planned > 0;
  const hasFood = budget.projectedFoods.length > 0;
  const who = budget.eater.name;
  const notes = mealMeasureNotes(
    [
      ...MACROS.map((measure) => ({
        measure: measure as MealMeasure,
        estimate: budget.macros[measure].actual,
        incompleteAlternatives:
          budget.macros[measure].actualEvidence.incompleteAlternatives,
      })),
      { measure: "cost", estimate: budget.cost.actual },
    ],
    budget.actualFoods.some((food) => food.isEstimate),
  );
  if (budget.projectedFoods.some((food) => food.totals.stale)) {
    notes.unshift("Stale · linked food totals may change");
  }
  const unknownGoals = MACROS.filter((measure) => {
    const goal = budget.macros[measure].actualGoal;
    return goal != null && goal.headroom == null;
  }).map((measure) => MEAL_MEASURES[measure].label.toLowerCase());
  const goalNotes =
    unknownGoals.length > 0
      ? [`Goal progress unknown for ${unknownGoals.join(", ")}`]
      : [];
  const plannedNotes = hasPlans
    ? mealMeasureNotes(
        MACROS.map((measure) => ({
          measure,
          estimate: budget.macros[measure].projected,
          incompleteAlternatives:
            budget.macros[measure].projectedEvidence.incompleteAlternatives,
        })),
        budget.hasEstimates,
      )
    : [];
  const selected = hasFood ? open : null;
  const figures =
    selected === "cost" || selected == null
      ? budget.cost
      : budget.macros[selected];
  const target =
    selected === "cost" || selected == null
      ? null
      : budget.macros[selected].target;
  const toggle = (measure: MealMeasure) => () =>
    setOpen((current) => (current === measure ? null : measure));
  return (
    <div className="min-w-0 py-2">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h3 className="text-sm font-semibold text-foreground-strong">
          {showMember ? who : "Day nutrition"}
        </h3>
        <p className="text-2xs text-muted-foreground">
          {COMPLETENESS[budget.completeness]}
          {budget.counts.assumed > 0
            ? ` · ${formatCount(budget.counts.assumed)} assumed eaten`
            : ""}
          {hasPlans ? ` · ${formatCount(budget.counts.planned)} planned` : ""}
        </p>
      </div>
      {budget.completeness !== "empty" || budget.targetSource != null ? (
        <dl className="m-0 mt-1.5 grid grid-cols-[repeat(auto-fit,minmax(6.5rem,1fr))] gap-x-4 gap-y-2">
          {MACROS.map((measure) => {
            const row = budget.macros[measure];
            return (
              <BudgetTile
                key={measure}
                measure={measure}
                who={who}
                actual={mealMeasureText(row.actual, measure, row.target)}
                expanded={selected === measure}
                controls={panelId}
                onToggle={toggle(measure)}
              >
                <BudgetDetail row={row} hasPlans={hasPlans} />
              </BudgetTile>
            );
          })}
          {hasFood ? (
            <BudgetTile
              measure="cost"
              who={who}
              actual={mealMeasureText(budget.cost.actual, "cost")}
              expanded={selected === "cost"}
              controls={panelId}
              onToggle={toggle("cost")}
            >
              {hasPlans ? (
                <dd className="m-0 text-2xs text-muted-foreground tabular-nums">
                  With plans{" "}
                  <SpokenMeasure
                    {...mealMeasureText(budget.cost.projected, "cost")}
                  />
                </dd>
              ) : null}
            </BudgetTile>
          ) : null}
        </dl>
      ) : null}
      {notes.length + goalNotes.length > 0 ? (
        <p className="m-0 mt-1 text-2xs text-muted-foreground">
          {[...notes, ...goalNotes].join(" · ")}
        </p>
      ) : null}
      {plannedNotes.length > 0 && plannedNotes.join() !== notes.join() ? (
        <p className="m-0 text-2xs text-muted-foreground">
          With plans: {plannedNotes.join(" · ")}
        </p>
      ) : null}
      {selected ? (
        <section
          id={panelId}
          aria-label={`${MEAL_MEASURES[selected].label} sources for ${who}`}
          className="mt-2 border-t border-border pt-2"
        >
          {budget.actualFoods.length > 0 ? (
            <ContributionDetails
              foods={budget.actualFoods}
              estimate={figures.actual}
              measure={selected}
              target={target}
            />
          ) : null}
          {hasPlans ? (
            <MealContributions
              foods={budget.projectedFoods}
              estimate={figures.projected}
              nutrient={selected}
              label={MEAL_MEASURES[selected].label}
              target={target}
              summary="Sources with plans"
            />
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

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
      className="grid gap-x-8 divide-y divide-border border-b border-border lg:auto-cols-fr lg:grid-flow-col lg:divide-y-0"
    >
      {budgets.map((budget) => (
        <PersonBudget
          key={budget.eater.id}
          budget={budget}
          showMember={showMembers}
        />
      ))}
    </section>
  );
}
