import type { ListSlotId } from "@cubby/schemas/entity-manifest";

import { entityCalendar } from "~/domains/calendar/ui/entity-calendar";
import { ProjectScheduleListSlot } from "~/domains/project/ui/project-schedule";
import { ProjectsDashboard } from "~/domains/project/ui/projects-dashboard";
import type { ListSlotComponent } from "~/entity/entity-list/list-slot-types";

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
