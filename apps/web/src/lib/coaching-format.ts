import {
  type CoachingResumeCriterion,
  DAY_OF_WEEK_FULL_LABELS,
  DAY_OF_WEEK_ORDER,
} from "@cubby/schemas/coaching";

import { BODY_WEIGHT_UNIT, kgToLb } from "~/lib/body-weight";
import { formatCount } from "~/lib/number-format";

export function formatWeight(
  kg: number | null | undefined,
  decimals = 1,
): string {
  if (kg == null || !Number.isFinite(kg)) return "—";
  return `${formatCount(kgToLb(kg), decimals)} ${BODY_WEIGHT_UNIT}`;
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

export function weekdayLabelFromIndex(index: number): string {
  const key = DAY_OF_WEEK_ORDER[index];
  return key ? DAY_OF_WEEK_FULL_LABELS[key] : "Monday";
}

const MAX_BOUND_CRITERION_CODES = new Set<CoachingResumeCriterion["code"]>([
  "partial_days",
  "intake_recency",
  "weigh_in_recency",
]);

export function formatResumeCriterion(
  criterion: CoachingResumeCriterion,
): string {
  const bound = MAX_BOUND_CRITERION_CODES.has(criterion.code) ? "max" : "min";
  return `${criterion.current} / ${criterion.required} ${bound} · ${criterion.label} · ${criterion.actionHint}`;
}
