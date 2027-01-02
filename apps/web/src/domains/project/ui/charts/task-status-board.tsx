import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  ProjectTaskStatusBreakdown,
  TaskStatus,
} from "@cubby/schemas/project";
import { taskStatusValues } from "@cubby/schemas/project";
import { TASK_STATUS_LABELS } from "@cubby/schemas/task-fields";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import { RecordEmoji } from "~/entity/components/record-emoji";
import { entities, entityDetailParams } from "~/entity/entities";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { formatCount } from "~/lib/number-format";
import { getStatusChartColor } from "~/ui/data-ink/status-tone";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { Visualization } from "~/ui/data-ink/visualization";
import { TaskIcon } from "~/ui/icons/task.gen";
import { NoneValue } from "~/ui/primitives/none-value";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { Stack } from "~/ui/surfaces/stack";

/** `breakdown` -> per-status count lookup, in column order. */
function counts(row: ProjectTaskStatusBreakdown, status: TaskStatus): number {
  switch (status) {
    case "not_started":
      return row.notStarted;
    case "later":
      return row.later;
    case "in_progress":
      return row.inProgress;
    case "blocked":
      return row.blocked;
    case "done":
      return row.done;
  }
}

/**
 * `breakdown` is `dashboardSummary`'s `taskStatusByProject` — a per-project ×
 * status count computed server-side (see repo/project/dashboard-summary.ts),
 * one row per project already in `dashboardSummary`'s (active-by-default)
 * scope. `projects` supplies display names/start dates. Tasks with no
 * project ("Unassigned") aren't represented — `taskStatusByProject` is keyed
 * strictly by project id — a scope reduction from the old client-computed
 * version, which folded unassigned tasks into their own row.
 */
export function TaskStatusBoard({
  breakdown,
  projects,
}: {
  breakdown: ProjectTaskStatusBreakdown[];
  projects: ProjectOut[];
}) {
  const { rows, totalRows, statuses } = useMemo(() => {
    const projectMap = new Map(projects.map((p) => [p.id, p]));
    const statusSet = new Set<TaskStatus>();

    const allRows = breakdown
      .map((row) => {
        const proj = projectMap.get(row.projectId);
        const total = row.notStarted + row.later + row.inProgress + row.blocked;
        for (const status of taskStatusValues) {
          if (counts(row, status) > 0) statusSet.add(status);
        }
        return {
          projectId: row.projectId,
          projectShortcode: proj?.id ?? null,
          name: proj?.name ?? "Unknown project",
          emoji: proj ? fieldValueOf(proj.fields.emoji) : null,
          date: proj?.dates?.start ?? "",
          breakdown: row,
          remaining: total,
        };
      })
      // Most open work first, then most recently started.
      .filter((row) => row.remaining > 0)
      .sort((a, b) => {
        if (a.remaining !== b.remaining) return b.remaining - a.remaining;
        if (a.date && b.date) return b.date.localeCompare(a.date);
        if (a.date) return -1;
        if (b.date) return 1;
        return 0;
      });
    const rows = allRows.slice(0, 15);

    const statuses = taskStatusValues.filter((s) => statusSet.has(s));

    return { rows, totalRows: allRows.length, statuses };
  }, [breakdown, projects]);

  if (rows.length === 0) {
    return (
      <Visualization
        state={{ status: "empty" }}
        icon={TaskIcon}
        message={
          breakdown.length === 0
            ? "No task data."
            : "No active projects with open tasks."
        }
      />
    );
  }

  const maxCount = Math.max(
    1,
    ...rows.flatMap((r) => statuses.map((s) => counts(r.breakdown, s))),
  );

  const columns: StaticTableColumn<(typeof rows)[number]>[] = [
    {
      id: "project",
      header: "Project",
      rowHeader: true,
      cellClassName: "max-w-[150px] truncate font-medium",
      cell: (row) =>
        row.projectShortcode ? (
          <Link
            to={entities.project.routes.detail}
            params={entityDetailParams(row.projectShortcode)}
            className="hover:underline"
            title={row.name}
          >
            <span className="inline-flex max-w-full items-center gap-1">
              <RecordEmoji entity="project" emoji={row.emoji} size={12} />
              <span className="truncate">{row.name}</span>
            </span>
          </Link>
        ) : (
          <LazyTooltip content={row.name}>
            <button
              type="button"
              className="inline-flex max-w-full cursor-default items-center gap-1 rounded-chip text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RecordEmoji entity="project" emoji={row.emoji} size={12} />
              <span className="truncate">{row.name}</span>
            </button>
          </LazyTooltip>
        ),
    },
    ...statuses.map((status): StaticTableColumn<(typeof rows)[number]> => ({
      id: status,
      header: TASK_STATUS_LABELS[status],
      headClassName: "text-center",
      cellClassName: "text-center",
      cell: (row) => {
        const count = counts(row.breakdown, status);
        const intensity = count / maxCount;
        const color = getStatusChartColor(status);
        // Intensity tints the fill, never the figure: a faded whole cell left
        // light counts unreadable, worst on the dark canvas.
        return count > 0 ? (
          <span
            className="inline-flex h-6 min-w-8 items-center justify-center rounded-chip px-1.5 font-mono text-xs text-foreground tabular-nums"
            style={{
              backgroundColor: `color-mix(in oklab, ${color} ${Math.round(10 + intensity * 24)}%, transparent)`,
              boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${color} 40%, transparent)`,
            }}
          >
            {formatCount(count)}
          </span>
        ) : (
          <NoneValue />
        );
      },
    })),
  ];

  return (
    <Stack gap="xs">
      <StaticTable
        rows={rows}
        columns={columns}
        rowKey={(row) => row.projectId}
        className="text-xs"
        aria-label="Project task status board"
      />
      {totalRows > rows.length ? (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span className="tabular-nums">
            Showing {formatCount(rows.length)} of {formatCount(totalRows)}{" "}
            projects with open tasks.
          </span>
          <Link
            to="/projects"
            search={{ view: "table" }}
            className="text-link hover:underline"
          >
            View all projects
          </Link>
        </p>
      ) : null}
    </Stack>
  );
}

type ProjectOut = DetailRecordOf<"project">;
