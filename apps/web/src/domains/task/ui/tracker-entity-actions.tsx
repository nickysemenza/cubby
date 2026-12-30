import {
  parseShortcodeFor,
  type TaskShortcode,
} from "@cubby/schemas/identifiers";
import { useState } from "react";

import { CreateProjectFromTasksDialog } from "~/domains/task/ui/create-project-from-tasks-dialog";
import type { EntityActionHandles } from "~/entity/actions/entity-actions";

export function useCreateProjectFromTasksAction(): EntityActionHandles {
  const [taskIds, setTaskIds] = useState<TaskShortcode[]>([]);
  return {
    run: async (rows) => {
      setTaskIds(rows.map((row) => parseShortcodeFor("task", row.id)));
      return { success: true };
    },
    rowMenuItem: () => null,
    dialog: taskIds.length > 0 && (
      <CreateProjectFromTasksDialog
        open
        onOpenChange={(open) => {
          if (!open) setTaskIds([]);
        }}
        taskIds={taskIds}
      />
    ),
  };
}
