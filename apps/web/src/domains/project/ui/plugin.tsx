import { fieldValueOf } from "@cubby/schemas/field-envelope";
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
  recordOverview: {
    applies: (record) => fieldValueOf(record.fields.kind) === "residence",
    component: lazy(() =>
      named(import("./project-finance"), "ResidenceFinance"),
    ),
  },
  detailSlots: {
    schedule: detailSlot(() => named(import("./slots"), "ProjectSchedule")),
    budget: detailSlot(() => named(import("./slots"), "ProjectBudget")),
    contribution: detailSlot(() =>
      named(import("./slots"), "ProjectContribution"),
    ),
    analytics: detailSlot(() => named(import("./slots"), "ProjectAnalytics")),
  },
  listSlots: {
    calendar: projectList("calendar"),
    overview: projectList("overview"),
    schedule: projectList("schedule"),
    analytics: projectList("analytics"),
  },
  detailSummaryCover: true,
  detailSummaryAction: "Report",
  detailSummary: lazy(() =>
    named(import("./project-summary"), "ProjectSummary"),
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
