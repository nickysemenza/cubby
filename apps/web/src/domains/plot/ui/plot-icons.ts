import type { PlotDomain, PlotMetricId } from "@cubby/schemas/plot";

import type { Icon } from "~/ui/icon";
import { ActiveEnergyIcon } from "~/ui/icons/active-energy.gen";
import { AiIcon } from "~/ui/icons/ai.gen";
import { BodyCompositionIcon } from "~/ui/icons/body-composition.gen";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { CarbsIcon } from "~/ui/icons/carbs.gen";
import { CoachingIcon } from "~/ui/icons/coaching.gen";
import { CookIcon } from "~/ui/icons/cook.gen";
import { EnergyExpenditureIcon } from "~/ui/icons/energy-expenditure.gen";
import { ExerciseIcon } from "~/ui/icons/exercise.gen";
import { FatIcon } from "~/ui/icons/fat.gen";
import { FiberIcon } from "~/ui/icons/fiber.gen";
import { FinanceIcon } from "~/ui/icons/finance.gen";
import { GardenEntryIcon } from "~/ui/icons/garden-entry.gen";
import { GardenIcon } from "~/ui/icons/garden.gen";
import { HealthIcon } from "~/ui/icons/health.gen";
import { HeartRateVariabilityIcon } from "~/ui/icons/heart-rate-variability.gen";
import { HeartRateIcon } from "~/ui/icons/heart-rate.gen";
import { HouseIcon } from "~/ui/icons/house.gen";
import { InventoryIcon } from "~/ui/icons/inventory.gen";
import { MealIcon } from "~/ui/icons/meal.gen";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { NumberIcon } from "~/ui/icons/number.gen";
import { ProteinIcon } from "~/ui/icons/protein.gen";
import { PurchaseIcon } from "~/ui/icons/purchase.gen";
import { ReceiptIcon } from "~/ui/icons/receipt.gen";
import { RefundIcon } from "~/ui/icons/refund.gen";
import { ShipmentIcon } from "~/ui/icons/shipment.gen";
import { SleepStagesIcon } from "~/ui/icons/sleep-stages.gen";
import { SleepIcon } from "~/ui/icons/sleep.gen";
import { StepsIcon } from "~/ui/icons/steps.gen";
import { SystemIcon } from "~/ui/icons/system.gen";
import { TaskIcon } from "~/ui/icons/task.gen";
import { TransitTimeIcon } from "~/ui/icons/transit-time.gen";
import { TrendIcon } from "~/ui/icons/trend.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";

/** Canonical semantic glyph for each `/explore` domain header and preset card. */
export const PLOT_DOMAIN_ICONS: Record<PlotDomain, Icon> = {
  finance: FinanceIcon,
  coaching: CoachingIcon,
  health: HealthIcon,
  shipments: ShipmentIcon,
  kitchen: CookIcon,
  household: HouseIcon,
  garden: GardenIcon,
  system: SystemIcon,
};

/** Canonical semantic glyph for each typed plot metric across `/explore`. */
export const PLOT_METRIC_ICONS: Record<PlotMetricId, Icon> = {
  // Finance
  spending_net: MoneyIcon,
  spending_gross: ReceiptIcon,
  spending_credits: RefundIcon,
  spending_cumulative: TrendIcon,
  spending_count: NumberIcon,
  // Coaching
  coaching_trend_weight: WeightIcon,
  coaching_scale_weight: WeightIcon,
  coaching_expenditure: EnergyExpenditureIcon,
  coaching_intake: CaloriesIcon,
  coaching_protein: ProteinIcon,
  coaching_carbs: CarbsIcon,
  coaching_fat: FatIcon,
  coaching_fiber: FiberIcon,
  // Health
  health_sleep_duration: SleepIcon,
  health_sleep_stages: SleepStagesIcon,
  health_steps: StepsIcon,
  health_active_energy: ActiveEnergyIcon,
  health_resting_hr: HeartRateIcon,
  health_hrv: HeartRateVariabilityIcon,
  health_exercise_minutes: ExerciseIcon,
  health_body_fat: BodyCompositionIcon,
  // Shipments & purchases
  shipments_count: ShipmentIcon,
  shipments_transit_p50_hours: TransitTimeIcon,
  shipments_transit_p90_hours: TransitTimeIcon,
  purchases_count: PurchaseIcon,
  // Kitchen, household, garden
  meals_count: MealIcon,
  tasks_completed_count: TaskIcon,
  garden_entries_count: GardenEntryIcon,
  inventory_received_count: InventoryIcon,
  // System / AI
  ai_charged_cost: AiIcon,
  ai_standard_cost: AiIcon,
  ai_calls_count: AiIcon,
};
