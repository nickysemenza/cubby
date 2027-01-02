import type {
  CompactNutrientEstimate,
  DiaryCalorieGapReason,
  DiaryDayRecordState,
  DiaryWeekDay,
  DiaryWeekInsights,
} from "@cubby/schemas/diary";
import type { ReportBlock } from "@cubby/schemas/entity-report";

import { formatCount } from "~/lib/number-format";

const GAP_REASON_LABELS: Record<DiaryCalorieGapReason, string> = {
  no_data: "Nutrition missing",
  yield_missing: "Yield missing",
  totals_missing: "Totals pending",
  totals_stale: "Totals stale",
  partial: "Known subtotal",
  missing_alternatives: "Some alternatives lack nutrition",
  estimated: "Rough estimate",
};

export function diaryGapReasonLabel(reason: DiaryCalorieGapReason): string {
  return GAP_REASON_LABELS[reason];
}

interface ParsedBounds {
  lower: number;
  upper: number | null;
  isPartial: boolean;
}

function parseEstimateBounds(
  estimate: CompactNutrientEstimate,
): ParsedBounds | null {
  if (estimate === null || estimate === "pending") return null;
  if (typeof estimate === "number") {
    return { lower: estimate, upper: estimate, isPartial: false };
  }
  return {
    lower: estimate.lower,
    upper: estimate.upper,
    isPartial: estimate.partial,
  };
}

function addBounds(a: ParsedBounds, b: ParsedBounds): ParsedBounds {
  return {
    lower: a.lower + b.lower,
    upper: a.upper !== null && b.upper !== null ? a.upper + b.upper : null,
    isPartial: a.isPartial || b.isPartial,
  };
}

function formatAmount(
  bounds: ParsedBounds | null,
  unit: string,
  isEstimated: boolean,
): string {
  if (!bounds) return "—";
  const prefix = isEstimated ? "~" : "";
  const lower = formatCount(Math.round(bounds.lower), 0);
  if (bounds.upper === null || bounds.isPartial) {
    return `${prefix}${lower}+ ${unit}`;
  }
  const upper = formatCount(Math.round(bounds.upper), 0);
  if (lower === upper) return `${prefix}${lower} ${unit}`;
  return `${prefix}${lower}–${upper} ${unit}`;
}

function hasDayCalorieGaps(day: DiaryWeekDay): boolean {
  if (day.eaten <= 0) return false;
  const bounds = parseEstimateBounds(day.nutrition.kcal);
  return bounds === null || bounds.isPartial;
}

/** Classifies a diary day's completeness matching Swift `DiaryDayRecord`. */
export function buildDiaryDayRecordState(
  day: DiaryWeekDay,
  today: string,
): DiaryDayRecordState {
  const calorieGaps = hasDayCalorieGaps(day);
  if (day.review) {
    switch (day.review.completeness) {
      case "complete":
        return {
          kind: "reviewed_complete",
          label: "Reviewed complete",
          isSettled: true,
          hasCalorieGaps: calorieGaps,
          tone: "positive",
        };
      case "partial":
        return {
          kind: "reviewed_partial",
          label: "Reviewed as partial",
          isSettled: false,
          hasCalorieGaps: calorieGaps,
          tone: "warning",
        };
      case "fasting":
        return {
          kind: "reviewed_fasting",
          label: "Fasting",
          isSettled: true,
          hasCalorieGaps: calorieGaps,
          tone: "muted",
        };
      case "untracked":
        return {
          kind: "reviewed_untracked",
          label: "Untracked",
          isSettled: false,
          hasCalorieGaps: calorieGaps,
          tone: "muted",
        };
    }
  }
  switch (day.status) {
    case "empty":
      return day.date > today
        ? {
            kind: "upcoming",
            label: "Upcoming",
            isSettled: false,
            hasCalorieGaps: calorieGaps,
            tone: "muted",
          }
        : {
            kind: "empty",
            label: "Nothing logged",
            isSettled: false,
            hasCalorieGaps: calorieGaps,
            tone: "muted",
          };
    case "planned":
      return {
        kind: "planned",
        label: "Planned only",
        isSettled: false,
        hasCalorieGaps: calorieGaps,
        tone: "neutral",
      };
    case "partial":
      return {
        kind: "partly_logged",
        label: "Partly logged",
        isSettled: false,
        hasCalorieGaps: calorieGaps,
        tone: "warning",
      };
    case "logged":
      return {
        kind: "logged",
        label: "Logged",
        isSettled: true,
        hasCalorieGaps: calorieGaps,
        tone: "positive",
      };
  }
}

