import {
  PLOT_METRICS,
  type PlotMetricDescriptor,
  type PlotDomain,
  type PlotMetricId,
} from "@cubby/schemas/plot";

import { ENTITY_ICONS } from "~/entity/generated/entity-icon-data.gen";
import type { Icon } from "~/ui/icon";
import { ActiveEnergyIcon } from "~/ui/icons/active-energy.gen";
import { AiIcon } from "~/ui/icons/ai.gen";
import { BodyCompositionIcon } from "~/ui/icons/body-composition.gen";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { CarbsIcon } from "~/ui/icons/carbs.gen";
import { CoachingIcon } from "~/ui/icons/coaching.gen";
import { CookIcon } from "~/ui/icons/cook.gen";
import { ElectricalIcon } from "~/ui/icons/electrical.gen";
import { EnergyExpenditureIcon } from "~/ui/icons/energy-expenditure.gen";
import { ExerciseIcon } from "~/ui/icons/exercise.gen";
import { FatIcon } from "~/ui/icons/fat.gen";
import { FiberIcon } from "~/ui/icons/fiber.gen";
import { FinanceIcon } from "~/ui/icons/finance.gen";
import { GardenIcon } from "~/ui/icons/garden.gen";
import { HealthIcon } from "~/ui/icons/health.gen";
import { HeartRateVariabilityIcon } from "~/ui/icons/heart-rate-variability.gen";
import { HeartRateIcon } from "~/ui/icons/heart-rate.gen";
import { HouseIcon } from "~/ui/icons/house.gen";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { NumberIcon } from "~/ui/icons/number.gen";
import { ProteinIcon } from "~/ui/icons/protein.gen";
import { ReceiptIcon } from "~/ui/icons/receipt.gen";
import { RefundIcon } from "~/ui/icons/refund.gen";
import { SleepStagesIcon } from "~/ui/icons/sleep-stages.gen";
import { SleepIcon } from "~/ui/icons/sleep.gen";
import { StepsIcon } from "~/ui/icons/steps.gen";
import { SystemIcon } from "~/ui/icons/system.gen";
import { TransitTimeIcon } from "~/ui/icons/transit-time.gen";
import { TrendIcon } from "~/ui/icons/trend.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";

/** Canonical semantic glyph for each `/explore` domain header and preset card. */
export const PLOT_DOMAIN_ICONS: Record<PlotDomain, Icon> = {
  finance: FinanceIcon,
  coaching: CoachingIcon,
  health: HealthIcon,
  shipments: ENTITY_ICONS.shipment,
  kitchen: CookIcon,
  household: HouseIcon,
  garden: GardenIcon,
  system: SystemIcon,
};

/** Canonical semantic glyph for each typed plot metric across `/explore`. */
const metricOverrides: Partial<Record<PlotMetricId, Icon>> = {
  // Finance
  "expense.spending_net": MoneyIcon,
  "expense.spending_gross": ReceiptIcon,
  "expense.spending_credits": RefundIcon,
  "expense.spending_cumulative": TrendIcon,
  "expense.spending_count": NumberIcon,
  // Coaching
  "coaching.trend_weight": WeightIcon,
  "coaching.scale_weight": WeightIcon,
  "coaching.expenditure": EnergyExpenditureIcon,
  "coaching.intake": CaloriesIcon,
  "coaching.protein": ProteinIcon,
  "coaching.carbs": CarbsIcon,
  "coaching.fat": FatIcon,
  "coaching.fiber": FiberIcon,
  // Utilities
  "utility.electricity": ElectricalIcon,
  "utility.electricity_peak": ElectricalIcon,
  "utility.electricity_off_peak": ElectricalIcon,
  // Health
  "health.sleep_duration": SleepIcon,
  "health.sleep_stages": SleepStagesIcon,
  "health.steps": StepsIcon,
  "health.active_energy": ActiveEnergyIcon,
  "health.resting_hr": HeartRateIcon,
  "health.sleeping_hr": HeartRateIcon,
  "health.hrv": HeartRateVariabilityIcon,
  "health.exercise_minutes": ExerciseIcon,
  "health.body_fat": BodyCompositionIcon,
  "health.bmi": BodyCompositionIcon,
  "health.lean_body_mass": BodyCompositionIcon,
  // System / AI
  "ai.charged_cost": AiIcon,
  "ai.standard_cost": AiIcon,
  "ai.calls_count": AiIcon,
};

/** Newly declared measures inherit their entity glyph without another registration. */
function plotMetricIcon(metric: PlotMetricDescriptor): Icon {
  const { id } = metric;
  const override = metricOverrides[id];
  if (override) return override;
  if (metric.source === "shipment" && !metric.additive) return TransitTimeIcon;
  const entity = metric.entity;
  if (entity && Object.hasOwn(ENTITY_ICONS, entity)) {
    return ENTITY_ICONS[entity as keyof typeof ENTITY_ICONS];
  }
  return PLOT_DOMAIN_ICONS[metric.domain];
}

export const PLOT_METRIC_ICONS = Object.fromEntries(
  PLOT_METRICS.map((metric) => [metric.id, plotMetricIcon(metric)]),
) as Record<PlotMetricId, Icon>;
