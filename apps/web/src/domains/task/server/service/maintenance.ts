import { maintenanceHistoryOut } from "@cubby/schemas/household-maintenance";
import { projectShortcode } from "@cubby/schemas/identifiers";
import { taskFiltersSchema } from "@cubby/schemas/project";
import { rawTaskListItemOut } from "@cubby/schemas/work-raw-read";
import { z } from "zod";

import { projectScaffold } from "~/domains/project/server/repo/lookup";
import { resolveMaintenanceScope } from "~/domains/task/maintenance-scope";
import { taskScaffold } from "~/domains/task/server/repo/lookup";
import { maintenanceHistory } from "~/domains/task/server/repo/maintenance";
import type { Database } from "~/server/db";
import { listAll } from "~/server/generic/list/repo/list-all";

export async function getMaintenanceHistory(
  db: Database,
  filters: z.infer<typeof taskFiltersSchema>,
): Promise<z.infer<typeof maintenanceHistoryOut>> {
  const resolved = resolveMaintenanceScope(filters);
  const explicitProjectIds = (
    filters.projectId
      ? Array.isArray(filters.projectId)
        ? filters.projectId
        : [filters.projectId]
      : []
  ).flatMap((item) => {
    const parsed = projectShortcode.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
  const projects = (
    await listAll((pagination) =>
      projectScaffold.read(db, {
        filters:
          resolved.mode === "explicit-projects"
            ? { ids: resolved.explicitProjectIds }
            : {
                search: resolved.projectSearch,
                ...(explicitProjectIds.length > 0
                  ? { ids: explicitProjectIds }
                  : {}),
              },
        sorts: [{ orderBy: "name", direction: "asc" }],
        pagination,
      }),
    )
  ).data;
  const parsedProjects = projects.map((row) =>
    z.object({ id: projectShortcode, name: z.string() }).parse(row),
  );
  const projectIds = (
    resolved.mode === "explicit-projects"
      ? parsedProjects
      : parsedProjects.filter((row) =>
          row.name.toLowerCase().includes(resolved.projectSearch.toLowerCase()),
        )
  ).map((row) => row.id);
  const tasks = (
    await listAll((pagination) =>
      taskScaffold.read(db, {
        filters: resolved.taskFilters,
        pagination,
        sorts: [{ orderBy: "name", direction: "asc" }],
      }),
    )
  ).data;
  return {
    groups: maintenanceHistory(
      tasks.map((row) => rawTaskListItemOut.parse(row)),
    ),
    projectIds,
  };
}