interface RawAppearance {
  date: string;
  bounds: ParsedBounds;
  isPlanned: boolean;
}

function combineAppearancesByDay(appearances: readonly RawAppearance[]) {
  const byDate = new Map<string, RawAppearance>();
  for (const item of appearances) {
    const existing = byDate.get(item.date);
    if (!existing) {
      byDate.set(item.date, { ...item });
    } else {
      byDate.set(item.date, {
        date: item.date,
        bounds: addBounds(existing.bounds, item.bounds),
        isPlanned: existing.isPlanned && item.isPlanned,
      });
    }
  }
  return [...byDate.values()]
    .toSorted((a, b) => a.date.localeCompare(b.date))
    .map((item) => ({
      date: item.date,
      kcalLower: item.bounds.lower,
      kcalUpper: item.bounds.upper,
      isPartial: item.bounds.isPartial,
      isPlanned: item.isPlanned,
    }));
}

function buildBasisContributors(
  days: readonly DiaryWeekDay[],
  basis: "actual" | "projected",
): DiaryWeekInsights["contributors"]["actual"] {
  const order: string[] = [];
  const names = new Map<string, string>();
  const appearances = new Map<string, RawAppearance[]>();
  const estimated = new Set<string>();
  const gaps: DiaryWeekInsights["contributors"]["actual"]["gaps"] = [];
  let gapCount = 0;
  const unreportedDays: string[] = [];

  for (const day of days) {
    const counted = basis === "actual" ? day.eaten : day.eaten + day.planned;
    if (!day.contributors) {
      if (counted > 0) unreportedDays.push(day.date);
      continue;
    }
    const side = day.contributors[basis];
    for (const food of side.largest) {
      const key = food.name.trim().toLowerCase();
      if (!names.has(key)) {
        order.push(key);
        names.set(key, food.name);
      }
      if (food.gapReasons.includes("estimated")) estimated.add(key);
      const bounds = parseEstimateBounds(food.kcal) ?? {
        lower: 0,
        upper: 0,
        isPartial: true,
      };
      const list = appearances.get(key) ?? [];
      list.push({
        date: day.date,
        bounds,
        isPlanned: food.intakeState === "planned",
      });
      appearances.set(key, list);
    }
    gapCount += side.gapCount;
    side.gaps.forEach((gap, index) => {
      gaps.push({
        id: `${day.date}|${index}`,
        name: gap.name,
        date: day.date,
        kcal: gap.kcal,
        reasons: gap.gapReasons,
        reasonLabels: gap.gapReasons.map(diaryGapReasonLabel),
      });
    });
  }

  const foods = order
    .map((key) => {
      const list = appearances.get(key) ?? [];
      const total = list.reduce<ParsedBounds>(
        (acc, item) => addBounds(acc, item.bounds),
        { lower: 0, upper: 0, isPartial: false },
      );
      const isEstimated = estimated.has(key);
      return {
        id: key,
        name: names.get(key) ?? key,
        kcalLower: total.lower,
        kcalUpper: total.upper,
        isPartial: total.isPartial,
        isEstimated,
        formattedKcal: formatAmount(total, "kcal", isEstimated),
        appearances: combineAppearancesByDay(list),
      };
    })
    .toSorted(
      (a, b) => b.kcalLower - a.kcalLower || a.name.localeCompare(b.name),
    );

  return {
    foods,
    gaps,
    gapCount,
    unlistedGapCount: Math.max(0, gapCount - gaps.length),
    unreportedDays,
  };
}

const MACRO_META: ReadonlyArray<{
  key: "kcal" | "protein" | "carbs" | "fat" | "fiber";
  label: string;
  unit: string;
}> = [
  { key: "kcal", label: "Calories", unit: "kcal" },
  { key: "protein", label: "Protein", unit: "g" },
  { key: "carbs", label: "Carbs", unit: "g" },
  { key: "fat", label: "Fat", unit: "g" },
  { key: "fiber", label: "Fiber", unit: "g" },
];

function goalForNutrient(
  day: DiaryWeekDay,
  key: "kcal" | "protein" | "carbs" | "fat" | "fiber",
): number | null {
  if (!day.targets || key === "fiber") return null;
  return day.targets[key];
}

