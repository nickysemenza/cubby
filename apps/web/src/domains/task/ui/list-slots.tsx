import type { ListSlotId } from "@cubby/schemas/entity-manifest";
import { useQueryClient } from "@tanstack/react-query";

import { entityCalendar } from "~/domains/calendar/ui/entity-calendar";
import { MaintenanceView } from "~/domains/task/ui/maintenance-view";
import { NextTasks } from "~/domains/task/ui/next-tasks";
import { TasksStatsStrip } from "~/domains/task/ui/tasks-stats-strip";
import type {
  ListSlotComponent,
  ListSlotProps,
} from "~/entity/entity-list/list-slot-types";
import { getEntityFilters } from "~/entity/filter-manifest";
import {
  buildFiltersFromManifest,
  filterGetterFromSearch,
  type FilterSearch,
} from "~/entity/filters";
import { useEntityMetadata } from "~/entity/metadata";
import { Stack } from "~/ui/surfaces/stack";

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
