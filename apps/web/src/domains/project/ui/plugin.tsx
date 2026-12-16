import { lazy } from "react";

import { useBulkEditEntityAction } from "~/entity/actions/bulk-edit-entity-action";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import type { EntityActionHandles } from "~/entity/actions/entity-actions";
import { projectListRenderers } from "~/entity/display/list-renderers/project";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";
import { detailSlot, listSlotsFrom, named } from "~/features/plugin-helpers";

const projectList = listSlotsFrom(() =>
  import("~/domains/project/ui/list-slots").then((m) => m.projectListSlots),
);

function useSetProjectStatusAction(): EntityActionHandles {
  return useBulkEditEntityAction("project", {
    verb: "setStatus",
    fields: ["status"],
  });
}

export const plugin = defineEntityWebPlugin("project")({
  detailSlots: {
    schedule: detailSlot(() =>
      named(import("~/domains/project/ui/slots"), "ProjectSchedule"),
    ),
    budget: detailSlot(() =>
      named(import("~/domains/project/ui/slots"), "ProjectBudget"),
    ),
    contribution: detailSlot(() =>
      named(import("~/domains/project/ui/slots"), "ProjectContribution"),
    ),
    analytics: detailSlot(() =>
      named(import("~/domains/project/ui/slots"), "ProjectAnalytics"),
    ),
  },
  listSlots: {
    calendar: projectList("calendar"),
    overview: projectList("overview"),
    schedule: projectList("schedule"),
    analytics: projectList("analytics"),
  },
  detailSummary: lazy(() =>
    named(import("~/domains/project/ui/project-summary"), "ProjectSummary"),
  ),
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
