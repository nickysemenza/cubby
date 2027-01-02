import type { NavIconName } from "@cubby/schemas/sidebar-manifest";

import type { Icon } from "~/ui/icon";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { ApparelIcon } from "~/ui/icons/apparel.gen";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { CashFlowIcon } from "~/ui/icons/cash-flow.gen";
import { ContributionsIcon } from "~/ui/icons/contributions.gen";
import { FileImportIcon } from "~/ui/icons/file-import.gen";
import { GardenIcon } from "~/ui/icons/garden.gen";
import { GraphIcon } from "~/ui/icons/graph.gen";
import { HandledIcon } from "~/ui/icons/handled.gen";
import { InsightsIcon } from "~/ui/icons/insights.gen";
import { LabelsIcon } from "~/ui/icons/labels.gen";
import { MaintenanceIcon } from "~/ui/icons/maintenance.gen";
import { PlanIcon } from "~/ui/icons/plan.gen";
import { PointsIcon } from "~/ui/icons/points.gen";
import { RankingsIcon } from "~/ui/icons/rankings.gen";
import { RecordsIcon } from "~/ui/icons/records.gen";
import { RulesIcon } from "~/ui/icons/rules.gen";
import { ShoppingListIcon } from "~/ui/icons/shopping-list.gen";
import { SourcesIcon } from "~/ui/icons/sources.gen";
import { SpendingCategoryIcon } from "~/ui/icons/spending-category.gen";
import { SystemIcon } from "~/ui/icons/system.gen";
import { TableIcon } from "~/ui/icons/table.gen";
import { TodayIcon } from "~/ui/icons/today.gen";
import { WhatCanIMakeIcon } from "~/ui/icons/what-can-i-make.gen";
import { WorkIcon } from "~/ui/icons/work.gen";

/** Glyph components for the icon names the navigation manifest declares. */
export const navIcons: Record<NavIconName, Icon> = {
  activity: ActivityIcon,
  apparel: ApparelIcon,
  calendar: CalendarIcon,
  cashFlow: CashFlowIcon,
  contributions: ContributionsIcon,
  fileImport: FileImportIcon,
  garden: GardenIcon,
  graph: GraphIcon,
  handled: HandledIcon,
  insights: InsightsIcon,
  labels: LabelsIcon,
  maintenance: MaintenanceIcon,
  plan: PlanIcon,
  points: PointsIcon,
  rankings: RankingsIcon,
  records: RecordsIcon,
  rules: RulesIcon,
  shoppingList: ShoppingListIcon,
  sources: SourcesIcon,
  spendingCategory: SpendingCategoryIcon,
  system: SystemIcon,
  table: TableIcon,
  today: TodayIcon,
  whatCanIMake: WhatCanIMakeIcon,
  work: WorkIcon,
};
