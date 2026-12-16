import type { ListSlotId } from "@cubby/schemas/entity-manifest";

import { entityCalendar } from "~/domains/calendar/ui/entity-calendar";
import type { ListSlotComponent } from "~/entity/entity-list/list-slot-types";

import { ProjectScheduleListSlot } from "./project-schedule";
import { ProjectsDashboard } from "./projects-dashboard";

const ProjectOverviewSlot: ListSlotComponent = (props) => (
  <ProjectsDashboard view="overview" {...props} />
);
const ProjectAnalyticsSlot: ListSlotComponent = (props) => (
  <ProjectsDashboard view="analytics" {...props} />
);
export const projectListSlots = {
  calendar: entityCalendar("project"),
  overview: ProjectOverviewSlot,
  schedule: ProjectScheduleListSlot,
  analytics: ProjectAnalyticsSlot,
} satisfies Record<ListSlotId<"project">, ListSlotComponent>;
