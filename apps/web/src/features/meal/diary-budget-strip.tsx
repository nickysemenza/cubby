import {
  hasKnownEstimate,
  type MeasureEstimate,
} from "@cubby/schemas/nutrition";
import { cn } from "cn";

import { formatCount } from "~/lib/number-format";
import {
  compactEstimateText,
  estimateStatusText,
} from "~/lib/nutrition-format";

import type {
  DiaryMacroBudgetRow,
  DiaryMacroKey,
  DiaryPersonBudget,
} from "./diary-model";

const MACROS = ["kcal", "protein", "carbs", "fat", "fiber"] as const;

const FILLS: Record<DiaryMacroKey, string> = {
  kcal: "bg-primary",
  protein: "bg-domain-cook",
  carbs: "bg-domain-garden",
  fat: "bg-domain-plan",
  fiber: "bg-domain-pantry",
};

function amount(value: number, row: DiaryMacroBudgetRow) {
  return formatCount(Math.abs(value), row.key === "kcal" ? 0 : 1);
}

function remainingText(
  value: number,
  row: DiaryMacroBudgetRow,
  estimate: MeasureEstimate,
) {
  const uncertain =
    hasKnownEstimate(estimate) &&
    (estimate.status === "partial" || estimate.upper != null);
  const prefix = uncertain ? (value < 0 ? "At least " : "Up to ") : "";
  return `${prefix}${amount(value, row)} ${row.unit} ${value < 0 ? "over" : "left"}`;
}

function BudgetMacro({
  row,
  hasPlans,
}: {
  row: DiaryMacroBudgetRow;
  hasPlans: boolean;
}) {
  const actual =
    row.actualValue === 0 && !hasKnownEstimate(row.actual)
      ? "0"
      : compactEstimateText(row.actual, row.key === "kcal" ? "kcal" : "macro");
  const target = row.target ?? 0;
  const actualRatio =
    target > 0 ? Math.min(100, ((row.actualValue ?? 0) / target) * 100) : 0;
  const plannedRatio =
    target > 0 ? Math.min(100, ((row.projectedValue ?? 0) / target) * 100) : 0;
  return (
    <div className="min-w-0">
      <dt className="text-2xs font-medium text-muted-foreground">
        {row.label}
      </dt>
      <dd
        className="mt-0.5 text-xs break-words tabular-nums"
        title={
          row.actualValue == null
            ? (estimateStatusText(row.actual) ?? undefined)
            : undefined
        }
      >
        <span className="font-semibold text-foreground-strong">{actual}</span>
        {row.target != null ? (
          <span className="text-muted-foreground">
            {" "}
            / {amount(row.target, row)} {row.unit}
          </span>
        ) : actual !== "—" ? (
          <span className="text-muted-foreground"> {row.unit}</span>
        ) : null}
      </dd>
      {target > 0 ? (
        <div
          aria-hidden="true"
          className="relative my-1 h-1 overflow-hidden rounded-full bg-well"
        >
          <div
            className={cn(
              "absolute inset-y-0 left-0 opacity-35",
              FILLS[row.key],
            )}
            style={{ width: plannedRatio + "%" }}
          />
          <div
            className={cn("absolute inset-y-0 left-0", FILLS[row.key])}
            style={{ width: actualRatio + "%" }}
          />
        </div>
      ) : null}
      {row.remaining != null ? (
        <dd
          className={cn(
            "text-2xs tabular-nums",
            row.remaining < 0 ? "text-warning-ink" : "text-muted-foreground",
          )}
        >
          {remainingText(row.remaining, row, row.actual)}
        </dd>
      ) : null}
      {hasPlans && row.projectedRemaining != null ? (
        <dd className="text-2xs text-muted-foreground tabular-nums">
          {remainingText(row.projectedRemaining, row, row.projected)} after
          plans
        </dd>
      ) : hasPlans && row.projectedValue != null ? (
        <dd className="text-2xs text-muted-foreground tabular-nums">
          {compactEstimateText(
            row.projected,
            row.key === "kcal" ? "kcal" : "macro",
          )}{" "}
          {row.unit} with plans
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
            <dl className="mt-1.5 grid grid-cols-5 gap-2">
              {MACROS.map((key) => (
                <BudgetMacro
                  key={key}
                  row={budget.macros[key]}
                  hasPlans={budget.counts.planned > 0}
                />
              ))}
            </dl>
          ) : null}
        </div>
      ))}
    </section>
  );
}
