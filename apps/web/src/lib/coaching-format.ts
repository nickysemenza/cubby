import {
  type CoachingResumeCriterion,
  DAY_OF_WEEK_FULL_LABELS,
  DAY_OF_WEEK_ORDER,
} from "@cubby/schemas/coaching";

import { BODY_WEIGHT_UNIT, kgToLb } from "~/lib/body-weight";
import { formatCount, formatDecimal } from "~/lib/number-format";

export function formatWeight(
  kg: number | null | undefined,
  decimals = 1,
  options: { fixed?: boolean; signed?: boolean; suffix?: string } = {},
): string {
  if (kg == null || !Number.isFinite(kg)) return "—";
  const lb = kgToLb(kg);
  const scale = 10 ** decimals;
  const val = options.fixed ? Math.round(lb * scale) / scale : lb;
  const fmt = options.fixed ? formatDecimal : formatCount;
  const prefix = options.signed && val > 0 ? "+" : "";
  return `${prefix}${fmt(val, decimals)} ${BODY_WEIGHT_UNIT}${options.suffix ?? ""}`;
}

export function formatKcal(
  kcal: number | null | undefined,
  options: { withUnit?: boolean; signed?: boolean } = {},
): string {
  if (kcal == null || !Number.isFinite(kcal)) return "—";
  const rounded = Math.round(kcal);
  const absText = formatCount(Math.abs(rounded), 0);
  const prefix = rounded < 0 ? "-" : options.signed && rounded > 0 ? "+" : "";
  return options.withUnit === false
    ? `${prefix}${absText}`
    : `${prefix}${absText} kcal`;
}

export function weekdayLabelFromIndex(
  index: number,
  fallback = "Monday",
): string {
  const key = DAY_OF_WEEK_ORDER[index];
  return key ? DAY_OF_WEEK_FULL_LABELS[key] : fallback;
}

const MAX_BOUND_CRITERION_CODES = new Set<CoachingResumeCriterion["code"]>([
  "partial_days",
  "intake_recency",
  "weigh_in_recency",
]);

export function formatResumeCriterionCounts(
  criterion: CoachingResumeCriterion,
): string {
  const bound = MAX_BOUND_CRITERION_CODES.has(criterion.code)
    ? "maximum"
    : "minimum";
  return `${criterion.current} / ${criterion.required} ${bound}`;
}

export function formatResumeCriterion(
  criterion: CoachingResumeCriterion,
): string {
  const bound = MAX_BOUND_CRITERION_CODES.has(criterion.code) ? "max" : "min";
  return `${criterion.current} / ${criterion.required} ${bound} · ${criterion.label} · ${criterion.actionHint}`;
}
