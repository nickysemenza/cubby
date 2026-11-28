import {
  type EditWorkSchedule,
  type WorkSchedule,
} from "@cubby/schemas/kernel/work-windows";

import { getDatabaseFreshnessNamespace } from "~/server/cf-env";
import { createAppError } from "~/server/errors/app-error";
import { setWorkScheduleSnapshot } from "~/server/kernel/work-schedule-context";

export { readWorkSchedule } from "~/server/kernel/work-schedule-context";

export async function editWorkSchedule(
  input: EditWorkSchedule,
): Promise<WorkSchedule> {
  const namespace = getDatabaseFreshnessNamespace();
  if (!namespace)
    throw new Error("Household work schedule storage is unavailable");
  const result = await namespace
    .getByName("household", { locationHint: "wnam" })
    .editWorkSchedule(input);
  if (result.kind === "conflict")
    throw createAppError(
      "WORK_SCHEDULE_CONFLICT",
      "The schedule changed while you were editing. Reload it before saving.",
    );
  setWorkScheduleSnapshot(result.schedule);
  return result.schedule;
}
