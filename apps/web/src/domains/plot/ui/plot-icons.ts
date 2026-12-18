import type { PlotDomain, PlotMetricId } from "@cubby/schemas/plot";

import type { Icon } from "~/ui/icon";
import { ActiveEnergyIcon } from "~/ui/icons/active-energy.gen";
import { AiIcon } from "~/ui/icons/ai.gen";
import { BodyCompositionIcon } from "~/ui/icons/body-composition.gen";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { CarbsIcon } from "~/ui/icons/carbs.gen";
import { CoachingIcon } from "~/ui/icons/coaching.gen";
import { CookIcon } from "~/ui/icons/cook.gen";
import { EmailIcon } from "~/ui/icons/email.gen";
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
  // Health
  "health.sleep_duration": SleepIcon,
  "health.sleep_stages": SleepStagesIcon,
  "health.steps": StepsIcon,
  "health.active_energy": ActiveEnergyIcon,
  "health.resting_hr": HeartRateIcon,
  "health.hrv": HeartRateVariabilityIcon,
  "health.exercise_minutes": ExerciseIcon,
  "health.body_fat": BodyCompositionIcon,
  // Shipments & purchases
  "shipment.count": ShipmentIcon,
  "shipment.order_to_delivery_p50_days": TransitTimeIcon,
  "shipment.order_to_delivery_p90_days": TransitTimeIcon,
  "shipment.notice_to_delivery_p50_days": TransitTimeIcon,
  "shipment.notice_to_delivery_p90_days": TransitTimeIcon,
  "shipment.transit_p50_hours": TransitTimeIcon,
  "shipment.transit_p90_hours": TransitTimeIcon,
  "purchase.count": PurchaseIcon,
  // Kitchen, household, garden
  "meal.count": MealIcon,
  "task.completed": TaskIcon,
  "gardenEntry.count": GardenEntryIcon,
  "inventory.received": InventoryIcon,
  "financialTransaction.count": FinanceIcon,
  "planting.count": GardenIcon,
  "run.count": SystemIcon,
  "email.count": EmailIcon,
  // System / AI
  "ai.charged_cost": AiIcon,
  "ai.standard_cost": AiIcon,
  "ai.calls_count": AiIcon,
};