function buildMacroTrend(
  days: readonly DiaryWeekDay[],
  meta: (typeof MACRO_META)[number],
): DiaryWeekInsights["macroTrends"][number] {
  const eaten = days.filter((day) => day.eaten > 0);
  const usable = eaten.filter(
    (day) =>
      day.review?.completeness !== "partial" &&
      day.review?.completeness !== "untracked",
  );
  const known: Array<{ bounds: ParsedBounds; isEstimated: boolean }> = [];
  for (const day of usable) {
    const bounds = parseEstimateBounds(day.nutrition[meta.key]);
    if (bounds) known.push({ bounds, isEstimated: day.hasEstimates });
  }
  const sum = known.reduce<ParsedBounds>(
    (acc, item) => addBounds(acc, item.bounds),
    { lower: 0, upper: 0, isPartial: false },
  );
  const avgBounds: ParsedBounds | null =
    known.length > 0
      ? {
          lower: sum.lower / known.length,
          upper: sum.upper !== null ? sum.upper / known.length : null,
          isPartial: sum.isPartial,
        }
      : null;
  const isEstimated = known.some((item) => item.isEstimated);
  const latestGoalDay = [...days]
    .reverse()
    .find((day) => goalForNutrient(day, meta.key) !== null);
  const goal = latestGoalDay ? goalForNutrient(latestGoalDay, meta.key) : null;
  const formattedGoal =
    goal !== null ? `${formatCount(Math.round(goal), 0)} ${meta.unit}` : null;

  let adherenceLabel: string | null = null;
  let adherenceTone: "positive" | "warning" | "muted" | "neutral" = "neutral";
  if (avgBounds && goal !== null && goal > 0) {
    const delta = Math.round(avgBounds.lower - goal);
    const pct = Math.abs(delta) / goal;
    if (pct <= 0.05) {
      adherenceLabel = "On target";
      adherenceTone = "positive";
    } else if (delta > 0) {
      adherenceLabel = `+${formatCount(delta, 0)} ${meta.unit} vs target`;
      adherenceTone = pct > 0.15 ? "warning" : "neutral";
    } else {
      adherenceLabel = `${formatCount(delta, 0)} ${meta.unit} vs target`;
      adherenceTone = pct > 0.15 ? "warning" : "neutral";
    }
  }

  return {
    nutrient: meta.key,
    label: meta.label,
    unit: meta.unit,
    averageLower: avgBounds ? avgBounds.lower : null,
    averageUpper: avgBounds ? avgBounds.upper : null,
    isPartial: avgBounds?.isPartial ?? false,
    isEstimated,
    formattedAverage: formatAmount(avgBounds, meta.unit, isEstimated),
    days: known.length,
    unknownDays: usable.length - known.length,
    incompleteDays: eaten.length - usable.length,
    goal,
    formattedGoal,
    adherenceLabel,
    adherenceTone,
  };
}

/**
 * Pure server builder replacing Swift's `NutritionInsights` (day record states,
 * weekly completeness counts, combined food contributors, and macro trends).
 */
export function buildDiaryWeekInsights(
  days: readonly DiaryWeekDay[],
  today: string,
): DiaryWeekInsights {
  let settled = 0;
  let open = 0;
  let calorieGaps = 0;
  for (const day of days) {
    if (day.date > today) continue;
    const state = day.recordState ?? buildDiaryDayRecordState(day, today);
    if (state.isSettled) settled += 1;
    else open += 1;
    if (state.hasCalorieGaps) calorieGaps += 1;
  }
  const summaryParts = [
    `${formatCount(settled)} settled`,
    open > 0 ? `${formatCount(open)} open` : null,
    calorieGaps > 0
      ? `${formatCount(calorieGaps)} ${calorieGaps === 1 ? "day" : "days"} with calorie gaps`
      : null,
  ].filter(Boolean);

  const macroTrends = MACRO_META.map((meta) => buildMacroTrend(days, meta));
  const actualContributors = buildBasisContributors(days, "actual");
  const projectedContributors = buildBasisContributors(days, "projected");

  const blocks: ReportBlock[] = [
    {
      kind: "stats",
      title: "Weekly averages",
      figures: macroTrends.slice(0, 4).map((trend) => ({
        id: trend.nutrient,
        label: trend.label,
        value: trend.averageLower,
        format: "text",
        text: trend.formattedAverage,
        ...(trend.adherenceTone !== "neutral"
          ? { tone: trend.adherenceTone }
          : {}),
      })),
    },
    {
      kind: "note",
      tone: calorieGaps > 0 ? "warning" : "muted",
      text: summaryParts.join(" · "),
    },
  ];

  return {
    completeness: {
      settled,
      open,
      calorieGaps,
      summary: summaryParts.join(" · "),
    },
    contributors: {
      actual: actualContributors,
      projected: projectedContributors,
    },
    macroTrends,
    blocks,
  };
}
