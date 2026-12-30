import {
  type ProjectShortcode,
  projectShortcode,
} from "@cubby/schemas/identifiers";
import type { TaskFilters } from "@cubby/schemas/project";

export type ResolvedMaintenanceScope =
  | {
      mode: "explicit-projects";
      taskFilters: TaskFilters;
      explicitProjectIds: ProjectShortcode[];
    }
  | {
      mode: "name-search";
      taskFilters: TaskFilters;
      projectSearch: string;
    };

function extractProjectIds(
  value: TaskFilters["projectId"],
): ProjectShortcode[] {
  if (!value) return [];
  const raw = Array.isArray(value) ? value : [value];
  const parsed: ProjectShortcode[] = [];
  for (const item of raw) {
    const result = projectShortcode.safeParse(item);
    if (result.success) parsed.push(result.data);
  }
  return parsed;
}

/**
 * Any nonempty `maintenanceProjectSearch` selects `name-search` (preserving any
 * `projectId` filter on `taskFilters`). Otherwise, parseable `projectId`
 * shortcodes select `explicit-projects` so renaming a selected maintenance
 * project preserves its tasks, completion cadence, and spending; when neither
 * is supplied, the legacy `"maintenance"` name search remains active until live
 * household membership coverage is confirmed.
 */
export function resolveMaintenanceScope(
  filters: TaskFilters,
): ResolvedMaintenanceScope {
  const explicitProjectIds = extractProjectIds(filters.projectId);
  if (explicitProjectIds.length > 0 && !filters.maintenanceProjectSearch) {
    return {
      mode: "explicit-projects",
      taskFilters: filters,
      explicitProjectIds,
    };
  }
  const projectSearch = filters.maintenanceProjectSearch ?? "maintenance";
  return {
    mode: "name-search",
    taskFilters: {
      ...filters,
      maintenanceProjectSearch: projectSearch,
    },
    projectSearch,
  };
}
