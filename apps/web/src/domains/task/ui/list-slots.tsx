import {
  buildFiltersFromManifest,
  filterGetterFromSearch,
  type FilterSearch,
} from "@cubby/schemas/entity-definitions/list-filters";
import type { ListSlotId } from "@cubby/schemas/entity-manifest";
import { useQueryClient } from "@tanstack/react-query";

import { entityCalendar } from "~/domains/calendar/ui/entity-calendar";
import type {
  ListSlotComponent,
  ListSlotProps,
} from "~/entity/entity-list/list-slot-types";
import { getEntityFilters } from "~/entity/filter-manifest";
import { useEntityMetadata } from "~/entity/metadata";
import { Stack } from "~/ui/surfaces/stack";

import { MaintenanceView } from "./maintenance-view";
import { NextTasks } from "./next-tasks";
import { TasksStatsStrip } from "./tasks-stats-strip";

/** The renderers take the manifest filters, read straight from the URL. */
const useRendererFilters = (search: ListSlotProps["search"]) => {
  const queryClient = useQueryClient();
  useEntityMetadata("task");
  const specs = getEntityFilters(queryClient, "task");
  // SAFETY: the route validated `search` through the task's generated schema.
  return buildFiltersFromManifest(
    specs,
    filterGetterFromSearch(specs, search as FilterSearch),
  );
};

/** Next is the explicitly labeled actionable-work renderer. */
function TaskAgendaSlot({ search }: ListSlotProps) {
  const filters = useRendererFilters(search);
  return (
    <Stack gap="md">
      <TasksStatsStrip />
      <NextTasks filters={filters} />
    </Stack>
  );
}

function TaskMaintenanceSlot(props: ListSlotProps) {
  return (
    <MaintenanceView {...props} filters={useRendererFilters(props.search)} />
  );
}

export const taskListSlots = {
  calendar: entityCalendar("task"),
  agenda: TaskAgendaSlot,
  maintenance: TaskMaintenanceSlot,
} satisfies Record<ListSlotId<"task">, ListSlotComponent>;
