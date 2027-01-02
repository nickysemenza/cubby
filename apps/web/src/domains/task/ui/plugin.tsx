import { headerAction, listSlotsFrom, named } from "~/domains/plugin-helpers";
import { VerbMenuItem } from "~/entity/actions/action-verb-ui";
import {
  defineEntityAction,
  lazyEntityActionModule,
} from "~/entity/actions/entity-action-definition";
import type {
  EntityActionHandles,
  EntityActionResolutionContext,
  EntityActionRow,
} from "~/entity/actions/entity-actions";
import { serverActionState } from "~/entity/actions/server-action-state";
import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import { useUpdateMutation } from "~/entity/hooks/use-update-mutation";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { householdLocalDate } from "~/lib/household-date";

const taskList = listSlotsFrom(() =>
  import("./list-slots").then((m) => m.taskListSlots),
);

const tracker = lazyEntityActionModule(
  () => import("./tracker-entity-actions"),
);

function useCompleteTaskAction(): EntityActionHandles {
  const update = useUpdateMutation({
    mutationFn: entityMutationOptionsFactory("task", "update"),
    entity: "task",
  });
  const open = (row: EntityActionRow) =>
    serverActionState(row, "complete")?.enabled === true;
  const complete = async (row: EntityActionRow) => {
    if (!open(row)) return false;
    await update.mutateAsync({
      id: row.id,
      data: { status: "done", completedOn: householdLocalDate() },
    });
    return true;
  };
  return {
    run: async (rows) => {
      const results = await Promise.all(rows.map(complete));
      return { success: results.every(Boolean) };
    },
    availability: ({ rows }: EntityActionResolutionContext) =>
      rows.length > 0 && rows.every(open)
        ? { status: "available" }
        : { status: "hidden" },
    rowMenuItem: (row) =>
      open(row) ? (
        <VerbMenuItem
          verb="complete"
          onSelect={(event) => {
            event.stopPropagation();
            void complete(row);
          }}
        />
      ) : null,
    dialog: null,
  };
}

export const plugin = defineEntityWebPlugin("task")({
  headerAction: headerAction<"task">(() =>
    named(import("./maintenance-undo-action"), "MaintenanceUndoAction"),
  ),
  listSlots: {
    calendar: taskList("calendar"),
    agenda: taskList("agenda"),
    maintenance: taskList("maintenance"),
  },
  entityActions: [
    defineEntityAction({
      id: "complete-task",
      verb: "complete",
      entities: ["task"],
      arity: "both",
      surfaces: ["row", "selection", "inspector", "detail"],
      group: "primary",
      priority: 40,
      use: useCompleteTaskAction,
    }),
    defineEntityAction({
      id: "create-project",
      verb: "createProjectFrom",
      entities: ["task"],
      arity: "both",
      surfaces: ["selection"],
      group: "organize",
      priority: 500,
      preserveSelection: true,
      ...tracker((m) => m.useCreateProjectFromTasksAction),
    }),
  ],
});
