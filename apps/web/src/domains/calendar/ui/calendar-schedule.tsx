import type { EntityRef } from "@cubby/schemas/entity";
import { TASK_STATUS_LABELS } from "@cubby/schemas/task-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";

import {
  ScheduleGrid,
  type ScheduleRow,
  type ScheduleScale,
  type ScheduleSegment,
  type ScheduleWindow,
} from "~/domains/schedule/ui/schedule-grid";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailLink } from "~/entity/entities";
import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import type { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { householdLocalDate } from "~/lib/household-date";
import { effectiveTaskDueDate } from "~/lib/task-dates";
import { Picker } from "~/ui/forms/picker";
import { InProgressIcon } from "~/ui/icons/in-progress.gen";
import { IncompleteIcon } from "~/ui/icons/incomplete.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";

type CalendarScheduleOut = Awaited<ReturnType<typeof calendar.timeline.call>>;

const milestoneFields = [
  ["season.start", "Sowed"],
  ["transplantedOn", "Transplanted"],
  ["season.end", "Finished"],
] as const;

/** Preserve one record row while rendering each known lifecycle date. */
function calendarScheduleRows(
  data: CalendarScheduleOut,
  windowEnd: string,
): ScheduleRow[] {
  const tasks: ScheduleRow[] = data.tasks.map((task) => {
    const first = task.due?.start ?? task.due?.end ?? null;
    const last = effectiveTaskDueDate(task);
    const segments: ScheduleSegment[] =
      first && last
        ? [
            {
              id: `task:${task.id}:due`,
              label: "Due",
              startDate: first < last ? first : last,
              endDate: first < last ? last : first,
              variant: "range",
            },
          ]
        : [];
    return {
      id: `task:${task.id}`,
      name: task.name,
      depth: 1,
      meta: [TASK_STATUS_LABELS[task.status], task.projectName]
        .filter(Boolean)
        .join(" · "),
      metaShort: TASK_STATUS_LABELS[task.status],
      segments,
      noDateLabel: "No due date",
    };
  });
  const plantings: ScheduleRow[] = data.plantings.map((planting) => ({
    id: `planting:${planting.id}`,
    name: planting.displayName,
    depth: 1,
    meta: [planting.locationName, planting.plannedWindow]
      .filter(Boolean)
      .join(" · "),
    metaShort: planting.locationName ?? undefined,
    segments: plantingSegments(planting, windowEnd),
    noDateLabel: "No milestone date",
  }));
  const group = (
    id: string,
    name: string,
    rows: ScheduleRow[],
  ): ScheduleRow[] =>
    rows.length
      ? [
          {
            id,
            name,
            depth: 0,
            group: true,
            meta: String(rows.length),
            segments: [],
          },
          ...rows,
        ]
      : [];
  return [
    ...group("group:tasks", "Tasks", tasks),
    ...group("group:plantings", "Plantings", plantings),
  ];
}

const TASK_COLOR = "var(--brand-domain-plan)";
const GARDEN_COLOR = "var(--brand-domain-garden)";

function plantingSegments(
  planting: CalendarScheduleOut["plantings"][number],
  windowEnd: string,
): ScheduleSegment[] {
  const segments: ScheduleSegment[] = [];
  const seasonStart = planting.season?.start ?? planting.transplantedOn;
  const seasonEnd =
    planting.season?.end ?? (planting.finished ? null : windowEnd);
  if (seasonStart && seasonEnd && seasonStart <= seasonEnd) {
    segments.push({
      id: `planting:${planting.id}:season`,
      label: "In the ground",
      startDate: seasonStart,
      endDate: seasonEnd,
      variant: "range",
      color: GARDEN_COLOR,
    });
  }
  for (const [field, label] of milestoneFields) {
    const date =
      field === "season.start"
        ? planting.season?.start
        : field === "season.end"
          ? planting.season?.end
          : planting[field];
    if (date) {
      segments.push({
        id: `planting:${planting.id}:${field}`,
        label,
        startDate: date,
        variant: "milestone",
        color: GARDEN_COLOR,
      });
    }
  }
  if (planting.plannedTransplantOn && !planting.transplantedOn) {
    segments.push({
      id: `planting:${planting.id}:plannedTransplantOn`,
      label: "Planned transplant",
      startDate: planting.plannedTransplantOn,
      variant: "reference",
      color: GARDEN_COLOR,
    });
  }
  return segments;
}

/**
 * Packed lanes: one group per Project and per garden bed, its records packed
 * side by side, and one last group for what has no date. A planting draws its
 * season as a bar under its milestones; one with no finish date runs to the
 * window's end.
 */
function calendarSchedulePackedRows(
  data: CalendarScheduleOut,
  windowEnd: string,
  today: string,
): ScheduleRow[] {
  type Group = {
    name: string;
    rows: ScheduleRow[];
    done: number;
    late: number;
  };
  const projects = new Map<string, Group>();
  const beds = new Map<string, Group>();
  const undated: ScheduleRow[] = [];
  const groupOf = (groups: Map<string, Group>, name: string) => {
    const known = groups.get(name);
    if (known) return known;
    const group = { name, rows: [], done: 0, late: 0 };
    groups.set(name, group);
    return group;
  };

  for (const task of data.tasks) {
    const first = task.due?.start ?? task.due?.end ?? null;
    const last = effectiveTaskDueDate(task);
    const done = task.status === "done";
    const late = !done && last !== null && last < today;
    const row: ScheduleRow = {
      id: `task:${task.id}`,
      name: task.name,
      depth: 1,
      meta: late ? "Overdue" : TASK_STATUS_LABELS[task.status],
      mark: late ? (
        <WarningIcon aria-hidden />
      ) : done ? (
        <SuccessIcon aria-hidden />
      ) : task.status === "in_progress" ? (
        <InProgressIcon aria-hidden />
      ) : (
        <IncompleteIcon aria-hidden />
      ),
      tone: late ? "late" : done ? "muted" : undefined,
      segments:
        first && last
          ? [
              {
                id: `task:${task.id}:due`,
                label: "Due",
                startDate: first < last ? first : last,
                endDate: first < last ? last : first,
                variant: "range",
                color: TASK_COLOR,
              },
            ]
          : [],
      noDateLabel: "No due date",
    };
    if (row.segments.length === 0) {
      undated.push(row);
      continue;
    }
    const group = groupOf(projects, task.projectName ?? "No project");
    group.rows.push(row);
    if (done) group.done += 1;
    if (late) group.late += 1;
  }

  for (const planting of data.plantings) {
    const row: ScheduleRow = {
      id: `planting:${planting.id}`,
      name: planting.displayName,
      depth: 1,
      meta: planting.plannedWindow ?? undefined,
      segments: plantingSegments(planting, windowEnd),
      noDateLabel: "No milestone date",
    };
    if (row.segments.length === 0) undated.push(row);
    else groupOf(beds, planting.locationName ?? "No bed").rows.push(row);
  }

  const byName = (a: Group, b: Group) => a.name.localeCompare(b.name);
  const header = (id: string, name: string, meta: string): ScheduleRow => ({
    id,
    name,
    depth: 0,
    group: true,
    meta,
    segments: [],
  });
  return [
    ...[...projects.values()]
      .sort(byName)
      .flatMap((group) => [
        header(
          `group:project:${group.name}`,
          group.name,
          [
            `${group.done} of ${group.rows.length} done`,
            group.late ? `${group.late} overdue` : null,
          ]
            .filter(Boolean)
            .join(" · "),
        ),
        ...group.rows,
      ]),
    ...[...beds.values()]
      .sort(byName)
      .flatMap((group) => [
        header(
          `group:bed:${group.name}`,
          group.name,
          countLabel(group.rows.length, "planting"),
        ),
        ...group.rows,
      ]),
    ...(undated.length > 0
      ? [
          header(
            "group:undated",
            "No date",
            countLabel(undated.length, "record"),
          ),
          ...undated,
        ]
      : []),
  ];
}

const SCHEDULE_LAYOUT_OPTIONS = [
  { value: "packed", label: "Packed lanes" },
  { value: "rows", label: "One row per record" },
] as const;

interface CalendarScheduleProps {
  data: CalendarScheduleOut;
  window: ScheduleWindow;
  layout: "packed" | "rows";
  zoom: ScheduleScale;
  onLayoutChange: (layout: "packed" | "rows") => void;
  onZoomChange: (zoom: ScheduleScale) => void;
  anchorDate: string;
}

function renderScheduleLabel(row: ScheduleRow) {
  if (row.id.startsWith("task:")) {
    return (
      <EntityRefLink
        entity="task"
        data={{ id: row.id.slice("task:".length), name: row.name }}
      />
    );
  }
  if (row.id.startsWith("planting:")) {
    return (
      <EntityRefLink
        entity="planting"
        data={{ id: row.id.slice("planting:".length), name: row.name }}
      />
    );
  }
  return row.name;
}

export function CalendarSchedule({
  data,
  window,
  layout,
  zoom,
  onLayoutChange,
  onZoomChange,
  anchorDate,
}: CalendarScheduleProps) {
  const navigate = useNavigate();
  const mobile = useIsMobile();
  const showsRecordLinks = mobile || layout === "rows";
  const today = householdLocalDate();
  const rows = useMemo(
    () =>
      layout === "packed"
        ? calendarSchedulePackedRows(data, window.endDate, today)
        : calendarScheduleRows(data, window.endDate),
    [data, layout, today, window.endDate],
  );
  const refs = useMemo<EntityRef[]>(
    () =>
      showsRecordLinks
        ? [
            ...data.tasks.map((task) => ({
              entityKind: "task" as const,
              entityId: task.id,
            })),
            ...data.plantings.map((planting) => ({
              entityKind: "planting" as const,
              entityId: planting.id,
            })),
          ]
        : [],
    [data, showsRecordLinks],
  );
  const onRowActivate = useCallback(
    (row: ScheduleRow) => {
      if (row.id.startsWith("task:")) {
        void navigate(entityDetailLink("task", row.id.slice("task:".length)));
      } else if (row.id.startsWith("planting:")) {
        void navigate(
          entityDetailLink("planting", row.id.slice("planting:".length)),
        );
      }
    },
    [navigate],
  );
  return (
    <div className="space-y-2">
      <Picker
        mode="segmented"
        label="Schedule rows"
        className="max-md:hidden"
        options={SCHEDULE_LAYOUT_OPTIONS}
        value={layout}
        onValueChange={(value) =>
          onLayoutChange(value === "rows" ? "rows" : "packed")
        }
      />
      <EntityDisplayImagesProvider refs={refs}>
        <ScheduleGrid
          rows={rows}
          window={window}
          layout={layout}
          viewport={{ anchorDate, scale: zoom, onScaleChange: onZoomChange }}
          ariaLabel="Tasks and plantings schedule"
          renderLabel={renderScheduleLabel}
          onRowActivate={onRowActivate}
        />
      </EntityDisplayImagesProvider>
    </div>
  );
}
