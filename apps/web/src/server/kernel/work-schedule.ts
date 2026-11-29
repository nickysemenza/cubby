import type { ActorContext } from "@cubby/schemas/context";
import {
  openWorkWindowInputSchema,
  type EditWorkSchedule,
  type OpenWorkWindowInput,
  type OpenWorkWindowResult,
  type WorkSchedule,
} from "@cubby/schemas/kernel/work-windows";

import { getDatabaseFreshnessNamespace } from "~/server/cf-env";
import { createAppError } from "~/server/errors/app-error";
import { setWorkScheduleSnapshot } from "~/server/kernel/work-schedule-context";

export { readWorkSchedule } from "~/server/kernel/work-schedule-context";

function scheduleOwner() {
  const namespace = getDatabaseFreshnessNamespace();
  if (!namespace)
    throw new Error("Household work schedule storage is unavailable");
  return namespace.getByName("household", { locationHint: "wnam" });
}

export async function editWorkSchedule(
  input: EditWorkSchedule,
): Promise<WorkSchedule> {
  const result = await scheduleOwner().editWorkSchedule(input);
  if (result.kind === "conflict")
    throw createAppError(
      "WORK_SCHEDULE_CONFLICT",
      "The schedule changed while you were editing. Reload it before saving.",
    );
  setWorkScheduleSnapshot(result.schedule);
  return result.schedule;
}

/**
 * A member opens one bounded routine window now (ADR 0030). The window is
 * stored in the household schedule, so routine claims (`admittingWorkWindow`)
 * and the opening starts (`startWindowPasses`, under the one-off's own
 * occurrence) both see it; the opening wake runs those starts at once, and
 * the work-window cron retries them while the window admits. When a window
 * already admits routine work nothing is added. Run-delegated callers are
 * refused.
 */
export async function openWorkWindowNow(
  context: {
    actorContext: ActorContext;
    /** The caller's member ledger party, null for a login without one. */
    currentParty: () => Promise<{ id: string } | null>;
  },
  input: OpenWorkWindowInput,
): Promise<OpenWorkWindowResult> {
  if (context.actorContext.runId || !(await context.currentParty()))
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "A household member must open a work window.",
    );
  const result = await scheduleOwner().addOneOffWindow(
    openWorkWindowInputSchema.parse(input),
  );
  if (result.kind === "too_close")
    throw createAppError(
      "WORK_SCHEDULE_CONFLICT",
      `The next work window opens at ${result.next.start.toISOString()}; wait for it instead.`,
    );
  setWorkScheduleSnapshot(result.schedule);
  const { wakeKernel } =
    await import("~/server/workflows/background-tasks/publish");
  await wakeKernel({
    source: "member.work-window",
    routine: true,
    opening: result.window.occurrence,
  });
  return {
    opened: result.kind === "opened",
    occurrence: result.window.occurrence,
    start: result.window.start.toISOString(),
    end: result.window.end.toISOString(),
    opens: [...result.window.opens],
    schedule: result.schedule,
  };
}
