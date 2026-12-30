import { lazy } from "react";

import { detailSlot, listSlotsFrom, named } from "~/domains/plugin-helpers";
import { useBulkEditEntityAction } from "~/entity/actions/bulk-edit-entity-action";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import type { EntityActionHandles } from "~/entity/actions/entity-actions";
import { projectListRenderers } from "~/entity/display/list-renderers/project";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

const projectList = listSlotsFrom(() =>
  import("./list-slots").then((m) => m.projectListSlots),
);

function useSetProjectStatusAction(): EntityActionHandles {
  return useBulkEditEntityAction("project", {
    verb: "setStatus",
    fields: ["status"],
  });
}

export const plugin = defineEntityWebPlugin("project")({
  detailSlots: {
    report: implemented({
      component: lazy(() =>
        named(import("./project-summary"), "ProjectReportSlot"),
      ),
      untitled: true,
    }),
    schedule: detailSlot(() =>
      named(import("./project-schedule"), "ProjectSchedule"),
    ),
    analytics: implemented({
      component: lazy(() =>
        named(import("./project-summary"), "ProjectAnalyticsSlot"),
      ),
      untitled: true,
    }),
  },
  listSlots: {
    calendar: projectList("calendar"),
    overview: projectList("overview"),
    schedule: projectList("schedule"),
    analytics: projectList("analytics"),
  },
  listRenderers: {
    "task-progress": implemented(projectListRenderers["task-progress"]),
  },
  entityActions: [
    defineEntityAction({
      id: "set-project-status",
      verb: "setStatus",
      entities: ["project"],
      arity: "both",
      group: "organize",
      priority: 200,
      use: useSetProjectStatusAction,
    }),
  ],
});
