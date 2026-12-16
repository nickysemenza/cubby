import type { TaskFilters } from "@cubby/schemas/project";
import type { ReactNode } from "react";
import { lazy, Suspense, useCallback, useMemo } from "react";

import { SubtaskProgress } from "~/domains/task/ui/subtask-progress";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import type { UseEntityListReturn } from "~/entity/hooks/use-entity-list";
import { defineListOverride } from "~/entity/list-columns/types";

/** The week strip reads the Calendar; its code loads beside the table. */
const TasksDateStrip = lazy(() =>
  import("~/domains/task/ui/tasks-date-strip").then(
    ({ TasksDateStrip: Strip }) => ({
      default: Strip,
    }),
  ),
);

/** `N/M` checklist chip after a parent task's name. */
const subtaskCountSuffix = (row: TaskOut): ReactNode => (
  <SubtaskProgress done={row.doneSubtaskCount} total={row.subtaskCount} />
);

/** Holds the strip's row height while its code loads, so the table stays put. */
function StripPlaceholder() {
  return (
    <div
      aria-hidden
      data-tasks-date-strip=""
      className="min-h-8 border-b border-border max-sm:min-h-22"
    />
  );
}

export const taskListOverride = defineListOverride<TaskOut, TaskFilters>({
  use({ search }) {
    const list = useMemo(
      () => ({
        deletable: true as const,
        nameSuffix: subtaskCountSuffix,
      }),
      [],
    );
    const above = useCallback(
      ({ inspection }: UseEntityListReturn<TaskOut, TaskFilters>) => (
        <Suspense fallback={<StripPlaceholder />}>
          <TasksDateStrip
            search={search}
            rowInspector={{
              open: inspection.isInspectorOpen,
              key: inspection.preview?.id,
              close: inspection.closePreview,
            }}
          />
        </Suspense>
      ),
      [search],
    );
    return {
      list,
      above: !search.view || search.view === "table" ? above : undefined,
    };
  },
});

type TaskOut = DetailRecordOf<"task">;
